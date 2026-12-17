// src/index.js
import { appendFileSync, readFileSync } from "node:fs";

// src/github.js
var GitHubError = class extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
};
function createGitHub({ token, apiUrl = "https://api.github.com", owner, repo, fetch = globalThis.fetch }) {
  async function send(method, path, { body, accept = "application/vnd.github+json" } = {}) {
    const response = await fetch(`${apiUrl}/repos/${owner}/${repo}${path}`, {
      method,
      headers: {
        accept,
        authorization: `Bearer ${token}`,
        "x-github-api-version": "2022-11-28",
        ...body ? { "content-type": "application/json" } : {}
      },
      body: body ? JSON.stringify(body) : void 0
    });
    if (!response.ok) {
      throw new GitHubError(`${method} ${path}: ${response.status} ${response.statusText}`, response.status);
    }
    return response;
  }
  async function request(method, path, body) {
    const response = await send(method, path, { body });
    return response.status === 204 ? void 0 : response.json();
  }
  async function paginate(path) {
    const items = [];
    for (let page = 1; ; ++page) {
      const separator = path.includes("?") ? "&" : "?";
      const batch = await request("GET", `${path}${separator}per_page=100&page=${page}`);
      items.push(...batch);
      if (batch.length < 100) {
        return items;
      }
    }
  }
  return {
    listFiles: (number) => paginate(`/pulls/${number}/files`),
    listCommits: (number) => paginate(`/pulls/${number}/commits`),
    getPull: (number) => request("GET", `/pulls/${number}`),
    listOpenPulls: () => paginate("/pulls?state=open"),
    /** @returns {Promise<string[]>} Paths of all files in the commit's tree */
    async listPaths(ref) {
      const tree = await request("GET", `/git/trees/${encodeURIComponent(ref)}?recursive=1`);
      if (tree.truncated) {
        throw new Error(`The file tree of ${ref} is too large to list`);
      }
      return tree.tree.filter((entry) => entry.type === "blob").map((entry) => entry.path);
    },
    mergeBase: async (base, head) => (await request("GET", `/compare/${base}...${head}`)).merge_base_commit.sha,
    /** @returns {Promise<string | undefined>} The file's text, or `undefined` if it does not exist */
    async readFile(ref, path) {
      try {
        const response = await send(
          "GET",
          `/contents/${path.split("/").map(encodeURIComponent).join("/")}?ref=${encodeURIComponent(ref)}`,
          {
            accept: "application/vnd.github.raw+json"
          }
        );
        return await response.text();
      } catch (error) {
        if (error.status === 404) {
          return void 0;
        }
        throw error;
      }
    },
    addLabels: (number, names) => request("POST", `/issues/${number}/labels`, { labels: names }),
    async removeLabel(number, name) {
      try {
        await request("DELETE", `/issues/${number}/labels/${encodeURIComponent(name)}`);
      } catch (error) {
        if (error.status !== 404) {
          throw error;
        }
      }
    }
  };
}

// src/classify.js
import { isDeepStrictEqual } from "node:util";
var runtimeFields = [
  "dependencies",
  "optionalDependencies",
  "peerDependencies",
  "peerDependenciesMeta",
  "bundleDependencies",
  "bundledDependencies"
];
var lockfiles = ["package-lock.json", "yarn.lock", "pnpm-lock.yaml"];
function basename(path) {
  return path.slice(path.lastIndexOf("/") + 1);
}
function isBundling(manifest) {
  return ["bundleDependencies", "bundledDependencies"].some((field) => {
    const value = manifest?.[field];
    return value === true || Array.isArray(value) && value.length > 0;
  });
}
function runtimeNames(manifest) {
  const names = /* @__PURE__ */ new Set();
  for (const field of runtimeFields) {
    const value = manifest?.[field];
    for (const name of Array.isArray(value) ? value : Object.keys(value ?? {})) {
      names.add(name);
    }
  }
  return names;
}
function classify({ manifests, dependencyNames: dependencyNames2, files }) {
  if (!dependencyNames2.length || !files.length) {
    return "runtime";
  }
  if (files.some((file) => basename(file) !== "package.json" && !lockfiles.includes(basename(file)))) {
    return "runtime";
  }
  if (!manifests.length) {
    return "runtime";
  }
  for (const { base, head } of manifests) {
    if ([base, head].some(isBundling)) {
      return "runtime";
    }
    if (runtimeFields.some((field) => !isDeepStrictEqual(base?.[field], head?.[field]))) {
      return "runtime";
    }
    const runtime = /* @__PURE__ */ new Set([...runtimeNames(base), ...runtimeNames(head)]);
    if (dependencyNames2.some((name) => runtime.has(name))) {
      return "runtime";
    }
  }
  return "development";
}

// src/dependabot.js
var metadataBlock = /^-{3}\n(?<yaml>[\s\S]*?)\n^\.{3}$/m;
var dependencyName = /^- dependency-name: *(?:"([^"]+)"|'([^']+)'|(\S+)) *$/gm;
function dependencyNames(message) {
  const yaml = message.replaceAll("\r\n", "\n").match(metadataBlock)?.groups.yaml ?? "";
  if (!/^updated-dependencies:$/m.test(yaml)) {
    return [];
  }
  return [...yaml.matchAll(dependencyName)].map((match) => match[1] ?? match[2] ?? match[3]);
}

// src/gradle.js
import { posix } from "node:path";
import { isDeepStrictEqual as isDeepStrictEqual2 } from "node:util";

// src/toml.js
function parseToml(text) {
  let position = 0;
  function fail() {
    throw new Error(`Unsupported TOML on line ${text.slice(0, position).split("\n").length}`);
  }
  function take(pattern) {
    pattern.lastIndex = position;
    const match = pattern.exec(text);
    if (match) {
      position = pattern.lastIndex;
    }
    return match;
  }
  function expect(pattern) {
    return take(pattern) ?? fail();
  }
  const skipSpace = () => take(/[ \t]*/y);
  const skipLines = () => take(/(?:\s|#[^\n]*)*/y);
  function string() {
    const basic = take(/"((?:[^"\\\n]|\\["\\])*)"(?!")/y);
    if (basic) {
      return basic[1].replace(/\\(["\\])/g, "$1");
    }
    return take(/'([^'\n]*)'(?!')/y)?.[1];
  }
  function keyPath() {
    const keys = [];
    do {
      skipSpace();
      keys.push(string() ?? expect(/[\w-]+/y)[0]);
      skipSpace();
    } while (take(/\./y));
    return keys;
  }
  function table(parent, keys) {
    let current2 = parent;
    for (const key of keys) {
      if (!Object.hasOwn(current2, key)) {
        current2[key] = /* @__PURE__ */ Object.create(null);
      }
      current2 = current2[key];
      if (typeof current2 !== "object" || Array.isArray(current2)) {
        fail();
      }
    }
    return current2;
  }
  function assign(parent) {
    const keys = keyPath();
    expect(/=[ \t]*/y);
    const last = keys.pop();
    const target = table(parent, keys);
    if (Object.hasOwn(target, last)) {
      fail();
    }
    target[last] = value();
  }
  function value() {
    const text2 = string();
    if (text2 !== void 0) {
      return text2;
    }
    const boolean = take(/(?:true|false)\b/y);
    if (boolean) {
      return boolean[0] === "true";
    }
    const items = [];
    if (take(/\[/y)) {
      skipLines();
      while (!take(/\]/y)) {
        items.push(value());
        skipLines();
        if (!take(/,/y)) {
          expect(/\]/y);
          break;
        }
        skipLines();
      }
      return items;
    }
    expect(/\{/y);
    const inline = /* @__PURE__ */ Object.create(null);
    skipLines();
    while (!take(/\}/y)) {
      assign(inline);
      skipLines();
      if (!take(/,/y)) {
        expect(/\}/y);
        break;
      }
      skipLines();
    }
    return inline;
  }
  const root = /* @__PURE__ */ Object.create(null);
  let current = root;
  for (skipLines(); position < text.length; skipLines()) {
    if (take(/\[(?!\[)/y)) {
      current = table(root, keyPath());
      expect(/\]/y);
    } else {
      assign(current);
    }
    expect(/[ \t]*(?:#[^\n]*)?(?:\r?\n|$)/y);
  }
  return root;
}

// src/gradle.js
var wrapper = "gradle-wrapper";
var catalogFile = /(?:^|\/)([^/]+)\.versions\.toml$/;
var scriptFile = /\.gradle(?:\.kts)?$/;
var buildFiles = [
  scriptFile,
  catalogFile,
  /(?:^|\/)gradle\.properties$/,
  /(?:^|\/)gradle\.lockfile$/,
  /(?:^|\/)gradle\/verification-metadata\.xml$/,
  /(?:^|\/)gradlew(?:\.bat)?$/,
  /(?:^|\/)gradle\/wrapper\/gradle-wrapper\.(?:jar|properties)$/
];
var developmentConfigurations = /* @__PURE__ */ new Set([
  "annotationProcessor",
  "checkstyle",
  "codenarc",
  "compileOnly",
  "detektPlugins",
  "errorprone",
  "jacocoAgent",
  "jacocoAnt",
  "kapt",
  "ksp",
  "pmd",
  "spotbugsPlugins"
]);
var testConfiguration = /^(?:test(?:Debug|Release)?(?:Implementation|Api|CompileOnly|CompileOnlyApi|RuntimeOnly|AnnotationProcessor)|\w*[a-z0-9]Test(?:Implementation|CompileOnly|RuntimeOnly|AnnotationProcessor))$/;
var runtimePlugin = /^org\.(?:jetbrains\.(?:kotlin|kotlinx|compose)|springframework\.boot)(?:[.:]|$)/;
var isCatalog = (path) => catalogFile.test(path);
var isBuildScript = (path) => scriptFile.test(path);
var isProperties = (path) => /(?:^|\/)gradle\.properties$/.test(path);
function buildLogicPaths(paths, scripts) {
  const roots = scripts.filter(({ path }) => /(?:^|\/)settings\.gradle(?:\.kts)?$/.test(path)).flatMap(
    ({ path, head }) => [...head.matchAll(/\bincludeBuild\s*\(?\s*["']([^"']+)["']/g)].map(
      (match) => `${posix.join(posix.dirname(path), match[1])}/`
    )
  );
  return paths.filter(
    (path) => /\.(?:kt|java|groovy)$/.test(path) && (/(?:^|\/)buildSrc\//.test(path) || roots.some((root) => path.startsWith(root)))
  );
}
function statements(script) {
  const result = [];
  let statement = "";
  let depth = 0;
  const tokens = /"{3}[\s\S]*?"{3}|'{3}[\s\S]*?'{3}|(?<=[=(,~]\s*)\/(?![*/\s])(?:[^/\\\n]|\\.)+\/|\/\*[\s\S]*?\*\/|\/\/[^\n]*|"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|[\s\S]/g;
  for (const [token] of script.matchAll(tokens)) {
    if (/^\/[/*]/.test(token)) {
      statement += " ";
      continue;
    }
    if (token === "(") {
      ++depth;
    } else if (token === ")") {
      depth = Math.max(0, depth - 1);
    }
    const ends = /^[;{}]$/.test(token) || token === "\n" && !/,\s*$/.test(statement);
    if (ends && depth === 0) {
      result.push(statement);
      statement = "";
    } else {
      statement += token;
    }
  }
  result.push(statement);
  return result;
}
function configuration(statement) {
  const match = statement.match(/^\s*(?:(["'])(\w+)\1|(\w+)\b)(?:\s*\(|\s+["'\w])/);
  return match?.[2] ?? match?.[3];
}
var accessor = (alias) => alias.replace(/[-_]/g, ".");
function readCatalog(text) {
  const { versions = {}, libraries = {}, bundles = {}, plugins = {} } = parseToml(text);
  const entries = [];
  const add = (kind, alias, name, declaration) => {
    const ref = declaration.version?.ref;
    if (typeof name !== "string" || ref !== void 0 && !Object.hasOwn(versions, ref)) {
      throw new Error(`Unsupported version catalog entry: ${alias}`);
    }
    entries.push({ kind, alias, name, ref, declaration, version: ref === void 0 ? void 0 : versions[ref] });
  };
  for (const [alias, value] of Object.entries(libraries)) {
    if (typeof value === "string") {
      add("library", alias, value.split(":").slice(0, 2).join(":"), { module: value });
    } else {
      add("library", alias, value.module ?? `${value.group}:${value.name}`, value);
    }
  }
  for (const [alias, value] of Object.entries(plugins)) {
    if (typeof value === "string") {
      add("plugin", alias, value.split(":")[0], { id: value });
    } else {
      add("plugin", alias, value.id, value);
    }
  }
  return { versions, entries, bundles };
}
function changedEntries(base, head) {
  const names = /* @__PURE__ */ new Set();
  const explained = /* @__PURE__ */ new Set();
  const key = (entry) => `${entry.kind} ${entry.alias}`;
  const before = new Map(base.entries.map((entry) => [key(entry), entry]));
  const after = new Map(head.entries.map((entry) => [key(entry), entry]));
  for (const id of /* @__PURE__ */ new Set([...before.keys(), ...after.keys()])) {
    const pair = [before.get(id), after.get(id)];
    if (!isDeepStrictEqual2(...pair)) {
      for (const entry of pair.filter(Boolean)) {
        names.add(entry.name);
        explained.add(entry.ref);
      }
    }
  }
  const versions = [];
  for (const version of /* @__PURE__ */ new Set([...Object.keys(base.versions), ...Object.keys(head.versions)])) {
    if (!isDeepStrictEqual2(base.versions[version], head.versions[version])) {
      if (!explained.has(version)) {
        throw new Error(`Cannot tell what uses version "${version}" of the version catalog`);
      }
      versions.push(version);
    }
  }
  return { names, versions };
}
function catalogReferences(statement, { name, catalog }) {
  const names = [];
  const startsWith = (path, alias) => `${path}.`.startsWith(`${accessor(alias)}.`);
  const addLibrary = (path) => {
    for (const entry of catalog.entries) {
      if (entry.kind === "library" && startsWith(path, entry.alias)) {
        names.push(entry.name);
      }
    }
  };
  const addBundle = (path) => {
    for (const [alias, members] of Object.entries(catalog.bundles)) {
      if (startsWith(path, alias)) {
        for (const member of members) {
          addLibrary(accessor(member));
        }
      }
    }
  };
  const catalogName = RegExp.escape(name);
  if (new RegExp(`=\\s*(?:\\w+\\.)*${catalogName}\\s*$`).test(statement)) {
    throw new Error(`Cannot follow another name for the version catalog "${name}"`);
  }
  for (const [, path] of statement.matchAll(new RegExp(`(?<!\\w)${catalogName}\\s*\\.\\s*([\\w.]+)`, "g"))) {
    if (path.startsWith("bundles.")) {
      addBundle(path.slice("bundles.".length));
    } else {
      addLibrary(path);
    }
  }
  for (const [, kind, alias] of statement.matchAll(/\bfind(Library|Bundle)\s*\(\s*["']([^"']+)["']/g)) {
    (kind === "Library" ? addLibrary : addBundle)(accessor(alias));
  }
  return names;
}
function libraryPattern(library) {
  const [group, name] = library.split(":").map(RegExp.escape);
  return new RegExp(`["':]${name}(?=["':@])|["']${group}:\\$`);
}
function assignedVariable(statement) {
  return statement.match(
    /^\s*(?:(?:private|final|const)\s+)*(?:(?:def|val|var|String)\s+|(?:\w+\.)*)(\w+)\s*=\s*(["'])[^"'$]*\2\s*$/
  )?.[1];
}
function changedStatements(base, head) {
  const [before, after] = [base, head].map(
    (script) => statements(script).map((statement) => statement.trim().replace(/\s+/g, " ")).filter(Boolean)
  );
  return [
    ...before.filter((statement) => !after.includes(statement)),
    ...after.filter((statement) => !before.includes(statement))
  ];
}
function changedProperties(base, head) {
  const [before, after] = [base, head].map(
    (text) => new Map([...text.matchAll(/^[ \t]*([^\s#!=:]+)[ \t]*[=: \t](.*)$/gm)].map((match) => [match[1], match[2].trim()]))
  );
  return [.../* @__PURE__ */ new Set([...before.keys(), ...after.keys()])].filter((key) => before.get(key) !== after.get(key));
}
function isDevelopmentStatement(statement) {
  const used = configuration(statement) ?? "";
  if (used === "id" || used === "classpath") {
    const name = statement.match(/["']([^"']+)["']/)?.[1];
    return name !== void 0 && !name.startsWith("$") && !runtimePlugin.test(name);
  }
  return developmentConfigurations.has(used) || testConfiguration.test(used);
}
function classifyGradle({ scripts, catalogs, properties = [], dependencyNames: dependencyNames2, files }) {
  if (!dependencyNames2.length || !files.length) {
    return "runtime";
  }
  if (files.some((file) => !buildFiles.some((pattern) => pattern.test(file)))) {
    return "runtime";
  }
  const names = new Set(dependencyNames2);
  const accessible = [];
  const versionUses = [];
  for (const { path, base = "", head } of catalogs) {
    const catalog = readCatalog(head);
    accessible.push({ name: path.match(catalogFile)[1], catalog });
    if (base !== head) {
      const changed = changedEntries(readCatalog(base), catalog);
      for (const name of changed.names) {
        names.add(name);
      }
      for (const version of changed.versions) {
        const [path2, alias] = [accessor(version), version].map(RegExp.escape);
        versionUses.push(new RegExp(`\\.versions\\.${path2}(?!\\w)|\\bfindVersion\\s*\\(\\s*["']${alias}["']`));
      }
    }
  }
  const variables = new Set(properties.flatMap(({ base = "", head }) => changedProperties(base, head)));
  for (const { base = "", head } of scripts) {
    if (base === head) {
      continue;
    }
    for (const statement of changedStatements(base, head)) {
      const variable = assignedVariable(statement);
      if (variable) {
        variables.add(variable);
      } else if (!isDevelopmentStatement(statement)) {
        return "runtime";
      }
    }
  }
  const all = scripts.flatMap(({ head }) => statements(head));
  for (const variable of variables) {
    const name = RegExp.escape(variable);
    const use = new RegExp(`(?<!\\w)${name}(?!\\w)`);
    const delegate = new RegExp(`^\\s*val\\s+${name}\\b[^=]*\\bby\\b`);
    const uses = all.filter(
      (statement) => use.test(statement) && assignedVariable(statement) !== variable && !delegate.test(statement)
    );
    if (!uses.length || !uses.every(isDevelopmentStatement)) {
      return "runtime";
    }
  }
  if (all.some((statement) => versionUses.some((use) => use.test(statement)) && !isDevelopmentStatement(statement))) {
    return "runtime";
  }
  const references = all.map((statement) => new Set(accessible.flatMap((entry) => catalogReferences(statement, entry))));
  const isDevelopment = (name) => {
    if (name === wrapper) {
      return true;
    }
    if (!name.includes(":")) {
      return name.includes(".") && !runtimePlugin.test(name);
    }
    const pattern = libraryPattern(name);
    const uses = all.filter((statement, index) => references[index].has(name) || pattern.test(statement));
    return uses.length > 0 && uses.every(isDevelopmentStatement);
  };
  return [...names].every(isDevelopment) ? "development" : "runtime";
}

// src/label.js
var dependabot = "dependabot[bot]";
var maxAttempts = 3;
var maxReads = 10;
function ecosystem(ref) {
  if (/^dependabot[-_/]gradle[-_/]/.test(ref)) {
    return "gradle";
  }
  if (/(?:^|[-_/])npm_and_yarn[-_/]/.test(ref)) {
    return "npm";
  }
}
async function readManifest(github, ref, path) {
  const text = await github.readFile(ref, path);
  return text === void 0 ? void 0 : JSON.parse(text);
}
function directory(path) {
  return path.slice(0, path.lastIndexOf("/") + 1);
}
async function manifestPaths(github, files, refs) {
  const paths = new Set(files.filter((file) => file === "package.json" || file.endsWith("/package.json")));
  const lockfileDirectories = files.filter((file) => /(?:^|\/)(?:package-lock\.json|yarn\.lock|pnpm-lock\.yaml)$/.test(file)).map(directory);
  if (lockfileDirectories.length) {
    for (const tree of await Promise.all(refs.map((ref) => github.listPaths(ref)))) {
      for (const path of tree) {
        if ((path === "package.json" || path.endsWith("/package.json")) && !path.split("/").includes("node_modules") && lockfileDirectories.some((dir) => path.startsWith(dir))) {
          paths.add(path);
        }
      }
    }
  }
  return [...paths];
}
async function classifyPull(github, pr, files) {
  if (files.length !== pr.changed_files) {
    throw new Error("Incomplete pull request file list");
  }
  const commits = await github.listCommits(pr.number);
  if (!commits.length || commits.some((commit) => commit.author?.login !== dependabot)) {
    throw new Error("The pull request has commits not made by Dependabot");
  }
  const mergeBase = await github.mergeBase(pr.base.sha, pr.head.sha);
  const names = dependencyNames(commits[0].commit.message);
  const classifyFiles = ecosystem(pr.head.ref) === "gradle" ? classifyGradleFiles : classifyNpmFiles;
  return classifyFiles(github, { mergeBase, head: pr.head.sha, names, files });
}
async function classifyNpmFiles(github, { mergeBase, head: headRef, names, files }) {
  const paths = await manifestPaths(github, files, [mergeBase, headRef]);
  const manifests = await Promise.all(
    paths.map(async (path) => {
      const [base, head] = await Promise.all([
        readManifest(github, mergeBase, path),
        readManifest(github, headRef, path)
      ]);
      return { base, head };
    })
  );
  if (!manifests.some(({ base, head }) => base || head)) {
    throw new Error("No package.json found");
  }
  return classify({ manifests, dependencyNames: names, files });
}
async function classifyGradleFiles(github, { mergeBase, head: headRef, names, files }) {
  const paths = await github.listPaths(headRef);
  const read = async (path) => {
    const head = await github.readFile(headRef, path);
    if (head === void 0) {
      throw new Error(`Cannot read ${path}`);
    }
    return { path, head, base: files.includes(path) ? await github.readFile(mergeBase, path) : head };
  };
  const readAll = async (selected) => {
    const contents = [];
    for (let start = 0; start < selected.length; start += maxReads) {
      contents.push(...await Promise.all(selected.slice(start, start + maxReads).map(read)));
    }
    return contents;
  };
  const scripts = await readAll(paths.filter(isBuildScript));
  if (!scripts.length) {
    throw new Error("No Gradle build script found");
  }
  scripts.push(...await readAll(buildLogicPaths(paths, scripts)));
  const catalogs = await readAll(paths.filter(isCatalog));
  const properties = await readAll(paths.filter((path) => isProperties(path) && files.includes(path)));
  return classifyGradle({ scripts, catalogs, properties, dependencyNames: names, files });
}
function checkLabels(labels) {
  for (const [scope, { add, remove }] of Object.entries(labels)) {
    const removed = new Set(remove.map((name) => name.toLowerCase()));
    const conflict = add.find((name) => removed.has(name.toLowerCase()));
    if (conflict) {
      throw new Error(`The ${scope} labels both add and remove "${conflict}"`);
    }
  }
}
async function labelPull({ github, pr, labels, log: log2 }) {
  checkLabels(labels);
  if (pr.user?.login !== dependabot) {
    log2.info("Not a Dependabot pull request; nothing to do");
    return;
  }
  if (!ecosystem(pr.head?.ref ?? "")) {
    log2.info("Not an npm, Yarn, pnpm or Gradle update; leaving the labels to Dependabot");
    return;
  }
  let current = pr;
  let wrote = false;
  for (let attempt = 1; attempt <= maxAttempts; ++attempt) {
    const scope = await classifyScope(github, current, log2);
    const before = await github.getPull(current.number);
    if (before.head.sha !== current.head.sha) {
      if (!wrote) {
        log2.info("The pull request head changed; leaving the labels to the newer run");
        return;
      }
      current = before;
      continue;
    }
    wrote = true;
    await writeLabels(github, current.number, scope, labels[scope], log2);
    const latest = await github.getPull(current.number);
    if (latest.head.sha === current.head.sha) {
      return scope;
    }
    log2.info("The pull request head changed while labeling; labeling the new head");
    current = latest;
  }
  await writeLabels(github, pr.number, "runtime", labels.runtime, log2);
  throw new Error(`The head of #${pr.number} kept changing while labeling; labeled it as a runtime update`);
}
async function classifyScope(github, pr, log2) {
  try {
    const files = (await github.listFiles(pr.number)).map((file) => file.filename);
    return await classifyPull(github, pr, files);
  } catch (error) {
    log2.warning(`Treating the update as a runtime update: ${error.message}`);
    return "runtime";
  }
}
async function writeLabels(github, number, scope, { add, remove }, log2) {
  log2.info(`Scope: ${scope}; adding [${add.join(", ")}], removing [${remove.join(", ")}]`);
  const addLabels = async () => {
    if (add.length) {
      await github.addLabels(number, add);
    }
  };
  const removeLabels = async () => {
    for (const name of remove) {
      await github.removeLabel(number, name);
    }
  };
  if (scope === "runtime") {
    await removeLabels();
    await addLabels();
  } else {
    await addLabels();
    await removeLabels();
  }
}
async function labelOpenPulls({ github, labels, log: log2 }) {
  checkLabels(labels);
  const pulls = (await github.listOpenPulls()).filter((pr) => pr.user?.login === dependabot);
  log2.info(`Open Dependabot pull requests: ${pulls.length}`);
  const results = [];
  for (const { number } of pulls) {
    try {
      const pr = await github.getPull(number);
      log2.info(`#${number}: ${pr.title}`);
      results.push({ number, scope: await labelPull({ github, pr, labels, log: log2 }) });
    } catch (error) {
      log2.warning(`#${number}: ${error.message}`);
      results.push({ number, error });
    }
  }
  return results;
}

// src/index.js
function input(name, fallback) {
  return process.env[`INPUT_${name.toUpperCase()}`]?.trim() || fallback;
}
function labelList(name, fallback) {
  const value = process.env[`INPUT_${name.toUpperCase()}`] ?? fallback;
  return value.split(/[,\n]/).map((label) => label.trim()).filter(Boolean);
}
function escapeCommand(message) {
  return message.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");
}
var log = {
  info: (message) => console.log(message),
  warning: (message) => console.log(`::warning::${escapeCommand(message)}`)
};
try {
  const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"));
  const [owner, repo] = process.env.GITHUB_REPOSITORY.split("/");
  const github = createGitHub({ token: input("github-token"), apiUrl: process.env.GITHUB_API_URL, owner, repo });
  const labels = {
    runtime: {
      add: labelList("runtime-labels", "dependencies"),
      remove: labelList("runtime-remove-labels", "dev-dependencies")
    },
    development: {
      add: labelList("development-labels", "dev-dependencies"),
      remove: labelList("development-remove-labels", "dependencies")
    }
  };
  if (event.pull_request) {
    const scope = await labelPull({ github, pr: event.pull_request, labels, log });
    if (process.env.GITHUB_OUTPUT) {
      appendFileSync(process.env.GITHUB_OUTPUT, `scope=${scope ?? ""}
`);
    }
  } else {
    const results = await labelOpenPulls({ github, labels, log });
    const failed = results.filter((result) => result.error);
    if (failed.length) {
      throw new Error(`Failed to label ${failed.map((result) => `#${result.number}`).join(", ")}`);
    }
  }
} catch (error) {
  console.log(`::error::${escapeCommand(error.message)}`);
  process.exitCode = 1;
}
