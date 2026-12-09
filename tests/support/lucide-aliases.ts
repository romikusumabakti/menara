// Parses the final value `export { ... }` block of lucide-react's d.ts, whose entries
// look like `Canonical as Alias`. An entry is an alias unless it only adds the
// `Icon` suffix or the `Lucide` prefix to the canonical name.
export function lucideAliases(dts: string): Map<string, string> {
  const blocks = [...dts.matchAll(/^export\s*\{([^}]*)\}/gm)];
  const block = blocks.at(-1)?.[1] ?? "";
  const aliases = new Map<string, string>();
  for (const entry of block.split(",")) {
    const match = entry.trim().match(/^(?:type\s+)?(\w+)\s+as\s+(\w+)$/);
    if (!match) continue;
    const [, canonical = "", alias = ""] = match;
    if (alias === `${canonical}Icon` || alias === `Lucide${canonical}`)
      continue;
    aliases.set(alias, canonical);
  }
  return aliases;
}
