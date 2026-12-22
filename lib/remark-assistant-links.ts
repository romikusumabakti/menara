import { classifyLink } from "@/lib/markdown-links";

// A remark plugin for the Assistant's Markdown, repairing addresses the model
// made up. A link named after a known project ("Name (KEY)", "Name" or "KEY")
// points at /KEY unless it already leads there or below. Any other link to a
// bare `#`, a host without a dot or a reserved domain becomes its text.

export type LinkProject = { key: string; name: string };

type MdNode = {
  type: string;
  value?: string;
  url?: string;
  identifier?: string;
  children?: MdNode[];
};

type Context = {
  /** Project keys by the link texts that name them, lowercased. */
  keys: ReadonlyMap<string, string>;
  /** Addresses of reference-style links, by identifier. */
  definitions: ReadonlyMap<string, string>;
  origin: string;
};

// Top-level domains that never resolve (RFC 2606).
const RESERVED_HOST = /\.(?:invalid|example|test)$/;

const textOf = (node: MdNode): string =>
  node.value ?? (node.children ?? []).map(textOf).join("");

function leadsToProject(url: string, key: string, origin: string): boolean {
  const target = classifyLink(url, origin);
  if (target.kind !== "app") return false;
  const path = target.path.split(/[?#]/)[0] ?? "";
  return path === `/${key}` || path.startsWith(`/${key}/`);
}

function isInvented(href: string, origin: string): boolean {
  if (href === "#") return true;
  let url: URL;
  try {
    url = new URL(href, origin);
  } catch {
    return false;
  }
  if (url.origin === origin) return false;
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  const host = url.hostname;
  // An IPv6 address ("[::1]") has no dot and is still a real host.
  if (host.startsWith("[")) return false;
  return !host.includes(".") || RESERVED_HOST.test(host);
}

/** The nodes that replace a link; null when it stays as written. */
function repair(node: MdNode, context: Context): MdNode[] | null {
  const url =
    node.type === "link"
      ? node.url
      : node.type === "linkReference"
        ? context.definitions.get(node.identifier ?? "")
        : undefined;
  if (url === undefined) return null;
  const key = context.keys.get(textOf(node).trim().toLowerCase());
  if (key) {
    if (leadsToProject(url, key, context.origin)) return null;
    return [{ type: "link", url: `/${key}`, children: node.children }];
  }
  return isInvented(url, context.origin) ? (node.children ?? []) : null;
}

function walk(node: MdNode, context: Context): void {
  if (!node.children) return;
  node.children = node.children.flatMap((child) => {
    const replaced = repair(child, context);
    if (replaced) return replaced;
    walk(child, context);
    return [child];
  });
}

function collectDefinitions(node: MdNode, into: Map<string, string>): void {
  // The first definition of an identifier wins (CommonMark).
  if (
    node.type === "definition" &&
    node.identifier &&
    !into.has(node.identifier)
  )
    into.set(node.identifier, node.url ?? "");
  for (const child of node.children ?? []) collectDefinitions(child, into);
}

export function remarkAssistantLinks(options: {
  projects: readonly LinkProject[];
  origin: string;
}) {
  // In this order, so that a full "Name (KEY)" beats a key, and a key beats
  // another project's name.
  const keys = new Map(
    [
      (p: LinkProject) => p.name,
      (p: LinkProject) => p.key,
      (p: LinkProject) => `${p.name} (${p.key})`,
    ].flatMap((label) =>
      options.projects.map((p) => [label(p).toLowerCase(), p.key] as const)
    )
  );
  return (tree: MdNode) => {
    const definitions = new Map<string, string>();
    collectDefinitions(tree, definitions);
    walk(tree, { keys, definitions, origin: options.origin });
  };
}
