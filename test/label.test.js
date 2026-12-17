import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GitHubError } from '../src/github.js';
import { labelOpenPulls, labelPull } from '../src/label.js';

const labels = {
  runtime: { add: ['dependencies'], remove: ['dev-dependencies'] },
  development: { add: ['dev-dependencies'], remove: ['dependencies'] }
};

function project(typescript) {
  return {
    'package.json': JSON.stringify({
      name: 'project',
      dependencies: { runtime: '^1' },
      devDependencies: { typescript }
    })
  };
}

const message = `Bump typescript from 1.0.0 to 1.0.1

---
updated-dependencies:
- dependency-name: typescript
  dependency-type: direct:development
...
`;

function fake({
  files = ['package-lock.json'],
  trees = { 'merge-base': project('^1.0.0'), head: project('^1.0.1') },
  commits = [{ author: { login: 'dependabot[bot]' }, commit: { message } }],
  currentHead = 'head',
  removeStatus
} = {}) {
  const changes = [];
  const github = {
    listFiles: async () => files.map(filename => ({ filename })),
    listCommits: async () => commits,
    getPull: async () => ({ head: { sha: currentHead } }),
    mergeBase: async (base, head) => {
      assert.deepEqual([base, head], ['base-tip', 'head']);
      return 'merge-base';
    },
    readFile: async (ref, path) => trees[ref]?.[path],
    listPaths: async ref => Object.keys(trees[ref] ?? {}),
    addLabels: async (_number, names) => changes.push(['add', ...names]),
    removeLabel: async (_number, name) => {
      if (removeStatus) throw new GitHubError('Label error', removeStatus);
      changes.push(['remove', name]);
    }
  };
  const warnings = [];
  const log = { info: () => undefined, warning: text => warnings.push(text) };
  const pr = {
    number: 1,
    changed_files: files.length,
    user: { login: 'dependabot[bot]' },
    base: { sha: 'base-tip' },
    head: { sha: 'head', ref: 'dependabot/npm_and_yarn/typescript-1.0.1' }
  };
  return { args: { github, pr, labels, log }, changes, warnings, pr };
}

test('labels a development update and removes the runtime label', async () => {
  const { args, changes, warnings } = fake();
  assert.equal(await labelPull(args), 'development');
  assert.deepEqual(changes, [
    ['add', 'dev-dependencies'],
    ['remove', 'dependencies']
  ]);
  assert.deepEqual(warnings, []);
});

test('removes the development label before adding the runtime label', async () => {
  const { args, changes } = fake({ files: ['package-lock.json', 'src/index.js'] });
  args.pr.changed_files = 2;
  assert.equal(await labelPull(args), 'runtime');
  assert.deepEqual(changes, [
    ['remove', 'dev-dependencies'],
    ['add', 'dependencies']
  ]);
});

test('accepts Dependabot branch names with another separator or prefix', async () => {
  for (const ref of ['dependabot-npm_and_yarn-typescript-1.0.1', 'deps/npm_and_yarn/typescript-1.0.1']) {
    const { args } = fake();
    args.pr.head.ref = ref;
    assert.equal(await labelPull(args), 'development');
  }
});

test('reads the manifests of all workspaces under a changed lockfile', async () => {
  const trees = { 'merge-base': project('^1.0.0'), head: project('^1.0.0') };
  for (const tree of Object.values(trees)) {
    // The root does not list foo; a workspace does. Manifests inside node_modules are ignored.
    tree['packages/a/package.json'] = JSON.stringify({ dependencies: { foo: '^1.2.0' } });
    tree['node_modules/x/package.json'] = JSON.stringify({ dependencies: { typescript: '^1' } });
  }
  const { args } = fake({
    trees,
    commits: [{ author: { login: 'dependabot[bot]' }, commit: { message: message.replaceAll('typescript', 'foo') } }]
  });
  assert.equal(await labelPull(args), 'runtime');
  const { args: devArgs } = fake({ trees });
  assert.equal(await labelPull(devArgs), 'development');
});

test('reads a project in a subdirectory without a root package.json', async () => {
  const trees = {
    'merge-base': { 'web/package.json': project('^1.0.0')['package.json'] },
    head: { 'web/package.json': project('^1.0.1')['package.json'] }
  };
  const { args } = fake({ files: ['web/package.json', 'web/package-lock.json'], trees });
  args.pr.changed_files = 2;
  assert.equal(await labelPull(args), 'development');
});

test('labels pnpm updates too', async () => {
  const { args } = fake({ files: ['package.json', 'pnpm-lock.yaml'] });
  args.pr.changed_files = 2;
  assert.equal(await labelPull(args), 'development');
});

test('rejects a label that one scope both adds and removes', async () => {
  const { args, changes } = fake();
  args.labels = { ...labels, development: { add: ['deps'], remove: ['DEPS'] } };
  await assert.rejects(labelPull(args), /development labels both add and remove "deps"/);
  assert.deepEqual(changes, []);
});

test('adds and removes any number of labels per scope', async () => {
  const custom = {
    runtime: { add: ['deps', 'runtime'], remove: ['dev', 'chore'] },
    development: { add: ['dev', 'chore'], remove: [] }
  };
  const development = fake();
  development.args.labels = custom;
  assert.equal(await labelPull(development.args), 'development');
  assert.deepEqual(development.changes, [['add', 'dev', 'chore']]);
  const runtime = fake({ files: ['package-lock.json', 'src/index.js'] });
  runtime.args.pr.changed_files = 2;
  runtime.args.labels = custom;
  assert.equal(await labelPull(runtime.args), 'runtime');
  assert.deepEqual(runtime.changes, [
    ['remove', 'dev'],
    ['remove', 'chore'],
    ['add', 'deps', 'runtime']
  ]);
  const nothing = fake();
  nothing.args.labels = { ...custom, development: { add: [], remove: [] } };
  assert.equal(await labelPull(nothing.args), 'development');
  assert.deepEqual(nothing.changes, []);
});

test('failures keep the update visible with a warning', async () => {
  for (const options of [{ trees: {} }, { commits: [{ author: { login: 'someone' }, commit: { message } }] }]) {
    const { args, changes, warnings } = fake(options);
    args.pr.changed_files = options.files?.length ?? 1;
    assert.equal(await labelPull(args), 'runtime');
    assert.deepEqual(changes, [
      ['remove', 'dev-dependencies'],
      ['add', 'dependencies']
    ]);
    assert.equal(warnings.length, 1);
  }
  const incomplete = fake();
  incomplete.args.pr.changed_files = 2;
  assert.equal(await labelPull(incomplete.args), 'runtime');
  assert.match(incomplete.warnings[0], /Incomplete/);
});

test('stale runs and other pull requests leave the labels alone', async () => {
  const stale = fake({ currentHead: 'newer' });
  assert.equal(await labelPull(stale.args), undefined);
  assert.deepEqual(stale.changes, []);
  for (const change of [
    pr => {
      pr.user.login = 'someone';
    },
    pr => {
      pr.head.ref = 'dependabot/github_actions/actions/checkout-7';
    }
  ]) {
    const other = fake();
    change(other.args.pr);
    assert.equal(await labelPull(other.args), undefined);
    assert.deepEqual(other.changes, []);
  }
});

test('a missing label is ignored, other label errors fail', async () => {
  const { createGitHub } = await import('../src/github.js');
  const statuses = [];
  const fetch = async () => {
    const status = statuses.shift();
    return { ok: status < 300, status, statusText: String(status), json: async () => ({}) };
  };
  const github = createGitHub({ token: 't', owner: 'o', repo: 'r', fetch });
  statuses.push(404);
  await github.removeLabel(1, 'dev-dependencies');
  statuses.push(403);
  await assert.rejects(github.removeLabel(1, 'dev-dependencies'), /403/);
});

test('labels every open Dependabot pull request, and goes on after a failure', async () => {
  const { args, changes, warnings, pr } = fake();
  const full = { 1: pr, 3: { ...pr, number: 3 } };
  args.github.listOpenPulls = async () => [
    { number: 1, user: { login: 'dependabot[bot]' } },
    { number: 2, user: { login: 'someone' } },
    { number: 3, user: { login: 'dependabot[bot]' } },
    { number: 4, user: { login: 'dependabot[bot]' } }
  ];
  args.github.getPull = async number => {
    if (!full[number]) {
      throw new Error('Not Found');
    }
    return full[number];
  };
  const results = await labelOpenPulls(args);
  assert.deepEqual(
    results.map(({ number, scope, error }) => [number, scope ?? error.message]),
    [
      [1, 'development'],
      [3, 'development'],
      [4, 'Not Found']
    ]
  );
  // Each pull request gets its own labels; the human pull request #2 is not touched.
  assert.equal(changes.length, 4);
  assert.deepEqual(warnings, ['#4: Not Found']);
});

test('checks the label configuration before labeling open pull requests', async () => {
  const { args } = fake();
  args.github.listOpenPulls = async () => assert.fail('must not list pull requests');
  args.labels = { ...labels, runtime: { add: ['x'], remove: ['X'] } };
  await assert.rejects(labelOpenPulls(args), /runtime labels both add and remove/);
});

test('labels the new head again when the head changes during labeling', async () => {
  // A newer push moves typescript into the runtime dependencies while this run labels the old head.
  const trees = {
    'merge-base': project('^1.0.0'),
    head: project('^1.0.1'),
    head2: { 'package.json': JSON.stringify({ name: 'project', dependencies: { typescript: '^1.0.1' } }) }
  };
  const { args, changes } = fake({ trees });
  const heads = ['head', 'head2', 'head2', 'head2'];
  args.github.getPull = async () => ({ ...args.pr, head: { ...args.pr.head, sha: heads.shift() } });
  args.github.mergeBase = async () => 'merge-base';
  assert.equal(await labelPull(args), 'runtime');
  assert.deepEqual(changes, [
    ['add', 'dev-dependencies'],
    ['remove', 'dependencies'],
    ['remove', 'dev-dependencies'],
    ['add', 'dependencies']
  ]);
});

test('falls back to the runtime labels when the head keeps changing during labeling', async () => {
  const { args, changes } = fake();
  // Each check before the writes matches; each read after the writes shows a newer head.
  const heads = ['head', 'h1', 'h1', 'h2', 'h2', 'h3'];
  args.github.getPull = async () => ({ ...args.pr, head: { ...args.pr.head, sha: heads.shift() } });
  args.github.mergeBase = async () => 'merge-base';
  await assert.rejects(labelPull(args), /kept changing/);
  // The last write sets the runtime labels.
  assert.deepEqual(changes.slice(-2), [
    ['remove', 'dev-dependencies'],
    ['add', 'dependencies']
  ]);
});

test('labels the newest head when the head changes again after a write', async () => {
  const trees = {
    'merge-base': project('^1.0.0'),
    head: project('^1.0.1'),
    head2: project('^1.0.2'),
    head3: { 'package.json': JSON.stringify({ name: 'project', dependencies: { typescript: '^1.0.1' } }) }
  };
  const { args, changes } = fake({ trees });
  // Written for head; head2 after the write; head3 before writing head2; then head3 stays.
  const heads = ['head', 'head2', 'head3', 'head3', 'head3'];
  args.github.getPull = async () => ({ ...args.pr, head: { ...args.pr.head, sha: heads.shift() } });
  args.github.mergeBase = async () => 'merge-base';
  assert.equal(await labelPull(args), 'runtime');
  assert.deepEqual(changes.slice(-2), [
    ['remove', 'dev-dependencies'],
    ['add', 'dependencies']
  ]);
});

function gradleFake(configuration, ref = 'dependabot/gradle/org.example-tool-1.1') {
  const script = version => ({
    'build.gradle': `dependencies {\n  ${configuration} 'org.example:tool:${version}'\n}\n`
  });
  const result = fake({
    files: ['build.gradle'],
    trees: { 'merge-base': script('1.0'), head: script('1.1') },
    commits: [
      {
        author: { login: 'dependabot[bot]' },
        commit: { message: message.replaceAll('typescript', 'org.example:tool') }
      }
    ]
  });
  result.args.pr.head.ref = ref;
  return result;
}

test('labels a Gradle update', async () => {
  for (const [configuration, scope] of [
    ['testImplementation', 'development'],
    ['implementation', 'runtime']
  ]) {
    const { args, warnings } = gradleFake(configuration);
    assert.equal(await labelPull(args), scope);
    assert.deepEqual(warnings, []);
  }
});

test('labels a Gradle update with an unreadable version catalog as runtime', async () => {
  const { args, warnings } = gradleFake('testImplementation');
  const { readFile, listPaths } = args.github;
  args.github.listPaths = async ref => [...(await listPaths(ref)), 'gradle/libs.versions.toml'];
  args.github.readFile = async (ref, path) => (path.endsWith('.toml') ? 'a = 1' : readFile(ref, path));
  assert.equal(await labelPull(args), 'runtime');
  assert.match(warnings[0], /Unsupported TOML on line 1/);
});

test('leaves an update of a GitHub Action named gradle alone', async () => {
  const { args, changes } = gradleFake('implementation', 'dependabot/github_actions/gradle/actions-5');
  assert.equal(await labelPull(args), undefined);
  assert.deepEqual(changes, []);
});

test('reads the build logic of a Gradle update', async () => {
  const { args } = gradleFake('testImplementation');
  const { readFile, listPaths } = args.github;
  const plugin = 'buildSrc/src/main/kotlin/LibraryPlugin.kt';
  args.github.listPaths = async ref => [...(await listPaths(ref)), plugin];
  args.github.readFile = async (ref, path) =>
    path === plugin ? 'add("implementation", "org.example:tool:1")' : readFile(ref, path);
  assert.equal(await labelPull(args), 'runtime');
});
