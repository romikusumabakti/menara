/**
 * Decides which repository files may ever be sent to the model provider.
 * Pure module, no I/O. Paths are repo-relative POSIX; matching is
 * case-insensitive and applies at any depth.
 *
 * Two layers: path rules (`isWithheldPath`) and content rules
 * (`containsSecret`, binary, large seed SQL), combined in `fileVerdict`.
 * `application-*.{yml,yaml,properties}` of any profile are NOT withheld by
 * path; only what their content holds counts.
 *
 * `filterFile` decides what of a file is kept: its credential lines are
 * replaced, and it is withheld only when that is not enough. `fileVerdict`
 * is the check on a file that was already filtered. `filterPatch` does the
 * same for one file's part of a diff.
 */

/**
 * The version of the rules `filterFile` applies. Raise it with every change
 * to them: a snapshot written by another version is rebuilt.
 */
export const FILTER_VERSION = 2;

export type FileVerdict = "allowed" | "withheld";

const MAX_SEED_SQL_BYTES = 1024 * 1024;
const BINARY_SNIFF_CHARS = 8192;

export type FileKind = "code" | "config" | "other";

type PathRule = {
  name: string;
  test: (dirs: string[], base: string, kind: FileKind) => boolean;
};

const TEMPLATE_SUFFIXES = [".example", ".sample", ".template"];
const KEY_EXTENSIONS = [
  ".pem",
  ".key",
  ".p12",
  ".pfx",
  ".jks",
  ".keystore",
  ".kdbx",
  ".sql.gz",
  ".dump",
  ".bak",
];

const CODE_EXTENSIONS = new Set([
  "java",
  "kt",
  "groovy",
  "scala",
  "ts",
  "tsx",
  "js",
  "jsx",
  "mjs",
  "cjs",
  "vue",
  "py",
  "go",
  "cs",
  "php",
  "rb",
]);
const CONFIG_EXTENSIONS = new Set([
  "yml",
  "yaml",
  "properties",
  "conf",
  "ini",
  "cfg",
  "toml",
  "json",
  "xml",
]);

const PATH_RULES: PathRule[] = [
  { name: "git-dir", test: (dirs) => dirs.includes(".git") },
  { name: "node-modules", test: (dirs) => dirs.includes("node_modules") },
  { name: "secrets-dir", test: (dirs) => dirs.includes("secrets") },
  {
    name: "dotenv",
    test: (_d, base) =>
      base === ".envrc" ||
      ((base === ".env" || base.startsWith(".env.")) &&
        !TEMPLATE_SUFFIXES.some((s) => base.endsWith(s))),
  },
  {
    name: "key-or-dump-extension",
    test: (_d, base) => KEY_EXTENSIONS.some((e) => base.endsWith(e)),
  },
  {
    name: "ssh-key-name",
    test: (_d, base) =>
      base.startsWith("id_rsa") || base.startsWith("id_ed25519"),
  },
  {
    // Source files such as CredentialsService.java are ordinary code.
    name: "credentials-or-secrets-name",
    test: (_d, base, kind) =>
      kind !== "code" &&
      (base.startsWith("credentials") || base.startsWith("secrets")),
  },
];

function split(path: string): { dirs: string[]; base: string } {
  const parts = path
    .toLowerCase()
    .replaceAll("\\", "/")
    .split("/")
    .filter((s) => s !== "" && s !== ".");
  const base = parts.pop() ?? "";
  return { dirs: parts, base };
}

/** Classifies a path by extension; "other" is treated like "config" for key rules. */
export function fileKind(path: string): FileKind {
  const { base } = split(path);
  if (base === ".env" || base.startsWith(".env.") || base === ".envrc") {
    return "config";
  }
  if (base === ".npmrc") return "config";
  const dot = base.lastIndexOf(".");
  const ext = dot > 0 ? base.slice(dot + 1) : "";
  if (CODE_EXTENSIONS.has(ext)) return "code";
  if (CONFIG_EXTENSIONS.has(ext)) return "config";
  return "other";
}

/** Path-only check. Content-dependent cases are decided in `fileVerdict`. */
export function isWithheldPath(path: string): boolean {
  const { dirs, base } = split(path);
  const kind = fileKind(path);
  return PATH_RULES.some((r) => r.test(dirs, base, kind));
}

/** Heuristic: SQL under a seed* dir or named *seed*.sql is likely real data. */
export function isSeedSqlPath(path: string): boolean {
  const { dirs, base } = split(path);
  if (!base.endsWith(".sql")) return false;
  return base.includes("seed") || dirs.some((d) => d.startsWith("seed"));
}

/** Patterns that identify a credential by shape alone, in any kind of file. */
export const TOKEN_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /AKIA[0-9A-Z]{16}/,
  /ATATT[0-9A-Za-z_\-=]{20,}/,
  /sk-ant-[A-Za-z0-9_-]{20,}/,
  /gh[pousr]_[A-Za-z0-9]{36,}/,
  /github_pat_[A-Za-z0-9_]{20,}/,
  /xox[baprs]-[A-Za-z0-9-]{10,}/,
  /AIza[0-9A-Za-z_-]{35}/,
];

// Anchored on the literal "://" so long runs of letters cannot cause quadratic scans.
const URL_CREDENTIALS = /:\/\/[^\s:/@]+:([^\s@/]{3,})@/g;

const KEY_NAMES =
  "(?:password|passwd|pwd|secret|client[_-]?secret|secret[_-]?key|token|auth[_-]?token|api[_-]?key|access[_-]?key(?:[_-]?id)?|private[_-]?key)";

// Code: key, optional closing quote, `:`/`=`/`:=`, then a quoted literal of 6+ chars on the same line.
const CODE_KEY_VALUE = new RegExp(
  `${KEY_NAMES}["'\`]?[ \\t]*(?::=|[:=])[ \\t]*["']([^"'\\n]{6,})["']`,
  "gi"
);

// Config: key (also `_auth` for .npmrc), optional closing quote, `:`/`=`/`>`, then a quoted or bare value. Never crosses a newline.
const CONFIG_KEY_VALUE = new RegExp(
  `(?:${KEY_NAMES}|_auth)["']?[ \\t]*[:=>][ \\t]*(?:"([^"\\n]*)"|'([^'\\n]*)'|([^\\s"'<]+))`,
  "gi"
);

// Spring XML: <property name="KEY" value="VALUE"> with either attribute order.
const XML_PROPERTY_NAME_FIRST = new RegExp(
  `<property\\s+name\\s*=\\s*["'][\\w.-]*${KEY_NAMES}["']\\s+value\\s*=\\s*["']([^"'\\s]{3,})["']`,
  "gi"
);
const XML_PROPERTY_VALUE_FIRST = new RegExp(
  `<property\\s+value\\s*=\\s*["']([^"'\\s]{3,})["']\\s+name\\s*=\\s*["'][\\w.-]*${KEY_NAMES}["']`,
  "gi"
);

/** `${VAR}`, `$VAR`, `{{ var }}` and `<placeholder>` are references, not literals. */
function isPlaceholder(value: string): boolean {
  return (
    value.startsWith("${") ||
    value.startsWith("{{") ||
    value.startsWith("<") ||
    /^\$[A-Za-z_]/.test(value)
  );
}

/** Words that name the secret itself (UI labels, field-name constants), not its value. */
const LABEL_WORDS = new Set([
  "password",
  "passwd",
  "pwd",
  "secret",
  "clientsecret",
  "secretkey",
  "token",
  "authtoken",
  "apikey",
  "accesskey",
  "accesskeyid",
  "privatekey",
]);

function isCodeSecretValue(value: string): boolean {
  if (value.length < 6 || isPlaceholder(value)) return false;
  // A value with whitespace is prose (i18n text), not a credential.
  if (/\s/.test(value)) return false;
  return !LABEL_WORDS.has(value.toLowerCase().replace(/[_-]/g, ""));
}

function isConfigSecretValue(value: string): boolean {
  if (value.length < 3 || /\s/.test(value)) return false;
  if (/^(?:true|false|null)$/i.test(value)) return false;
  if (value.startsWith("ENC(")) return false; // encrypted (Jasypt)
  if (value.startsWith("${")) {
    // Spring/shell defaults (`${VAR:default}`, `${VAR:-default}`) are literals.
    const def = /^\$\{[^}:]*:-?([^}]*)\}/.exec(value);
    return def !== null && (def[1]?.length ?? 0) >= 3;
  }
  return !isPlaceholder(value);
}

function hasLiteral(
  re: RegExp,
  text: string,
  accept: (value: string) => boolean
): boolean {
  for (const m of text.matchAll(re)) {
    const value = m[1] ?? m[2] ?? m[3] ?? "";
    if (accept(value)) return true;
  }
  return false;
}

/**
 * `kind` "code" only flags quoted string literals assigned to secret-like
 * names; "config" (default, also used for other files) flags bare values too.
 */
export function containsSecret(
  text: string,
  kind: "code" | "config" = "config"
): boolean {
  if (TOKEN_PATTERNS.some((p) => p.test(text))) return true;
  if (hasLiteral(URL_CREDENTIALS, text, (v) => !isPlaceholder(v))) return true;
  return kind === "code"
    ? hasLiteral(CODE_KEY_VALUE, text, isCodeSecretValue)
    : hasLiteral(CONFIG_KEY_VALUE, text, isConfigSecretValue) ||
        hasLiteral(XML_PROPERTY_NAME_FIRST, text, isConfigSecretValue) ||
        hasLiteral(XML_PROPERTY_VALUE_FIRST, text, isConfigSecretValue);
}

function isBinary(content: string): boolean {
  return content.slice(0, BINARY_SNIFF_CHARS).includes("\0");
}

export function fileVerdict(
  path: string,
  content: string,
  sizeBytes: number = Buffer.byteLength(content)
): FileVerdict {
  if (isWithheldPath(path)) return "withheld";
  if (isSeedSqlPath(path) && sizeBytes > MAX_SEED_SQL_BYTES) return "withheld";
  if (isBinary(content)) return "withheld";
  const kind = fileKind(path) === "code" ? "code" : "config";
  return containsSecret(content, kind) ? "withheld" : "allowed";
}

/** What replaces a line of free text that holds a credential. */
export const REDACTED_LINE = "[disembunyikan: berisi kredensial]";

const PRIVATE_KEY_BEGIN = /-----BEGIN [A-Z ]*PRIVATE KEY-----/;
const PRIVATE_KEY_END = /-----END [A-Z ]*PRIVATE KEY-----/;

/**
 * Free text written by people (Jira descriptions and comments, knowledge-base
 * documents) cannot be withheld whole like a file: each line that holds a
 * literal secret (config rules) is replaced with REDACTED_LINE instead. A
 * pasted private key (PEM or OpenSSH) is replaced as one block, from its
 * BEGIN line through its END line (or the end of the text when END is
 * missing). `redacted` counts the replaced lines and key blocks.
 */
export function redactSecretLines(text: string): {
  text: string;
  redacted: number;
} {
  const lines = text.split("\n");
  const out: string[] = [];
  let redacted = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (PRIVATE_KEY_BEGIN.test(line)) {
      // The END may sit on the BEGIN line itself (a key pasted unwrapped).
      const after = line.slice(line.search(PRIVATE_KEY_BEGIN) + 1);
      if (!PRIVATE_KEY_END.test(after)) {
        while (
          i + 1 < lines.length &&
          !PRIVATE_KEY_END.test(lines[i + 1] ?? "")
        )
          i++;
        if (i + 1 < lines.length) i++; // the END line
      }
      out.push(REDACTED_LINE);
      redacted++;
      continue;
    }
    if (containsSecret(line, "config")) {
      out.push(REDACTED_LINE);
      redacted++;
      continue;
    }
    out.push(line);
  }
  return redacted === 0
    ? { text, redacted }
    : { text: out.join("\n"), redacted };
}

export type FilteredFile =
  | { verdict: "allowed"; text: string; redacted: number }
  | { verdict: "withheld" };

/** A longer line that names a secret is hidden without looking further. */
const MAX_MATCHED_LINE = 20_000;
/** How far a quoted value or an XML element is followed over lines. */
const MAX_VALUE_LINES = 50;
/** How far apart the `name` and `value` of one item may be. */
const MAX_PAIR_LINES = 20;
const MAX_INSERT_LINES = 500;

type KeyTest = (name: string) => boolean;
type Hide = (line: number) => void;

const BASE_KEY = new RegExp(KEY_NAMES, "i");
const BASE_KEY_END = new RegExp(`(?:${KEY_NAMES}|_auth)$`, "i");
const isBaseKey: KeyTest = (name) => BASE_KEY_END.test(name);

// --- Step 1: the lines the present rules recognize ---

const BLOCK_BEGIN = /-----BEGIN [A-Z ]*PRIVATE KEY(?: BLOCK)?-----/;
const BLOCK_END = /-----END [A-Z ]*PRIVATE KEY(?: BLOCK)?-----/;
/** A line of base64 alone, also as one literal of a concatenation. */
const isKeyBody = (line: string) =>
  line.length < 2000 &&
  /^\s*["']?[A-Za-z0-9+/=]+(?:\\[nr])*["'+,;\s]*$/.test(line);

/**
 * Private key blocks, line by line: from BEGIN through END, or through the
 * end of the text without an END. An END without its BEGIN (a patch that
 * starts inside a block) hides the base64 lines right above it.
 */
function hideKeyBlocks(lines: string[], hide: Hide): void {
  let inside = false;
  let floor = 0;
  lines.forEach((line, i) => {
    const begin = line.search(BLOCK_BEGIN);
    const ends = BLOCK_END.test(begin < 0 ? line : line.slice(begin + 1));
    if (inside || begin >= 0) {
      hide(i);
      inside = !ends;
    } else if (ends) {
      hide(i);
      for (let j = i - 1; j >= floor && isKeyBody(lines[j] ?? ""); j--) hide(j);
    }
    if (ends) floor = i + 1;
  });
}

/** One line by the code rules and, with `configRules`, the config rules too. */
function isSecretLine(line: string, configRules: boolean): boolean {
  if (line.length > MAX_MATCHED_LINE && BASE_KEY.test(line)) return true;
  return (
    containsSecret(line, "code") ||
    (configRules && containsSecret(line, "config"))
  );
}

function hideRecognized(
  lines: string[],
  configRules: boolean,
  hide: Hide
): void {
  hideKeyBlocks(lines, hide);
  lines.forEach((line, i) => {
    if (isSecretLine(line, configRules)) hide(i);
  });
}

// --- Step 2: values on another line than their key ---

const NAME_WORDS = /^(?:name|key|id|variable|property)$/i;
const VALUE_WORDS = /^(?:value|string|default|defaultValue|example)$/i;
/** `key: value` or `key=value`; base64 padding (`YWJj==`) is not an entry. */
const ENTRY =
  /^["']?([\w.$-]+)["']?[ \t]*(?::(?=[ \t"']|$)|=(?=[^=\s]|[ \t]+\S))[ \t]*(.*)$/;
const XML_ENTRY = /^<([\w.:-]+)>([^<]*)/;
/** Text that goes on after a quoted word. */
const QUOTED_PROSE = /^(?:"[^"]*"|'[^']*'|`[^`]*`)[ \t]*[^\s,;#]/;
const BLOCK_SCALAR = /^[|>][-+\d]*$/;
const NAME_ON_LINE =
  /\b(?:name|key)["'\\]{0,2}[ \t]*[:=>][ \t]*["'\\]{0,2}([\w.-]+)/gi;
const VALUE_ON_LINE =
  /\b(?:value|default|defaultValue)["'\\]{0,2}[ \t]*[:=>][ \t]*(?:"([^"]*)"|'([^']*)'|([^\s"'<,}]+))/gi;

const indentOf = (line: string) => line.length - line.trimStart().length;

/** The column of a line's first key, past the dashes of list items. */
function columnOf(line: string): number {
  let at = indentOf(line);
  while (line.startsWith("- ", at)) {
    at += 2;
    while (line[at] === " ") at++;
  }
  return at;
}

/** A value without its quotes, or without its trailing comment and comma. */
function bareValue(text: string): string {
  const value = text.trim();
  const quote = value[0];
  if (quote === '"' || quote === "'" || quote === "`") {
    const end = value.indexOf(quote, 1);
    return end > 0 ? value.slice(1, end) : value.slice(1);
  }
  const comment = value.search(/[ \t]#/);
  const kept = comment < 0 ? value : value.slice(0, comment).trimEnd();
  return kept.endsWith(",") ? kept.slice(0, -1).trimEnd() : kept;
}

/** Nothing but a reference, without a literal default. */
const isReference = (value: string) =>
  /^(?:\$\{\{[^}]*\}\}|\{\{[^}]*\}\}|\$\{[^}]*\}|\$[A-Za-z_]\w*)$/.test(
    value
  ) && !isConfigSecretValue(value);

/** A literal below a key that is certainly secret, however short. */
const isLiteral = (value: string) =>
  value !== "" &&
  !isReference(value) &&
  !/^(?:true|false|null|~)$/i.test(value) &&
  !/^[[{<]/.test(value) &&
  !value.startsWith("ENC(");

function endsWithBackslash(line: string): boolean {
  let count = 0;
  while (line[line.length - 1 - count] === "\\") count++;
  return count % 2 === 1;
}

type Assignment = {
  name: string;
  /** Where the name starts. */
  start: number;
  /** "" when only whitespace separates the name from what follows. */
  op: string;
  /** Where the value starts. */
  at: number;
};

const CLOSERS = /["'`*)\]\\]*[ \t]*/y;
const OPERATOR = /:=|=>|={1,3}|!=|[:>(,|]|(?:is|adalah)\b/y;
const SPACE = /[ \t]*/y;

function skip(re: RegExp, line: string, at: number): number {
  re.lastIndex = at;
  return at + (re.exec(line)?.[0].length ?? 0);
}

/** Every name accepted by `isKey`, with what separates it from its value. */
function* assignments(line: string, isKey: KeyTest): Generator<Assignment> {
  for (const m of line.matchAll(/[\w.-]+/g)) {
    const name = m[0];
    if (!isKey(name)) continue;
    const from = skip(CLOSERS, line, m.index + name.length);
    const to = skip(OPERATOR, line, from);
    const at = skip(SPACE, line, to);
    yield { name, start: m.index, op: line.slice(from, to), at };
  }
}

/** Hides the value lines of the names `isKey` accepts, in files not code. */
class SplitValues {
  private readonly yaml: boolean;
  private readonly properties: boolean;

  constructor(
    path: string,
    private readonly lines: string[],
    private readonly isKey: KeyTest,
    private readonly hide: Hide
  ) {
    this.yaml = /\.ya?ml(?:\.|$)/i.test(path);
    this.properties = /\.properties(?:\.|$)/i.test(path);
  }

  run(): void {
    for (let i = 0; i < this.lines.length; i++) {
      const line = this.line(i);
      if (line.length > MAX_MATCHED_LINE) continue;
      let last: Assignment | undefined;
      for (const a of assignments(line, this.isKey)) last = a;
      if (last) this.followAssignment(i, last);
      this.pairOnLine(i);
      this.pairAcrossLines(i);
    }
  }

  private line(i: number): string {
    return this.lines[i] ?? "";
  }

  private followAssignment(i: number, a: Assignment): void {
    const option = a.op === "" && a.name.startsWith("-");
    // `>` counts for an element (`<password>`), not for an attribute's tag.
    const element =
      a.op === ">" && /[<:]/.test(this.line(i)[a.start - 1] ?? "");
    if (option || element || /^(?::=?|=)$/.test(a.op)) {
      this.follow(i, a.op, a.at);
    }
  }

  /** Hides what continues below line `i`, whose secret value starts at `at`. */
  private follow(i: number, op: string, at: number): void {
    const line = this.line(i);
    const tail = line.slice(at).trimEnd();
    if (endsWithBackslash(tail)) {
      this.followBackslashes(i, tail);
      return;
    }
    if (op === "") return;
    // A YAML tag or anchor may stand before the value.
    const value = tail.replace(/^[!&]\S*[ \t]*/, "");
    const quote = /^(?:"""|'''|["'`])/.exec(value)?.[0];
    if (quote) {
      // An odd quote before it means this one closes a string (`"Password: "`).
      const closing = line.slice(0, at).split(quote).length % 2 === 0;
      if (!(closing || value.includes(quote, quote.length))) {
        this.followQuote(i, quote, value.length > quote.length);
      }
      return;
    }
    const plain = value.startsWith("#") ? "" : bareValue(value);
    if (op === ">" && plain === "") this.followElement(i);
    else if (BLOCK_SCALAR.test(plain)) this.followBlock(i);
    else if (/^[[{]?$/.test(plain)) this.followChildren(i, plain);
    else if (this.yaml && op === ":" && !/^[[{]/.test(plain)) {
      this.followPlain(i);
    }
  }

  private followBackslashes(i: number, tail: string): void {
    // Elsewhere than in .properties, ` \` ends one argument of a command.
    const ends = (text: string) =>
      !(endsWithBackslash(text) && (this.properties || !/[ \t]/.test(text)));
    if (ends(tail)) return;
    for (let j = i + 1; j < this.lines.length; j++) {
      this.hide(j);
      if (ends(this.line(j).trim())) return;
    }
  }

  private followQuote(i: number, quote: string, startsHere: boolean): void {
    if (startsHere) this.hide(i);
    const limit = Math.min(this.lines.length, i + 1 + MAX_VALUE_LINES);
    let end = i + 1;
    while (end < limit && !this.line(end).includes(quote)) end++;
    // Never closed: more likely a stray quote than a value this long.
    if (end === limit) end = i + 1;
    for (let j = i + 1; j <= end && j < this.lines.length; j++) this.hide(j);
  }

  private followElement(i: number): void {
    const limit = Math.min(this.lines.length, i + 1 + MAX_VALUE_LINES);
    for (let j = i + 1; j < limit; j++) {
      const text = this.line(j).trim();
      if (text.startsWith("<") && !text.startsWith("<![CDATA[")) return;
      const close = text.indexOf("</");
      const value = close < 0 ? text : text.slice(0, close);
      if (value !== "" && !isReference(value)) this.hide(j);
      if (close >= 0) return;
    }
  }

  /** The lines below `i` that are indented deeper than its key. */
  private *deeper(i: number, items = false): Generator<number> {
    const column = columnOf(this.line(i));
    for (let j = i + 1; j < this.lines.length; j++) {
      const line = this.line(j);
      if (line.trim() === "") continue;
      const indent = indentOf(line);
      const item = items && indent === column && line.startsWith("- ", indent);
      if (indent <= column && !item) return;
      yield j;
    }
  }

  private followBlock(i: number): void {
    for (const j of this.deeper(i)) {
      if (!isReference(this.line(j).trim())) this.hide(j);
    }
  }

  private followPlain(i: number): void {
    for (const j of this.deeper(i)) {
      const text = this.line(j).trim();
      if (!(text.startsWith("#") || ENTRY.test(text))) this.hide(j);
    }
  }

  /** The value on the next line, a list of values, or a nested `value:`. */
  private followChildren(i: number, opener: string): void {
    let first = -1;
    for (const j of this.deeper(i, opener === "")) {
      const line = this.line(j);
      const column = columnOf(line);
      if (first < 0) first = column;
      if (column !== first) continue;
      const text = line.slice(column);
      const entry = ENTRY.exec(text);
      if (entry) {
        if (VALUE_WORDS.test(entry[1] ?? "")) this.hideEntry(j);
      } else if (!(/^[[\]{}<#]/.test(text) || QUOTED_PROSE.test(text))) {
        if (isConfigSecretValue(bareValue(text))) this.hide(j);
      }
    }
  }

  /** Line `i` is the `value` entry that belongs to a secret name. */
  private hideEntry(i: number): void {
    const line = this.line(i);
    const text = line.slice(columnOf(line));
    const xml = XML_ENTRY.exec(text);
    if (xml) {
      if (isLiteral((xml[2] ?? "").trim())) this.hide(i);
      else if (!text.includes("</")) this.followElement(i);
      return;
    }
    const tail = ENTRY.exec(text)?.[2] ?? "";
    const value = bareValue(tail);
    if (isLiteral(value) && !BLOCK_SCALAR.test(value)) this.hide(i);
    this.follow(i, ":", line.length - tail.length);
  }

  /** `{ name: DB_PASSWORD, value: x }`, `<add key="…" value="…"/>`. */
  private pairOnLine(i: number): void {
    const line = this.line(i);
    let named = false;
    for (const m of line.matchAll(NAME_ON_LINE)) {
      if (this.isKey(m[1] ?? "")) named = true;
    }
    if (named && hasLiteral(VALUE_ON_LINE, line, isConfigSecretValue)) {
      this.hide(i);
    }
  }

  /** The word and the text of a `name: x` or `<name>x</name>` line. */
  private entryAt(i: number): { word: string; text: string } | null {
    const line = this.line(i);
    if (line.length > MAX_MATCHED_LINE) return null;
    const text = line.slice(columnOf(line));
    const m = (text.startsWith("<") ? XML_ENTRY : ENTRY).exec(text);
    return m ? { word: m[1] ?? "", text: m[2] ?? "" } : null;
  }

  private pairAcrossLines(i: number): void {
    const entry = this.entryAt(i);
    if (!(entry && NAME_WORDS.test(entry.word))) return;
    if (!this.isKey(bareValue(entry.text))) return;
    const column = columnOf(this.line(i));
    this.siblings(i, 1, column);
    // A dash on the name's own line starts the item: nothing is above it.
    if (indentOf(this.line(i)) === column) this.siblings(i, -1, column);
  }

  private siblings(from: number, step: 1 | -1, column: number): void {
    for (let n = 1; n <= MAX_PAIR_LINES; n++) {
      const i = from + n * step;
      const line = this.lines[i];
      if (line === undefined) return;
      if (line.trim() === "") continue;
      const sameColumn = columnOf(line) === column;
      // Less indented: outside the item, or the dash line that starts it.
      const edge = indentOf(line) < column;
      if (edge && (step === 1 || !sameColumn)) return;
      if (/^\s*(?:[}\]]|<\/)/.test(line)) return;
      if (sameColumn && VALUE_WORDS.test(this.entryAt(i)?.word ?? "")) {
        this.hideEntry(i);
      }
      if (edge) return;
    }
  }
}

// --- Step 3: the strict pass ---

const words = (list: string) => new Set(list.split(" "));
/** Names whose value is a secret, next to those of `KEY_NAMES`. */
const STRONG_WORDS = words(
  "password passwd pwd passphrase passcode pass pw pin sandi secret credential cred token salt"
);
/** Names whose value is only sometimes one: it must look like a credential. */
const WEAK_WORDS = words(
  "passwords secrets credentials creds tokens signature sig signing auth authorization authentication cert certificate bearer otp"
);
/** `<word>-key` is as secret as `secret-key`. */
const KEY_QUALIFIERS = words(
  "signature signing sign encryption encrypt cipher crypto aes des rsa hmac jwt license master shared hash auth ssh session cookie storage account"
);
const LONG_LINE_KEY = /pass|secret|token|credential|salt|signature|auth|cert/i;

function keyStrength(name: string): "strong" | "weak" | null {
  if (isBaseKey(name)) return "strong";
  const parts = name
    .replace(/([a-z\d])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .split(/[._-]+/)
    .map((part) => part.replace(/\d{1,9}$/, ""))
    .filter((part) => part !== "");
  const last = parts.at(-1) ?? "";
  if (STRONG_WORDS.has(last)) return "strong";
  if (last.endsWith("pass") && !/^(?:by|com|sur|tres)pass$/.test(last)) {
    return "strong";
  }
  if (/^keys?$/.test(last) && KEY_QUALIFIERS.has(parts.at(-2) ?? "")) {
    return "strong";
  }
  return parts.some((part) => STRONG_WORDS.has(part) || WEAK_WORDS.has(part))
    ? "weak"
    : null;
}

const isStrongKey: KeyTest = (name) => keyStrength(name) === "strong";
const isStrictKey: KeyTest = (name) => keyStrength(name) !== null;

const TYPE_WORDS =
  /^(?:string|str|text|number|integer|int|long|boolean|bool|object|date|uuid|required|optional|yes|no|none|empty|true|false|null|undefined|\w+\(\d+(?:,\d+)?\))$/i;

/** One word of letters mixed with digits or symbols, not a path or address. */
const looksLikeCredential = (value: string) =>
  value.length >= 6 &&
  !/\s/.test(value) &&
  /[A-Za-z]/.test(value) &&
  /[\d!@#$%^&*+]/.test(value) &&
  !TYPE_WORDS.test(value) &&
  !/^(?:https?:\/\/|\/|\.{1,2}\/|~\/|classpath:|file:)/i.test(value);

const VALUE_OPENERS = /(?:\*\*)?[ \t]*(?:<!\[CDATA\[)?/y;
const QUOTED = /\\?(?:"([^"]*)"|'([^']*)'|`([^`]*)`)/y;
// Bounded: every name in one long word would else read on to its end.
const BARE = /\\?["'`]?([^\s"'`<>,;)|]{1,200})/y;

function valueAt(
  line: string,
  at: number
): { value: string; quoted: boolean } | null {
  const start = skip(VALUE_OPENERS, line, at);
  QUOTED.lastIndex = start;
  const q = QUOTED.exec(line);
  if (q) {
    const value = (q[1] ?? q[2] ?? q[3] ?? "").replace(/\\$/, "");
    return { value, quoted: true };
  }
  BARE.lastIndex = start;
  const value = BARE.exec(line)?.[1]?.replace(/[*.\\]{1,3}$/, "");
  return value ? { value, quoted: false } : null;
}

/** Whether what follows a strict name is a credential. */
function isStrictValue(line: string, a: Assignment, code: boolean): boolean {
  const found = valueAt(line, a.at);
  if (!found || (code && !found.quoted)) return false;
  const { value, quoted } = found;
  if (isPlaceholder(value) && !isConfigSecretValue(value)) return false;
  if (value.startsWith("ENC(") || TYPE_WORDS.test(value)) return false;
  if (LABEL_WORDS.has(value.toLowerCase().replace(/[_-]/g, ""))) return false;
  if (looksLikeCredential(value)) return true;
  if (!isStrongKey(a.name)) return false;
  if (value.length < (code || /^\d+$/.test(value) ? 4 : 3)) return false;
  // Prose, except in a passphrase.
  if (/\s/.test(value)) return /phrase$/i.test(a.name);
  // Without an assignment, a plain word is more likely prose.
  if (a.op === "" || a.op === "is" || a.op === "adalah") {
    return quoted || (a.name.startsWith("-") && !value.startsWith("-"));
  }
  return a.op !== "," && a.op !== "|" && (a.op !== "(" || quoted);
}

/** Identifiers, not credentials: also a random (v4) UUID without its dashes. */
const UUID =
  /\b(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{12}4[0-9a-f]{3}[89ab][0-9a-f]{15})\b/gi;
/** Integrity hashes of packages and images are public. */
const INTEGRITY = /\bsha(?:1|256|384|512)[-:][A-Za-z0-9+/]{27,}={0,2}/g;
const LONG_WORD = /[A-Za-z0-9+/=_$.~-]{20,}/g;

function charClass(code: number): 0 | 1 | 2 | 3 {
  if (code >= 97 && code <= 122) return 1;
  if (code >= 65 && code <= 90) return 2;
  return code >= 48 && code <= 57 ? 3 : 0;
}

/**
 * Whether a long word looks generated: its letters, digits and cases change
 * far more often than in a name, a path or a class. Changes across a
 * separator do not count, so dates and versions in a path stay readable.
 */
function isRandomWord(word: string): boolean {
  let digits = 0;
  let cases = 0;
  let previous = 0;
  for (let i = 0; i < word.length; i++) {
    const current = charClass(word.charCodeAt(i));
    if (current !== 0 && previous !== 0 && current !== previous) {
      if (current === 3 || previous === 3) digits++;
      else cases++;
    }
    previous = current;
  }
  return (
    digits / word.length >= 0.25 ||
    (digits >= 2 && (digits + cases) / word.length >= 0.35) ||
    cases / word.length >= 0.5
  );
}

function hasRandomWord(line: string): boolean {
  const rest = line.replace(INTEGRITY, " ").replace(UUID, " ");
  for (const m of rest.matchAll(LONG_WORD)) {
    if (isRandomWord(m[0])) return true;
  }
  return false;
}

/** Credentials that no name announces: a scheme, an address, an option. */
const SHAPES: readonly RegExp[] = [
  /\b(?:Bearer|Basic)[ \t]+(?=[A-Za-z._~+/=-]{0,200}\d)[A-Za-z0-9._~+/=-]{8,}/i,
  /:\/\/:(?![${<])[^\s@/]{2,200}@/,
  /:thin:[\w$]{1,64}\/(?![${<])[^\s@/]{1,200}@/i,
  /\bidentified\s+by\s+["'][^"']/i,
  /(?:^|\s)-u[ \t]*["']?[A-Za-z_][^\s:"'$]{0,64}:(?!\$)[^\s"']{3}/,
  /\bsshpass\s+-p[ \t]*["']?[^\s"'$]/,
  /\b(?:mysql|mysqldump|mysqladmin|mariadb)\b[^|;]{0,200}\s-p["']?[^\s"'$]/,
  /\blogin\b[^|;]{0,200}\s-p[ \t]*["']?[^\s"'$-]/,
  /:[^\s:]{1,200}["']?[ \t]*\|[ \t]*(?:sudo[ \t]+)?chpasswd\b/,
];

function isStrictLine(line: string, codeFile: boolean): boolean {
  if (line.length > MAX_MATCHED_LINE) {
    return LONG_LINE_KEY.test(line) || hasRandomWord(line);
  }
  if (SHAPES.some((shape) => shape.test(line)) || hasRandomWord(line)) {
    return true;
  }
  // A comment holds plain text, also in code.
  const code = codeFile && !/^\s*(?:\/\/|\/?\*|#)/.test(line);
  for (const a of assignments(line, isStrictKey)) {
    if (isStrictValue(line, a, code)) return true;
  }
  return false;
}

/** The rows under a column that names a secret (Markdown tables, CSV). */
function hideSecretColumns(path: string, lines: string[], hide: Hide): void {
  const csv = /\.csv$/i.test(path);
  const cellsOf = (line: string) =>
    line.split(csv ? /[,;\t]/ : "|").map((cell) => bareValue(cell));
  const secretColumns = (header: string) =>
    cellsOf(header).flatMap((cell, n) => {
      const parts = cell.split(/[\s*_`/]+/).filter((part) => part !== "");
      return parts.length <= 4 && parts.some(isStrongKey) ? [n] : [];
    });
  let columns = csv ? secretColumns(lines[0] ?? "") : [];
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (!csv && !line.includes("|")) {
      columns = [];
    } else if (!csv && line.includes("--") && /^[\s|:-]+$/.test(line)) {
      columns = secretColumns(lines[i - 1] ?? "");
    } else if (columns.length > 0) {
      const cells = cellsOf(line);
      const secret = columns.some((n) => {
        const cell = cells[n] ?? "";
        return isConfigSecretValue(cell) && !TYPE_WORDS.test(cell);
      });
      if (secret) hide(i);
    }
  }
}

/** The rows of an `INSERT` whose table or columns name a secret. */
function hideInsertedSecrets(lines: string[], hide: Hide): void {
  for (let i = 0; i < lines.length; i++) {
    if (!/\binsert\s+into\b/i.test(lines[i] ?? "")) continue;
    let secret = false;
    let values = false;
    const limit = Math.min(lines.length, i + MAX_INSERT_LINES);
    for (; i < limit; i++) {
      const line = lines[i] ?? "";
      if (!values) {
        const at = line.search(/\b(?:values|select)\b/i);
        values = at >= 0;
        const head = values ? line.slice(0, at) : line;
        if (!assignments(head, isStrongKey).next().done) secret = true;
      }
      if (values && secret && line.includes("'")) hide(i);
      if (line.trimEnd().endsWith(";")) break;
    }
  }
}

/** `Password:`, then the value alone on the next line, also in a code fence. */
function hideValuesBelow(lines: string[], hide: Hide): void {
  lines.forEach((line, i) => {
    const name = /([\w.-]+)["'`*]{0,4}:\*{0,2}$/.exec(
      line.trimEnd().slice(-200)
    );
    if (!isStrongKey(name?.[1] ?? "")) return;
    for (let j = i + 1; j <= i + 4 && j < lines.length; j++) {
      const text = (lines[j] ?? "").trim();
      if (text === "" || text.startsWith("```")) continue;
      if (looksLikeCredential(bareValue(text))) hide(j);
      return;
    }
  });
}

/** The strict pass on a whole text; `code` files only hold line matches. */
function hideStrictly(
  path: string,
  lines: string[],
  code: boolean,
  hide: Hide
): void {
  lines.forEach((line, i) => {
    // The short last line of a wrapped key, below a full one.
    const wrapped =
      /^\s*[A-Za-z0-9+/]{48,}\s*$/.test(lines[i - 1] ?? "") &&
      /^\s*[A-Za-z0-9+/]+={0,2}\s*$/.test(line);
    if (wrapped || isStrictLine(line, code)) hide(i);
  });
  if (code) return;
  new SplitValues(path, lines, isStrongKey, hide).run();
  hideSecretColumns(path, lines, hide);
  hideInsertedSecrets(lines, hide);
  hideValuesBelow(lines, hide);
}

// --- The filters ---

/** Lines are split on `\n` only: a `\r` stays, but is not matched. */
const withoutReturn = (line: string) =>
  line.endsWith("\r") ? line.slice(0, -1) : line;
const redactedLine = (line: string) =>
  line.endsWith("\r") ? `${REDACTED_LINE}\r` : REDACTED_LINE;

/**
 * What a repository file becomes before it is stored: its text with every
 * credential line replaced by REDACTED_LINE, or "withheld". The number of
 * lines never changes, so line numbers match the repository.
 *
 * 1. The lines the present rules recognize: the code rules for code files,
 *    those and the config rules for every other file.
 * 2. Not in code: values on another line than their secret-like name.
 * 3. Only when 1 or 2 hid something: the strict pass, with more names and
 *    long random words.
 * 4. A result that `fileVerdict` still refuses is withheld whole.
 *
 * Detection is best effort: a credential that no name, shape or randomness
 * gives away stays.
 */
export function filterFile(
  path: string,
  content: string,
  sizeBytes: number = Buffer.byteLength(content)
): FilteredFile {
  if (
    isWithheldPath(path) ||
    (isSeedSqlPath(path) && sizeBytes > MAX_SEED_SQL_BYTES) ||
    isBinary(content)
  ) {
    return { verdict: "withheld" };
  }
  const code = fileKind(path) === "code";
  const raw = content.split("\n");
  const lines = raw.map(withoutReturn);
  const hidden = new Set<number>();
  const hide: Hide = (i) => hidden.add(i);
  hideRecognized(lines, !code, hide);
  if (!code) new SplitValues(path, lines, isBaseKey, hide).run();
  if (hidden.size > 0) hideStrictly(path, lines, code, hide);
  const text = raw
    .map((line, i) => (hidden.has(i) ? redactedLine(line) : line))
    .join("\n");
  return fileVerdict(path, text, sizeBytes) === "withheld"
    ? { verdict: "withheld" }
    : { verdict: "allowed", text, redacted: hidden.size };
}

const HUNK_HEADER = /^(@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@)(?: (.*))?$/;

/** Hides every line of a Spring `<property>` that is split over lines. */
function hideSplitProperties(lines: string[], hide: Hide): void {
  const text = lines.join("\n");
  for (const re of [XML_PROPERTY_NAME_FIRST, XML_PROPERTY_VALUE_FIRST]) {
    let line = 0;
    let at = 0;
    const lineOf = (offset: number) => {
      for (; at < offset; at++) if (text[at] === "\n") line++;
      return line;
    };
    for (const m of text.matchAll(re)) {
      if (!isConfigSecretValue(m[1] ?? "")) continue;
      const first = lineOf(m.index);
      const last = lineOf(m.index + m[0].length);
      for (let i = first; i <= last; i++) hide(i);
    }
  }
}

/**
 * One file's section of a unified diff, with its credential lines replaced;
 * the leading `+`, `-` or space and the hunk headers stay. The old and the
 * new side are each read as a text of their own, so a changed value is found
 * below an unchanged key.
 *
 * - Paths that are not code: steps 1 to 3 of `filterFile`, the strict pass
 *   always, because a patch cannot show whether the rest of its file holds a
 *   credential.
 * - Code paths: step 1 only, but with the config rules next to the code
 *   rules, unlike `filterFile`. `get_commit` matched every patch with the
 *   config rules before this filter, and a patch must not show more now.
 *
 * It withholds nothing: paths and seed SQL are the caller's to check. A
 * value whose key is outside the patch is found only by its shape.
 */
export function filterPatch(
  path: string,
  patch: string
): { text: string; redacted: number } {
  const code = fileKind(path) === "code";
  const raw = patch.split("\n");
  const hidden = new Set<number>();
  const before = { lines: [] as string[], at: [] as number[] };
  const after = { lines: [] as string[], at: [] as number[] };
  const add = (side: typeof before, text: string, i: number) => {
    side.lines.push(text);
    side.at.push(i);
  };
  let inHunk = false;
  raw.forEach((rawLine, i) => {
    const line = withoutReturn(rawLine);
    const header = HUNK_HEADER.exec(line);
    if (header) {
      inHunk = true;
      // Git repeats a line of the file here, which may be the credential.
      add(before, header[2] ?? "", i);
      add(after, header[2] ?? "", i);
    } else if (!inHunk) {
      if (isSecretLine(line, true)) hidden.add(i);
    } else if (!line.startsWith("\\ ")) {
      const text = /^[-+ ]/.test(line) ? line.slice(1) : line;
      if (!line.startsWith("+")) add(before, text, i);
      if (!line.startsWith("-")) add(after, text, i);
    }
  });
  for (const { lines, at } of [before, after]) {
    const hide: Hide = (n) => hidden.add(at[n] ?? -1);
    hideRecognized(lines, true, hide);
    hideSplitProperties(lines, hide);
    if (code) continue;
    new SplitValues(path, lines, isBaseKey, hide).run();
    hideStrictly(path, lines, code, hide);
  }
  let redacted = 0;
  const text = raw.map((line, i) => {
    if (!hidden.has(i)) return line;
    const header = HUNK_HEADER.exec(withoutReturn(line));
    // Inside a key block, a header without a heading has nothing to hide.
    if (header && !header[2]) return line;
    redacted++;
    if (header) return `${header[1]} ${redactedLine(line)}`;
    return `${/^[-+ ]/.test(line) ? line[0] : ""}${redactedLine(line)}`;
  });
  return { text: text.join("\n"), redacted };
}
