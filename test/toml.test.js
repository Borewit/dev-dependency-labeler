import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseToml } from '../src/toml.js';

const plain = value => JSON.parse(JSON.stringify(value));

test('reads the constructs of a version catalog', () => {
  const toml = parseToml(`# Comment
[versions]
jaxb = "4.0.9" # trailing comment
strict = { strictly = "[1, 2[", prefer = '1.5' }

[libraries]
jaxb-xjc = { module = "org.glassfish.jaxb:jaxb-xjc", version.ref = "jaxb" }
short = "a:b:1"
"quoted" = { group = "c", name = "d", version = { ref = "jaxb" } }

[bundles]
all = [
  "jaxb-xjc", # why
  "short",
]
`);
  assert.deepEqual(plain(toml), {
    versions: { jaxb: '4.0.9', strict: { strictly: '[1, 2[', prefer: '1.5' } },
    libraries: {
      'jaxb-xjc': { module: 'org.glassfish.jaxb:jaxb-xjc', version: { ref: 'jaxb' } },
      short: 'a:b:1',
      quoted: { group: 'c', name: 'd', version: { ref: 'jaxb' } }
    },
    bundles: { all: ['jaxb-xjc', 'short'] }
  });
  assert.deepEqual(plain(parseToml('a = "1"\r\n\r\nb = "2"')), { a: '1', b: '2' });
});

test('rejects what it does not support', () => {
  for (const text of [
    'a = 1',
    'a = """x"""',
    '[[a]]',
    'a = "x" b = "y"',
    'a = "1"\na = "2"',
    'a = [',
    'a',
    'a = "\\u0041"'
  ]) {
    assert.throws(() => parseToml(text), /Unsupported TOML/, text);
  }
});
