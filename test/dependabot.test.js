import assert from 'node:assert/strict';
import { test } from 'node:test';
import { dependencyNames } from '../src/dependabot.js';

const grouped = `Bump the development group with 2 updates

Bumps the development group with 2 updates: [typescript](https://github.com/microsoft/TypeScript) and [esbuild](https://github.com/evanw/esbuild).

---
updated-dependencies:
- dependency-name: typescript
  dependency-version: 6.0.3
  dependency-type: direct:development
  update-type: version-update:semver-patch
  dependency-group: development
- dependency-name: "@scope/esbuild"
  dependency-version: 0.28.2
  dependency-type: indirect
  dependency-group: development
...

Signed-off-by: dependabot[bot] <support@github.com>`;

test('reads every dependency of a grouped update', () => {
  assert.deepEqual(dependencyNames(grouped), ['typescript', '@scope/esbuild']);
  assert.deepEqual(dependencyNames(grouped.replace('"@scope/esbuild"', "'@scope/esbuild'")), [
    'typescript',
    '@scope/esbuild'
  ]);
  assert.deepEqual(dependencyNames(grouped.replaceAll('\n', '\r\n')), ['typescript', '@scope/esbuild']);
});

test('returns no names without Dependabot metadata', () => {
  assert.deepEqual(dependencyNames('Bump typescript from 6.0.2 to 6.0.3'), []);
  assert.deepEqual(dependencyNames('Title\n\n---\nupdated-dependencies: none\n...\n'), []);
});
