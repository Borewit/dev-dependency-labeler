// Dependabot ends its commit message with a YAML document between `---` and `...`.
const metadataBlock = /^-{3}\n(?<yaml>[\s\S]*?)\n^\.{3}$/m;
// One `- dependency-name: <name>` line per updated dependency; the name may be quoted.
const dependencyName = /^- dependency-name: *(?:"([^"]+)"|'([^']+)'|(\S+)) *$/gm;

/**
 * Read the names of the updated dependencies from a Dependabot commit message.
 * @param {string} message Commit message
 * @returns {string[]} Dependency names, empty if the message has no metadata
 */
export function dependencyNames(message) {
  const yaml = message.replaceAll('\r\n', '\n').match(metadataBlock)?.groups.yaml ?? '';
  if (!/^updated-dependencies:$/m.test(yaml)) {
    return [];
  }
  return [...yaml.matchAll(dependencyName)].map(match => match[1] ?? match[2] ?? match[3]);
}
