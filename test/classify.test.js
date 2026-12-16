import assert from 'node:assert/strict';
import { test } from 'node:test';
import { classify } from '../src/classify.js';

function fixture() {
  const manifest = {
    name: 'project',
    dependencies: { runtime: '^1' },
    peerDependencies: { peer: '^1' },
    devDependencies: { 'dev-tool': '^1', typescript: '^1' }
  };
  return {
    manifests: [{ base: manifest, head: structuredClone(manifest) }],
    dependencyNames: ['typescript'],
    files: ['package.json', 'package-lock.json']
  };
}

test('updates of development dependencies are development updates', () => {
  const input = fixture();
  input.manifests[0].head.devDependencies.typescript = '^1.1';
  assert.equal(classify(input), 'development');
});

test('updates of packages not listed in package.json are development updates', () => {
  for (const lockfile of ['package-lock.json', 'yarn.lock', 'pnpm-lock.yaml']) {
    const input = fixture();
    input.dependencyNames = ['ip-address', 'socks'];
    input.files = [lockfile];
    assert.equal(classify(input), 'development');
  }
});

test('updates of runtime, optional and peer dependencies are runtime updates', () => {
  for (const name of ['runtime', 'peer', 'optional']) {
    const input = fixture();
    input.manifests[0].base.optionalDependencies = { optional: '^1' };
    input.manifests[0].head.optionalDependencies = { optional: '^1' };
    // A lockfile-only update of a runtime dependency still counts.
    input.files = ['yarn.lock'];
    input.dependencyNames = ['typescript', name];
    assert.equal(classify(input), 'runtime');
  }
});

test('any update of a package that bundles dependencies is a runtime update', () => {
  for (const value of [true, ['runtime']]) {
    const input = fixture();
    input.dependencyNames = ['transitive-of-runtime'];
    input.files = ['package-lock.json'];
    input.manifests[0].head.bundleDependencies = value;
    input.manifests[0].base.bundleDependencies = value;
    assert.equal(classify(input), 'runtime');
  }
  const none = fixture();
  none.dependencyNames = ['transitive-of-runtime'];
  none.files = ['package-lock.json'];
  none.manifests[0].base.bundleDependencies = [];
  none.manifests[0].head.bundleDependencies = [];
  assert.equal(classify(none), 'development');
});

test('without any manifest the update is a runtime update', () => {
  const input = fixture();
  input.manifests = [];
  assert.equal(classify(input), 'runtime');
});

test('bundled dependencies are runtime dependencies', () => {
  for (const field of ['bundleDependencies', 'bundledDependencies']) {
    const input = fixture();
    input.manifests[0].base[field] = ['typescript'];
    input.manifests[0].head[field] = ['typescript'];
    assert.equal(classify(input), 'runtime');
  }
});

test('a dependency moving into or out of a runtime field is a runtime update', () => {
  const input = fixture();
  delete input.manifests[0].head.devDependencies.typescript;
  input.manifests[0].head.dependencies.typescript = '^1';
  assert.equal(classify(input), 'runtime');
  const removed = fixture();
  removed.dependencyNames = ['dev-tool'];
  delete removed.manifests[0].head.dependencies.runtime;
  assert.equal(classify(removed), 'runtime');
});

test('every changed manifest counts, also of a workspace', () => {
  const input = fixture();
  input.files.push('packages/lib/package.json');
  input.manifests.push({
    base: { dependencies: { typescript: '^1' } },
    head: { dependencies: { typescript: '^1.1' } }
  });
  assert.equal(classify(input), 'runtime');
  // A new workspace manifest without runtime dependencies
  const added = fixture();
  added.files.push('packages/tool/package.json');
  added.manifests.push({ base: undefined, head: { devDependencies: { typescript: '^1' } } });
  assert.equal(classify(added), 'development');
});

test('published and unknown files, and missing metadata, keep the update visible', () => {
  for (const file of ['npm-shrinkwrap.json', 'src/index.js', '.github/workflows/ci.yml']) {
    const input = fixture();
    input.files.push(file);
    assert.equal(classify(input), 'runtime');
  }
  const unnamed = fixture();
  unnamed.dependencyNames = [];
  assert.equal(classify(unnamed), 'runtime');
  const empty = fixture();
  empty.files = [];
  assert.equal(classify(empty), 'runtime');
});
