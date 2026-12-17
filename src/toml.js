/**
 * Parse the TOML subset that Gradle version catalogs use: tables, strings, booleans, arrays and inline tables.
 * Anything else throws, so that an update that cannot be read counts as a runtime update.
 * @param {string} text
 * @returns {object}
 */
export function parseToml(text) {
  let position = 0;

  function fail() {
    throw new Error(`Unsupported TOML on line ${text.slice(0, position).split('\n').length}`);
  }

  /** Match at the current position, and move past it */
  function take(pattern) {
    pattern.lastIndex = position;
    const match = pattern.exec(text);
    if (match) {
      position = pattern.lastIndex;
    }
    return match;
  }

  function expect(pattern) {
    return take(pattern) ?? fail();
  }

  const skipSpace = () => take(/[ \t]*/y);
  const skipLines = () => take(/(?:\s|#[^\n]*)*/y);

  function string() {
    const basic = take(/"((?:[^"\\\n]|\\["\\])*)"(?!")/y);
    if (basic) {
      return basic[1].replace(/\\(["\\])/g, '$1');
    }
    return take(/'([^'\n]*)'(?!')/y)?.[1];
  }

  function keyPath() {
    const keys = [];
    do {
      skipSpace();
      keys.push(string() ?? expect(/[\w-]+/y)[0]);
      skipSpace();
    } while (take(/\./y));
    return keys;
  }

  function table(parent, keys) {
    let current = parent;
    for (const key of keys) {
      if (!Object.hasOwn(current, key)) {
        current[key] = Object.create(null);
      }
      current = current[key];
      if (typeof current !== 'object' || Array.isArray(current)) {
        fail();
      }
    }
    return current;
  }

  function assign(parent) {
    const keys = keyPath();
    expect(/=[ \t]*/y);
    const last = keys.pop();
    const target = table(parent, keys);
    if (Object.hasOwn(target, last)) {
      fail();
    }
    target[last] = value();
  }

  function value() {
    const text = string();
    if (text !== undefined) {
      return text;
    }
    const boolean = take(/(?:true|false)\b/y);
    if (boolean) {
      return boolean[0] === 'true';
    }
    const items = [];
    if (take(/\[/y)) {
      skipLines();
      while (!take(/\]/y)) {
        items.push(value());
        skipLines();
        if (!take(/,/y)) {
          expect(/\]/y);
          break;
        }
        skipLines();
      }
      return items;
    }
    expect(/\{/y);
    const inline = Object.create(null);
    skipLines();
    while (!take(/\}/y)) {
      assign(inline);
      skipLines();
      if (!take(/,/y)) {
        expect(/\}/y);
        break;
      }
      skipLines();
    }
    return inline;
  }

  const root = Object.create(null);
  let current = root;
  for (skipLines(); position < text.length; skipLines()) {
    if (take(/\[(?!\[)/y)) {
      current = table(root, keyPath());
      expect(/\]/y);
    } else {
      assign(current);
    }
    expect(/[ \t]*(?:#[^\n]*)?(?:\r?\n|$)/y);
  }
  return root;
}
