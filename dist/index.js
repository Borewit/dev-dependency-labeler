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

// src/label.js
var dependabot = "dependabot[bot]";
var maxAttempts = 3;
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
  const paths = await manifestPaths(github, files, [mergeBase, pr.head.sha]);
  const manifests = await Promise.all(
    paths.map(async (path) => {
      const [base, head] = await Promise.all([
        readManifest(github, mergeBase, path),
        readManifest(github, pr.head.sha, path)
      ]);
      return { base, head };
    })
  );
  if (!manifests.some(({ base, head }) => base || head)) {
    throw new Error("No package.json found");
  }
  return classify({ manifests, dependencyNames: dependencyNames(commits[0].commit.message), files });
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
  if (!/(?:^|[-_/])npm_and_yarn[-_/]/.test(pr.head?.ref ?? "")) {
    log2.info("Not an npm, Yarn or pnpm update; leaving the labels to Dependabot");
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
