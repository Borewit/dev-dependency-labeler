import { classify } from './classify.js';
import { dependencyNames } from './dependabot.js';
import { buildLogicPaths, classifyGradle, isBuildScript, isCatalog, isProperties } from './gradle.js';

const dependabot = 'dependabot[bot]';
/** How often to label again when the head keeps changing during labeling */
const maxAttempts = 3;
/** Gradle files to read at the same time; GitHub limits the number of concurrent requests */
const maxReads = 10;

/**
 * The supported ecosystem of a Dependabot branch; the branch name holds it as a segment.
 * @param {string} ref
 * @returns {'npm' | 'gradle' | undefined}
 */
function ecosystem(ref) {
  // Only directly after the prefix: an update of an action can have a branch like dependabot/github_actions/gradle/actions-5.
  if (/^dependabot[-_/]gradle[-_/]/.test(ref)) {
    return 'gradle';
  }
  // Prefix and separator can be configured.
  if (/(?:^|[-_/])npm_and_yarn[-_/]/.test(ref)) {
    return 'npm';
  }
}

async function readManifest(github, ref, path) {
  const text = await github.readFile(ref, path);
  return text === undefined ? undefined : JSON.parse(text);
}

function directory(path) {
  return path.slice(0, path.lastIndexOf('/') + 1);
}

/**
 * Find the package.json files an update may affect: those the pull request changes, and every one
 * at or below the directory of a changed lockfile, such as the manifests of its workspaces.
 */
async function manifestPaths(github, files, refs) {
  const paths = new Set(files.filter(file => file === 'package.json' || file.endsWith('/package.json')));
  const lockfileDirectories = files
    .filter(file => /(?:^|\/)(?:package-lock\.json|yarn\.lock|pnpm-lock\.yaml)$/.test(file))
    .map(directory);
  if (lockfileDirectories.length) {
    for (const tree of await Promise.all(refs.map(ref => github.listPaths(ref)))) {
      for (const path of tree) {
        if (
          (path === 'package.json' || path.endsWith('/package.json')) &&
          !path.split('/').includes('node_modules') &&
          lockfileDirectories.some(dir => path.startsWith(dir))
        ) {
          paths.add(path);
        }
      }
    }
  }
  return [...paths];
}

async function classifyPull(github, pr, files) {
  if (files.length !== pr.changed_files) {
    throw new Error('Incomplete pull request file list');
  }
  const commits = await github.listCommits(pr.number);
  if (!commits.length || commits.some(commit => commit.author?.login !== dependabot)) {
    throw new Error('The pull request has commits not made by Dependabot');
  }
  // Compare from the merge base, matching the pull request diff even when its branch is behind.
  const mergeBase = await github.mergeBase(pr.base.sha, pr.head.sha);
  const names = dependencyNames(commits[0].commit.message);
  const classifyFiles = ecosystem(pr.head.ref) === 'gradle' ? classifyGradleFiles : classifyNpmFiles;
  return classifyFiles(github, { mergeBase, head: pr.head.sha, names, files });
}

async function classifyNpmFiles(github, { mergeBase, head: headRef, names, files }) {
  const paths = await manifestPaths(github, files, [mergeBase, headRef]);
  const manifests = await Promise.all(
    paths.map(async path => {
      const [base, head] = await Promise.all([
        readManifest(github, mergeBase, path),
        readManifest(github, headRef, path)
      ]);
      return { base, head };
    })
  );
  if (!manifests.some(({ base, head }) => base || head)) {
    throw new Error('No package.json found');
  }
  return classify({ manifests, dependencyNames: names, files });
}

async function classifyGradleFiles(github, { mergeBase, head: headRef, names, files }) {
  const paths = await github.listPaths(headRef);
  // The content at the head, and at the merge base for a file the pull request changes
  const read = async path => {
    const head = await github.readFile(headRef, path);
    if (head === undefined) {
      throw new Error(`Cannot read ${path}`);
    }
    return { path, head, base: files.includes(path) ? await github.readFile(mergeBase, path) : head };
  };
  const readAll = async selected => {
    const contents = [];
    for (let start = 0; start < selected.length; start += maxReads) {
      contents.push(...(await Promise.all(selected.slice(start, start + maxReads).map(read))));
    }
    return contents;
  };
  const scripts = await readAll(paths.filter(isBuildScript));
  if (!scripts.length) {
    throw new Error('No Gradle build script found');
  }
  scripts.push(...(await readAll(buildLogicPaths(paths, scripts))));
  const catalogs = await readAll(paths.filter(isCatalog));
  const properties = await readAll(paths.filter(path => isProperties(path) && files.includes(path)));
  return classifyGradle({ scripts, catalogs, properties, dependencyNames: names, files });
}

/**
 * @typedef {{ add: string[], remove: string[] }} LabelChanges
 * @typedef {{ runtime: LabelChanges, development: LabelChanges }} Labels
 */

/**
 * Reject a label that the same scope would both add and remove; GitHub compares label names without regard to case.
 * @param {Labels} labels
 */
function checkLabels(labels) {
  for (const [scope, { add, remove }] of Object.entries(labels)) {
    const removed = new Set(remove.map(name => name.toLowerCase()));
    const conflict = add.find(name => removed.has(name.toLowerCase()));
    if (conflict) {
      throw new Error(`The ${scope} labels both add and remove "${conflict}"`);
    }
  }
}

/**
 * Label a Dependabot npm, Yarn, pnpm or Gradle pull request by the scope of its update.
 * @param {object} options
 * @param {ReturnType<import('./github.js').createGitHub>} options.github
 * @param {object} options.pr The `pull_request` of the event payload
 * @param {Labels} options.labels Labels to add and remove for each scope
 * @param {{ info: (message: string) => void, warning: (message: string) => void }} options.log
 * @returns {Promise<'runtime' | 'development' | undefined>} The scope labeled, if any
 */
export async function labelPull({ github, pr, labels, log }) {
  checkLabels(labels);
  if (pr.user?.login !== dependabot) {
    log.info('Not a Dependabot pull request; nothing to do');
    return;
  }
  if (!ecosystem(pr.head?.ref ?? '')) {
    log.info('Not an npm, Yarn, pnpm or Gradle update; leaving the labels to Dependabot');
    return;
  }
  let current = pr;
  let wrote = false;
  for (let attempt = 1; attempt <= maxAttempts; ++attempt) {
    const scope = await classifyScope(github, current, log);
    const before = await github.getPull(current.number);
    if (before.head.sha !== current.head.sha) {
      // Before any write, leave the labels to the run for the newer push. After a write, the labels
      // written are stale: label the new head.
      if (!wrote) {
        log.info('The pull request head changed; leaving the labels to the newer run');
        return;
      }
      current = before;
      continue;
    }
    wrote = true;
    await writeLabels(github, current.number, scope, labels[scope], log);
    // A run for a newer head may have finished between the check and the writes, and these
    // labels may have replaced its labels: then label the current head again.
    const latest = await github.getPull(current.number);
    if (latest.head.sha === current.head.sha) {
      return scope;
    }
    log.info('The pull request head changed while labeling; labeling the new head');
    current = latest;
  }
  // The last labels written may be stale: fall back to runtime, which keeps the update in the release notes.
  await writeLabels(github, pr.number, 'runtime', labels.runtime, log);
  throw new Error(`The head of #${pr.number} kept changing while labeling; labeled it as a runtime update`);
}

async function classifyScope(github, pr, log) {
  try {
    const files = (await github.listFiles(pr.number)).map(file => file.filename);
    return await classifyPull(github, pr, files);
  } catch (error) {
    log.warning(`Treating the update as a runtime update: ${error.message}`);
    return 'runtime';
  }
}

async function writeLabels(github, number, scope, { add, remove }, log) {
  log.info(`Scope: ${scope}; adding [${add.join(', ')}], removing [${remove.join(', ')}]`);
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
  // For a runtime update, remove first: if a write fails, the update must not keep a label
  // that hides it from release notes.
  if (scope === 'runtime') {
    await removeLabels();
    await addLabels();
  } else {
    await addLabels();
    await removeLabels();
  }
}

/**
 * Label every open Dependabot pull request, for a run without a pull request such as a manual or scheduled one.
 * A failure on one pull request does not stop the others.
 * @param {Omit<Parameters<typeof labelPull>[0], 'pr'>} options
 * @returns {Promise<{ number: number, scope?: string, error?: Error }[]>}
 */
export async function labelOpenPulls({ github, labels, log }) {
  checkLabels(labels);
  const pulls = (await github.listOpenPulls()).filter(pr => pr.user?.login === dependabot);
  log.info(`Open Dependabot pull requests: ${pulls.length}`);
  const results = [];
  for (const { number } of pulls) {
    try {
      // The list omits fields such as changed_files; read each pull request in full.
      const pr = await github.getPull(number);
      log.info(`#${number}: ${pr.title}`);
      results.push({ number, scope: await labelPull({ github, pr, labels, log }) });
    } catch (error) {
      log.warning(`#${number}: ${error.message}`);
      results.push({ number, error });
    }
  }
  return results;
}
