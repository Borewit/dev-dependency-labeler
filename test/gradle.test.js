import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildLogicPaths, classifyGradle } from '../src/gradle.js';

const catalog = `[versions]
log4j = "2.1"
[libraries]
commons-io = { module = "commons-io:commons-io", version = "2.1" }
log4j-api = { module = "org.log4j:log4j-api", version.ref = "log4j" }
log4j-core = { module = "org.log4j:log4j-core", version.ref = "log4j" }
junit-bom = { module = "org.junit:junit-bom", version = "6.1" }
junit-jupiter = { module = "org.junit.jupiter:junit-jupiter" }
junit-jupiter-params = "org.junit.jupiter:junit-jupiter-params:6.1"
[bundles]
checks = ["junit-jupiter", "junit-jupiter-params"]
[plugins]
publish = { id = "com.example.publish", version = "1.1" }
`;

const script = `plugins {
  alias(libs.plugins.publish)
}
dependencies {
  implementation libs.commons.io // not testImplementation
  implementation(libs.log4j.api)
  smokeTestRuntimeOnly libs.log4j.core
  testImplementation platform(libs.junit.bom)
  testImplementation libs.junit.jupiter
}
`;

const unchanged = scripts => scripts.map(head => ({ base: head, head }));

function scopeOfLibrary(scripts, name = 'a:b') {
  return classifyGradle({
    scripts: unchanged([scripts].flat()),
    catalogs: [],
    dependencyNames: [name],
    files: ['build.gradle']
  });
}

function scopeOfCatalogChange(from, to, dependencyNames, scripts = [script]) {
  const head = catalog.replace(from, to);
  assert.notEqual(head, catalog);
  const path = 'gradle/libs.versions.toml';
  return classifyGradle({
    scripts: unchanged(scripts),
    catalogs: [{ path, base: catalog, head }],
    dependencyNames,
    files: [path]
  });
}

test('classifies a library by the configuration that uses it', () => {
  for (const [line, scope] of [
    ["implementation 'a:b:1'", 'runtime'],
    ['api("a:b:1")', 'runtime'],
    ["runtimeOnly 'a:b:1'", 'runtime'],
    ["compileOnlyApi 'a:b:1'", 'runtime'],
    ["implementation platform('a:b:1')", 'runtime'],
    ["testFixturesApi 'a:b:1'", 'runtime'],
    ["latestImplementation 'a:b:1'", 'runtime'],
    ["jaxb 'a:b:1'", 'runtime'],
    ["def library = 'a:b:1'", 'runtime'],
    ["testImplementation 'a:b:1'", 'development'],
    ["testImplementation group: 'a', name: 'b', version: '1'", 'development'],
    ["implementation group: 'a', name: 'b', version: '1'", 'runtime'],
    ['testImplementation(platform("a:b:$version"))', 'development'],
    ['"integrationTestImplementation"("a:b:1") { because("x") }', 'development'],
    ["testImplementation 'c:d:1',\n  'a:b:1'", 'development'],
    ['testImplementation(\n  "c:d:1",\n  "a:b:1"\n)', 'development'],
    ["compileOnly 'a:b:1'", 'development'],
    ["annotationProcessor 'a:b:1'", 'development'],
    ["classpath 'a:b:1'", 'development']
  ]) {
    assert.equal(scopeOfLibrary(`dependencies {\n  ${line}\n}`), scope, line);
    assert.equal(scopeOfLibrary(`dependencies { ${line} }`), scope, line);
  }
});

test('a library with any runtime use is a runtime dependency', () => {
  assert.equal(scopeOfLibrary(["testImplementation 'a:b:1'", "implementation 'a:b:1'"]), 'runtime');
  assert.equal(scopeOfLibrary("testImplementation 'c:d:1'; implementation 'a:b:1'"), 'runtime');
  assert.equal(scopeOfLibrary("testImplementation('a:b:1')\nimplementation('a:b:1')"), 'runtime');
});

test('ignores comments, but not comment marks in strings', () => {
  assert.equal(
    scopeOfLibrary("// implementation 'a:b:1'\n/* api 'a:b:1' */\ntestImplementation 'a:b:1'"),
    'development'
  );
  assert.equal(
    scopeOfLibrary("url 'https://x/*'\nimplementation 'a:b:1'\ntestImplementation 'a:b:1' // */"),
    'runtime'
  );
});

test('a library that no build script uses counts as runtime', () => {
  assert.equal(scopeOfLibrary("testImplementation 'a:bc:1'"), 'runtime');
});

test('the wrapper and plugins are development dependencies, except those that decide library versions', () => {
  assert.equal(scopeOfLibrary('', 'gradle-wrapper'), 'development');
  assert.equal(scopeOfLibrary('', 'com.example.publish'), 'development');
  assert.equal(scopeOfLibrary('', 'org.jetbrains.kotlin.jvm'), 'runtime');
  assert.equal(scopeOfLibrary('', 'org.springframework.boot'), 'runtime');
  const kotlin = 'org.jetbrains.kotlin:kotlin-gradle-plugin';
  assert.equal(scopeOfLibrary(`classpath '${kotlin}:2'`, kotlin), 'runtime');
});

test('follows the accessors of a version catalog', () => {
  assert.equal(scopeOfCatalogChange('"2.1" }', '"2.2" }', ['commons-io:commons-io']), 'runtime');
  assert.equal(scopeOfCatalogChange('version = "6.1"', 'version = "6.2"', ['org.junit:junit-bom']), 'development');
  assert.equal(scopeOfCatalogChange('"1.1"', '"1.2"', ['com.example.publish']), 'development');
});

test('tells accessors with a common prefix apart', () => {
  // Only junit-jupiter is used, not junit-jupiter-params
  const params = 'org.junit.jupiter:junit-jupiter-params';
  assert.equal(scopeOfCatalogChange('params:6.1', 'params:6.2', [params]), 'runtime');
  for (const use of [
    'testImplementation libs.bundles.checks',
    'testImplementation(libs.junit.jupiter.params.get())',
    '"testImplementation"(libs.findLibrary("junit-jupiter-params").get())',
    'testImplementation(libs.findBundle("checks").get())'
  ]) {
    assert.equal(scopeOfCatalogChange('params:6.1', 'params:6.2', [params], [script, use]), 'development', use);
  }
});

test('an update of a shared version also counts for the libraries Dependabot does not name', () => {
  assert.equal(scopeOfCatalogChange('log4j = "2.1"', 'log4j = "2.2"', ['org.log4j:log4j-core']), 'runtime');
});

test('rejects a version that no catalog entry uses', () => {
  assert.throws(() => scopeOfCatalogChange('[libraries]', 'tool = "1"\n[libraries]', ['gradle-wrapper']), /"tool"/);
});

test('an update without names, or of any other file, is a runtime update', () => {
  const input = { scripts: unchanged(["testImplementation 'a:b:1'"]), catalogs: [], dependencyNames: ['a:b'] };
  assert.equal(classifyGradle({ ...input, files: ['app/build.gradle.kts', 'gradle.properties'] }), 'development');
  assert.equal(classifyGradle({ ...input, files: ['build.gradle', 'src/main/java/A.java'] }), 'runtime');
  assert.equal(classifyGradle({ ...input, files: ['build.gradle'], dependencyNames: [] }), 'runtime');
  assert.equal(classifyGradle({ ...input, files: [] }), 'runtime');
});

test('finds a runtime use in any notation, next to a test use', () => {
  const testUse = "testImplementation 'a:b:1'";
  for (const use of [
    "implementation name: 'b', group: 'a', version: '1'",
    'implementation("a", "b", "1")',
    'implementation("$group:b:1")',
    'implementation("a:$name:1")',
    "testkitApi 'a:b:1'",
    "functionalTestApi 'a:b:1'"
  ]) {
    assert.equal(scopeOfLibrary([testUse, use]), 'runtime', use);
  }
  // Strings that hold comment marks and quotes
  for (const text of ["'''\nsrc/*.java, it's\n'''", '"""\n/* "\n"""', '/[/*]"/', "~/a\\/*'/"]) {
    assert.equal(scopeOfLibrary(`x = ${text}\nimplementation 'a:b:1'\n/* tests */ ${testUse}`), 'runtime', text);
  }
});

test('follows catalog accessors with a qualifier or a call, and refuses another name for the catalog', () => {
  const update = use =>
    scopeOfCatalogChange('version = "6.1"', 'version = "6.2"', ['org.junit:junit-bom'], [script, use]);
  assert.equal(update('implementation(rootProject.libs.junit.bom)'), 'runtime');
  assert.equal(update('implementation(libs.junit.bom.map { it })'), 'runtime');
  assert.equal(update('testImplementation(rootProject.libs.junit.bom)'), 'development');
  assert.throws(() => update('val deps = rootProject.libs'), /another name/);
});

test('a direct use of a changed catalog version counts', () => {
  const tests = 'testImplementation(libs.log4j.core)\ntestImplementation(libs.log4j.api)';
  const update = use => scopeOfCatalogChange('log4j = "2.1"', 'log4j = "2.2"', ['org.log4j:log4j-core'], [tests, use]);
  assert.equal(update('testImplementation("x:y:" + libs.versions.log4j.get())'), 'development');
  assert.equal(update('implementation("x:y:" + libs.versions.log4j.get())'), 'runtime');
  assert.equal(update('api("x:y:" + libs.findVersion("log4j").get())'), 'runtime');
});

test('plugins that decide library versions are runtime, also by the shorthand of Kotlin', () => {
  for (const name of ['jvm', 'multiplatform', 'org.jetbrains.compose', 'org.jetbrains.kotlinx.atomicfu']) {
    assert.equal(scopeOfLibrary('', name), 'runtime', name);
  }
});

test('classifies what changes in the build scripts', () => {
  const update = text => {
    const [base, head] = ['1', '2'].map(version => `${text.replace('VERSION', version)}\ntestImplementation 'a:b:1'`);
    return classifyGradle({
      scripts: [{ base, head }],
      catalogs: [],
      dependencyNames: ['a:b'],
      files: ['build.gradle']
    });
  };
  for (const [text, scope] of [
    ["testImplementation 'x:y:VERSION'", 'development'],
    ["id 'com.example' version 'VERSION'", 'development'],
    ['id("org.jetbrains.kotlin.jvm") version "VERSION"', 'runtime'],
    ["implementation 'x:y:VERSION'", 'runtime'],
    ["versions = [x: 'VERSION']", 'runtime'],
    ['ext.v = \'VERSION\'\ntestImplementation "x:y:$v"', 'development'],
    ['ext.v = \'VERSION\'\ntestImplementation "x:y:$v"\nimplementation "x:z:$v"', 'runtime'],
    ["def v = 'VERSION'", 'runtime']
  ]) {
    assert.equal(update(text), scope, text);
  }
});

test('follows a changed property to all its uses', () => {
  const update = text =>
    classifyGradle({
      scripts: unchanged([text]),
      catalogs: [],
      properties: [{ base: '# v\nv=1\nw=1\n', head: '# v\nv=2\nw=1\n' }],
      dependencyNames: ['a:b'],
      files: ['gradle.properties']
    });
  const testUse = 'val v: String by project\ntestImplementation("a:b:$v")';
  assert.equal(update(testUse), 'development');
  assert.equal(update(`${testUse}\nimplementation("a:c:$v")`), 'runtime');
  assert.equal(update('testImplementation("a:b:1")'), 'runtime');
});

test('finds the sources of the build logic', () => {
  const paths = ['buildSrc/src/A.kt', 'app/buildSrc/B.java', 'build-logic/src/C.groovy', 'src/main/java/D.java'];
  assert.deepEqual(buildLogicPaths(paths, []), paths.slice(0, 2));
  const settings = { path: 'settings.gradle.kts', head: 'pluginManagement { includeBuild("./build-logic") }' };
  assert.deepEqual(buildLogicPaths(paths, [settings]), paths.slice(0, 3));
});
