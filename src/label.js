import { classify } from './classify.js';
import { dependencyNames } from './dependabot.js';

const dependabot = 'dependabot[bot]';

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
  const paths = await manifestPaths(github, files, [mergeBase, pr.head.sha]);
  const manifests = await Promise.all(
    paths.map(async path => {
      const [base, head] = await Promise.all([
        readManifest(github, mergeBase, path),
        readManifest(github, pr.head.sha, path)
      ]);
      return { base, head };
    })
  );
  if (!manifests.some(({ base, head }) => base || head)) {
    throw new Error('No package.json found');
  }
  return classify({ manifests, dependencyNames: dependencyNames(commits[0].commit.message), files });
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
 * Label a Dependabot npm, Yarn or pnpm pull request by the scope of its update.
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
  // The branch name holds the ecosystem as a segment; prefix and separator can be configured.
  if (!/(?:^|[-_/])npm_and_yarn[-_/]/.test(pr.head?.ref ?? '')) {
    log.info('Not an npm, Yarn or pnpm update; leaving the labels to Dependabot');
    return;
  }
  let scope = 'runtime';
  try {
    const files = (await github.listFiles(pr.number)).map(file => file.filename);
    scope = await classifyPull(github, pr, files);
  } catch (error) {
    log.warning(`Treating the update as a runtime update: ${error.message}`);
  }
  // Ignore stale events so an older run cannot overwrite the classification of a newer head.
  if ((await github.getPull(pr.number)).head.sha !== pr.head.sha) {
    log.info('The pull request head changed; leaving the labels to the newer run');
    return;
  }
  const { add, remove } = labels[scope];
  log.info(`Scope: ${scope}; adding [${add.join(', ')}], removing [${remove.join(', ')}]`);
  const addLabels = async () => {
    if (add.length) {
      await github.addLabels(pr.number, add);
    }
  };
  const removeLabels = async () => {
    for (const name of remove) {
      await github.removeLabel(pr.number, name);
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
  return scope;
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
