import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createGitHub } from '../src/github.js';

function recorder(responses) {
  const requests = [];
  const fetch = async (url, init) => {
    requests.push([init.method, url, init.body]);
    const { status = 200, body } = responses.shift();
    return { ok: status < 300, status, statusText: String(status), json: async () => body };
  };
  return { requests, fetch };
}

test('paginates until a page is not full', async () => {
  const full = Array.from({ length: 100 }, (_, i) => ({ filename: `f${i}` }));
  const { requests, fetch } = recorder([{ body: full }, { body: [{ filename: 'last' }] }]);
  const github = createGitHub({ token: 't', owner: 'o', repo: 'r', fetch });
  assert.equal((await github.listFiles(7)).length, 101);
  assert.deepEqual(
    requests.map(([, url]) => url),
    [
      'https://api.github.com/repos/o/r/pulls/7/files?per_page=100&page=1',
      'https://api.github.com/repos/o/r/pulls/7/files?per_page=100&page=2'
    ]
  );
});

test('reads raw file content, and returns undefined for a missing file', async () => {
  const requests = [];
  const statuses = [200, 404];
  const fetch = async (url, init) => {
    requests.push([url, init.headers.accept]);
    const status = statuses.shift();
    return { ok: status < 300, status, statusText: String(status), text: async () => '{"name":"x"}' };
  };
  const github = createGitHub({ token: 't', owner: 'o', repo: 'r', fetch });
  assert.equal(await github.readFile('abc', 'package.json'), '{"name":"x"}');
  assert.equal(await github.readFile('abc', 'yarn.lock'), undefined);
  assert.deepEqual(requests[0], [
    'https://api.github.com/repos/o/r/contents/package.json?ref=abc',
    'application/vnd.github.raw+json'
  ]);
});

test('adds and removes labels', async () => {
  const { requests, fetch } = recorder([{ body: [] }, { status: 200, body: [] }]);
  const github = createGitHub({ token: 't', owner: 'o', repo: 'r', fetch });
  await github.addLabels(3, ['dev-dependencies']);
  await github.removeLabel(3, 'dev dependencies');
  assert.deepEqual(requests, [
    ['POST', 'https://api.github.com/repos/o/r/issues/3/labels', '{"labels":["dev-dependencies"]}'],
    ['DELETE', 'https://api.github.com/repos/o/r/issues/3/labels/dev%20dependencies', undefined]
  ]);
});

test('lists the files of a tree, and refuses a truncated one', async () => {
  const { fetch } = recorder([
    {
      body: {
        truncated: false,
        tree: [
          { type: 'blob', path: 'package.json' },
          { type: 'tree', path: 'packages' }
        ]
      }
    },
    { body: { truncated: true, tree: [] } }
  ]);
  const github = createGitHub({ token: 't', owner: 'o', repo: 'r', fetch });
  assert.deepEqual(await github.listPaths('abc'), ['package.json']);
  await assert.rejects(github.listPaths('abc'), /too large/);
});

test('lists open pull requests', async () => {
  const { requests, fetch } = recorder([{ body: [{ number: 1 }] }]);
  const github = createGitHub({ token: 't', owner: 'o', repo: 'r', fetch });
  assert.deepEqual(await github.listOpenPulls(), [{ number: 1 }]);
  assert.equal(requests[0][1], 'https://api.github.com/repos/o/r/pulls?state=open&per_page=100&page=1');
});
