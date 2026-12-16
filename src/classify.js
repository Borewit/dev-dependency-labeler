import { isDeepStrictEqual } from 'node:util';

/** Fields of package.json that consumers of the package install from */
export const runtimeFields = [
  'dependencies',
  'optionalDependencies',
  'peerDependencies',
  'peerDependenciesMeta',
  'bundleDependencies',
  'bundledDependencies'
];

/** Lockfiles that are not published, so they only affect this repository's own installs */
const lockfiles = ['package-lock.json', 'yarn.lock', 'pnpm-lock.yaml'];

function basename(path) {
  return path.slice(path.lastIndexOf('/') + 1);
}

function isBundling(manifest) {
  return ['bundleDependencies', 'bundledDependencies'].some(field => {
    const value = manifest?.[field];
    return value === true || (Array.isArray(value) && value.length > 0);
  });
}

function runtimeNames(manifest) {
  const names = new Set();
  for (const field of runtimeFields) {
    const value = manifest?.[field];
    for (const name of Array.isArray(value) ? value : Object.keys(value ?? {})) {
      names.add(name);
    }
  }
  return names;
}

/**
 * Decide whether an update changes what consumers of the package install.
 * A dependency not listed in a runtime field of package.json cannot: npm does not publish lockfiles.
 * @param {object} input
 * @param {{ base?: object, head?: object }[]} input.manifests The package.json files the update may affect, at the merge base and head
 * @param {string[]} input.dependencyNames Dependencies Dependabot updates
 * @param {string[]} input.files Files the pull request changes
 * @returns {'development' | 'runtime'}
 */
export function classify({ manifests, dependencyNames, files }) {
  if (!dependencyNames.length || !files.length) {
    return 'runtime';
  }
  // npm-shrinkwrap.json and any other file can reach consumers.
  if (files.some(file => basename(file) !== 'package.json' && !lockfiles.includes(basename(file)))) {
    return 'runtime';
  }
  if (!manifests.length) {
    return 'runtime';
  }
  for (const { base, head } of manifests) {
    // A bundling package publishes its bundled dependencies as the lockfile resolves them.
    if ([base, head].some(isBundling)) {
      return 'runtime';
    }
    if (runtimeFields.some(field => !isDeepStrictEqual(base?.[field], head?.[field]))) {
      return 'runtime';
    }
    const runtime = new Set([...runtimeNames(base), ...runtimeNames(head)]);
    if (dependencyNames.some(name => runtime.has(name))) {
      return 'runtime';
    }
  }
  return 'development';
}
