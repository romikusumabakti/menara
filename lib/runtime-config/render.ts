/**
 * The runtime `config.js` of a static component: a script that assigns the
 * environment's values to `window.__APP_CONFIG__`. Keys are sorted so equal
 * inputs give byte-identical files.
 *
 * The JSON sits inside a script, so `<` (which could close the tag via
 * `</script>` or open `<!--`) and the line separators U+2028/U+2029 are
 * written as escapes; each is valid inside a JSON string and evaluates back to
 * the same character.
 */
export function renderRuntimeConfig(values: Record<string, string>): string {
  const sorted = Object.fromEntries(
    Object.entries(values).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  );
  const json = JSON.stringify(sorted)
    .replaceAll("<", "\\u003c")
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");
  return `window.__APP_CONFIG__ = ${json};\n`;
}
