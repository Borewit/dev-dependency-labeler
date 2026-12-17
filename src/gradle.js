import { posix } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { parseToml } from './toml.js';

const wrapper = 'gradle-wrapper';
const catalogFile = /(?:^|\/)([^/]+)\.versions\.toml$/;
const scriptFile = /\.gradle(?:\.kts)?$/;
/** Files that only hold the build definition; the wrapper is only used to run the build */
const buildFiles = [
  scriptFile,
  catalogFile,
  /(?:^|\/)gradle\.properties$/,
  /(?:^|\/)gradle\.lockfile$/,
  /(?:^|\/)gradle\/verification-metadata\.xml$/,
  /(?:^|\/)gradlew(?:\.bat)?$/,
  /(?:^|\/)gradle\/wrapper\/gradle-wrapper\.(?:jar|properties)$/
];

/** Configurations that are neither published nor part of the runtime classpath of users */
const developmentConfigurations = new Set([
  'annotationProcessor',
  'checkstyle',
  'codenarc',
  'compileOnly',
  'detektPlugins',
  'errorprone',
  'jacocoAgent',
  'jacocoAnt',
  'kapt',
  'ksp',
  'pmd',
  'spotbugsPlugins'
]);
/**
 * Configurations of test source sets, such as testImplementation and smokeTestRuntimeOnly.
 * Not those that can be published, such as testFixturesApi, or testkitApi of a test kit.
 */
const testConfiguration =
  /^(?:test(?:Debug|Release)?(?:Implementation|Api|CompileOnly|CompileOnlyApi|RuntimeOnly|AnnotationProcessor)|\w*[a-z0-9]Test(?:Implementation|CompileOnly|RuntimeOnly|AnnotationProcessor))$/;
/** Plugins that decide the version of libraries the published package depends on */
const runtimePlugin = /^org\.(?:jetbrains\.(?:kotlin|kotlinx|compose)|springframework\.boot)(?:[.:]|$)/;

export const isCatalog = path => catalogFile.test(path);
export const isBuildScript = path => scriptFile.test(path);
export const isProperties = path => /(?:^|\/)gradle\.properties$/.test(path);

/**
 * Find the sources of the build logic, which can declare dependencies too: those of buildSrc and of included builds.
 * @param {string[]} paths All files
 * @param {{ path: string, head: string }[]} scripts
 * @returns {string[]}
 */
export function buildLogicPaths(paths, scripts) {
  const roots = scripts
    .filter(({ path }) => /(?:^|\/)settings\.gradle(?:\.kts)?$/.test(path))
    .flatMap(({ path, head }) =>
      [...head.matchAll(/\bincludeBuild\s*\(?\s*["']([^"']+)["']/g)].map(
        match => `${posix.join(posix.dirname(path), match[1])}/`
      )
    );
  return paths.filter(
    path =>
      /\.(?:kt|java|groovy)$/.test(path) &&
      (/(?:^|\/)buildSrc\//.test(path) || roots.some(root => path.startsWith(root)))
  );
}

/**
 * Split a Groovy or Kotlin build script into statements, without comments.
 * @param {string} script
 * @returns {string[]}
 */
function statements(script) {
  const result = [];
  let statement = '';
  let depth = 0;
  // A string is matched as a whole, so that its content is not taken for a comment or a separator.
  // A slashy string of Groovy only starts where a value can: elsewhere a slash is a division.
  const tokens =
    /"{3}[\s\S]*?"{3}|'{3}[\s\S]*?'{3}|(?<=[=(,~]\s*)\/(?![*/\s])(?:[^/\\\n]|\\.)+\/|\/\*[\s\S]*?\*\/|\/\/[^\n]*|"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|[\s\S]/g;
  for (const [token] of script.matchAll(tokens)) {
    if (/^\/[/*]/.test(token)) {
      statement += ' ';
      continue;
    }
    if (token === '(') {
      ++depth;
    } else if (token === ')') {
      depth = Math.max(0, depth - 1);
    }
    const ends = /^[;{}]$/.test(token) || (token === '\n' && !/,\s*$/.test(statement));
    if (ends && depth === 0) {
      result.push(statement);
      statement = '';
    } else {
      statement += token;
    }
  }
  result.push(statement);
  return result;
}

/** The first word of a statement that calls it with arguments, such as `testImplementation` */
function configuration(statement) {
  const match = statement.match(/^\s*(?:(["'])(\w+)\1|(\w+)\b)(?:\s*\(|\s+["'\w])/);
  return match?.[2] ?? match?.[3];
}

const accessor = alias => alias.replace(/[-_]/g, '.');

function readCatalog(text) {
  const { versions = {}, libraries = {}, bundles = {}, plugins = {} } = parseToml(text);
  const entries = [];
  const add = (kind, alias, name, declaration) => {
    const ref = declaration.version?.ref;
    if (typeof name !== 'string' || (ref !== undefined && !Object.hasOwn(versions, ref))) {
      throw new Error(`Unsupported version catalog entry: ${alias}`);
    }
    entries.push({ kind, alias, name, ref, declaration, version: ref === undefined ? undefined : versions[ref] });
  };
  for (const [alias, value] of Object.entries(libraries)) {
    if (typeof value === 'string') {
      add('library', alias, value.split(':').slice(0, 2).join(':'), { module: value });
    } else {
      add('library', alias, value.module ?? `${value.group}:${value.name}`, value);
    }
  }
  for (const [alias, value] of Object.entries(plugins)) {
    if (typeof value === 'string') {
      add('plugin', alias, value.split(':')[0], { id: value });
    } else {
      add('plugin', alias, value.id, value);
    }
  }
  return { versions, entries, bundles };
}

/** The versions, and the names of the libraries and plugins, that differ; also when only the version they share with another one does */
function changedEntries(base, head) {
  const names = new Set();
  const explained = new Set();
  const key = entry => `${entry.kind} ${entry.alias}`;
  const before = new Map(base.entries.map(entry => [key(entry), entry]));
  const after = new Map(head.entries.map(entry => [key(entry), entry]));
  for (const id of new Set([...before.keys(), ...after.keys()])) {
    const pair = [before.get(id), after.get(id)];
    if (!isDeepStrictEqual(...pair)) {
      for (const entry of pair.filter(Boolean)) {
        names.add(entry.name);
        explained.add(entry.ref);
      }
    }
  }
  const versions = [];
  for (const version of new Set([...Object.keys(base.versions), ...Object.keys(head.versions)])) {
    if (!isDeepStrictEqual(base.versions[version], head.versions[version])) {
      if (!explained.has(version)) {
        throw new Error(`Cannot tell what uses version "${version}" of the version catalog`);
      }
      versions.push(version);
    }
  }
  return { names, versions };
}

/**
 * Library names a statement refers to through the accessors of a version catalog, such as `libs.commons.io`.
 * What follows an alias can be a call or the rest of a longer alias: every alias the path starts with counts.
 */
function catalogReferences(statement, { name, catalog }) {
  const names = [];
  const startsWith = (path, alias) => `${path}.`.startsWith(`${accessor(alias)}.`);
  const addLibrary = path => {
    for (const entry of catalog.entries) {
      if (entry.kind === 'library' && startsWith(path, entry.alias)) {
        names.push(entry.name);
      }
    }
  };
  const addBundle = path => {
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
  for (const [, path] of statement.matchAll(new RegExp(`(?<!\\w)${catalogName}\\s*\\.\\s*([\\w.]+)`, 'g'))) {
    if (path.startsWith('bundles.')) {
      addBundle(path.slice('bundles.'.length));
    } else {
      addLibrary(path);
    }
  }
  // Convention plugins have no accessors: libs.findLibrary("commons-io")
  for (const [, kind, alias] of statement.matchAll(/\bfind(Library|Bundle)\s*\(\s*["']([^"']+)["']/g)) {
    (kind === 'Library' ? addLibrary : addBundle)(accessor(alias));
  }
  return names;
}

/**
 * A pattern for a library in any notation: its name as a string of its own or between colons, whatever the group,
 * or its group with a name that is computed.
 */
function libraryPattern(library) {
  const [group, name] = library.split(':').map(RegExp.escape);
  return new RegExp(`["':]${name}(?=["':@])|["']${group}:\\$`);
}

/** The variable a statement gives a fixed text, such as `def log4jVersion = '2.1'` or `ext.log4jVersion = '2.1'` */
function assignedVariable(statement) {
  return statement.match(
    /^\s*(?:(?:private|final|const)\s+)*(?:(?:def|val|var|String)\s+|(?:\w+\.)*)(\w+)\s*=\s*(["'])[^"'$]*\2\s*$/
  )?.[1];
}

/** Statements that are in only one of both versions of a script */
function changedStatements(base, head) {
  const [before, after] = [base, head].map(script =>
    statements(script)
      .map(statement => statement.trim().replace(/\s+/g, ' '))
      .filter(Boolean)
  );
  return [
    ...before.filter(statement => !after.includes(statement)),
    ...after.filter(statement => !before.includes(statement))
  ];
}

function changedProperties(base, head) {
  const [before, after] = [base, head].map(
    text =>
      new Map([...text.matchAll(/^[ \t]*([^\s#!=:]+)[ \t]*[=: \t](.*)$/gm)].map(match => [match[1], match[2].trim()]))
  );
  return [...new Set([...before.keys(), ...after.keys()])].filter(key => before.get(key) !== after.get(key));
}

/** Whether what a statement declares stays out of what users of the library get */
function isDevelopmentStatement(statement) {
  const used = configuration(statement) ?? '';
  if (used === 'id' || used === 'classpath') {
    // Plugins: by id, or on the class path of the build script
    const name = statement.match(/["']([^"']+)["']/)?.[1];
    return name !== undefined && !name.startsWith('$') && !runtimePlugin.test(name);
  }
  return developmentConfigurations.has(used) || testConfiguration.test(used);
}

/**
 * Decide whether a Gradle update changes what users of the published library get.
 * It is a development update only if every change, and every use of what it updates, is known to be for development:
 * a build script is code, so anything that cannot be followed counts as runtime.
 * @param {object} input
 * @param {{ base?: string, head: string }[]} input.scripts All build scripts and sources of the build logic
 * @param {{ path: string, base?: string, head: string }[]} input.catalogs All version catalogs
 * @param {{ base?: string, head: string }[]} [input.properties] The gradle.properties files the pull request changes
 * @param {string[]} input.dependencyNames Dependencies Dependabot updates
 * @param {string[]} input.files Files the pull request changes
 * @returns {'development' | 'runtime'}
 */
export function classifyGradle({ scripts, catalogs, properties = [], dependencyNames, files }) {
  if (!dependencyNames.length || !files.length) {
    return 'runtime';
  }
  if (files.some(file => !buildFiles.some(pattern => pattern.test(file)))) {
    return 'runtime';
  }
  const names = new Set(dependencyNames);
  const accessible = [];
  /** Uses of the shared versions that change */
  const versionUses = [];
  for (const { path, base = '', head } of catalogs) {
    const catalog = readCatalog(head);
    accessible.push({ name: path.match(catalogFile)[1], catalog });
    if (base !== head) {
      const changed = changedEntries(readCatalog(base), catalog);
      for (const name of changed.names) {
        names.add(name);
      }
      for (const version of changed.versions) {
        const [path, alias] = [accessor(version), version].map(RegExp.escape);
        versionUses.push(new RegExp(`\\.versions\\.${path}(?!\\w)|\\bfindVersion\\s*\\(\\s*["']${alias}["']`));
      }
    }
  }

  const variables = new Set(properties.flatMap(({ base = '', head }) => changedProperties(base, head)));
  for (const { base = '', head } of scripts) {
    if (base === head) {
      continue;
    }
    for (const statement of changedStatements(base, head)) {
      const variable = assignedVariable(statement);
      if (variable) {
        variables.add(variable);
      } else if (!isDevelopmentStatement(statement)) {
        return 'runtime';
      }
    }
  }

  const all = scripts.flatMap(({ head }) => statements(head));
  for (const variable of variables) {
    const name = RegExp.escape(variable);
    const use = new RegExp(`(?<!\\w)${name}(?!\\w)`);
    // Kotlin: val log4jVersion: String by project
    const delegate = new RegExp(`^\\s*val\\s+${name}\\b[^=]*\\bby\\b`);
    const uses = all.filter(
      statement => use.test(statement) && assignedVariable(statement) !== variable && !delegate.test(statement)
    );
    if (!uses.length || !uses.every(isDevelopmentStatement)) {
      return 'runtime';
    }
  }
  if (all.some(statement => versionUses.some(use => use.test(statement)) && !isDevelopmentStatement(statement))) {
    return 'runtime';
  }

  const references = all.map(statement => new Set(accessible.flatMap(entry => catalogReferences(statement, entry))));
  const isDevelopment = name => {
    if (name === wrapper) {
      return true;
    }
    // Dependabot names a library as group:name, and a plugin by its id.
    if (!name.includes(':')) {
      // Without a dot it is the shorthand of a Kotlin plugin: kotlin("jvm") is named jvm.
      return name.includes('.') && !runtimePlugin.test(name);
    }
    const pattern = libraryPattern(name);
    const uses = all.filter((statement, index) => references[index].has(name) || pattern.test(statement));
    return uses.length > 0 && uses.every(isDevelopmentStatement);
  };
  return [...names].every(isDevelopment) ? 'development' : 'runtime';
}
