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
 * The runs of lines `redactSecretLines` hides, first and last included: a
 * line with a literal secret (config rules), or a private key (PEM or
 * OpenSSH) from its BEGIN line through its END line, or through the end of
 * the text when END is missing.
 */
function* secretRuns(lines: string[]): Generator<[number, number]> {
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const begin = line.search(PRIVATE_KEY_BEGIN);
    if (begin < 0) {
      if (containsSecret(line, "config")) yield [i, i];
      continue;
    }
    const first = i;
    // The END may sit on the BEGIN line itself (a key pasted unwrapped).
    if (!PRIVATE_KEY_END.test(line.slice(begin + 1))) {
      i++;
      while (i < lines.length && !PRIVATE_KEY_END.test(lines[i] ?? "")) i++;
    }
    yield [first, Math.min(i, lines.length - 1)];
  }
}

/**
 * Free text written by people (Jira descriptions and comments, knowledge-base
 * documents) cannot be withheld whole like a file: each line that holds a
 * literal secret is replaced with REDACTED_LINE instead, and a pasted private
 * key as one block. `redacted` counts the replaced lines and key blocks.
 */
export function redactSecretLines(text: string): {
  text: string;
  redacted: number;
} {
  const lines = text.split("\n");
  const out: string[] = [];
  let redacted = 0;
  let next = 0;
  for (const [first, last] of secretRuns(lines)) {
    for (; next < first; next++) out.push(lines[next] ?? "");
    out.push(REDACTED_LINE);
    redacted++;
    next = last + 1;
  }
  for (; next < lines.length; next++) out.push(lines[next] ?? "");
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

/** Work allowed per character of the input: see `Work`. */
const WORK_FACTOR = 32;
/** How deep values may nest: each level is a call within a call. */
const MAX_NESTING = 100;

class OutOfWork extends Error {}

/**
 * What following values over lines may cost for one input: the characters it
 * reads again, in proportion to the input's length. It counts characters and
 * not time, so the same input always gives the same result. How deep the
 * values nest is limited too, so the stack cannot overflow. Real files stay
 * far below it; hostile ones end here, and the filters then fail closed.
 */
class Work {
  private left: number;
  private depth = 0;

  constructor(length: number) {
    this.left = WORK_FACTOR * (length + 1000);
  }

  spend(characters: number): void {
    this.left -= characters + 1;
    if (this.left < 0) throw new OutOfWork();
  }

  /** Runs one level of following nested values. */
  nest(follow: () => void): void {
    if (++this.depth > MAX_NESTING) throw new OutOfWork();
    follow();
    this.depth--;
  }
}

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

/**
 * A complete JWT. Anchored on the dot before its second part, so that each
 * word is read once in either direction.
 */
const JWT = /\.(?<=eyJ[\w-]{5,}\.)eyJ[\w-]{5,}\.[\w-]{10,}/;

/** What a command or a template fills in, also as `<user>` or `{user}`. */
const FILLED_IN =
  /\$?\{\{[^{}]*\}\}|\$?\{[^{}]*\}|\$\([^()]*\)|<[^<>]*>|\[[\w \t-]*\]|\$(?:env:)?\w+|%\w+%|%s\b/g;
/** The user and password of `-u user:password`, also `-su…` or `--user=…`. */
const CURL_USER =
  /\s(?:-[\d#BGIJLMNORSVZafgijklnpqsv]{0,20}u[ \t]*|--user(?:=|[ \t]+))\\?(["'][^"'`:]*["']?|[^\s"'`:]*):\\?["']?([^\s"'`\\]+)/g;
/** A user no command would hold: `<user>` and `[user]` are cut to these. */
const PLACEHOLDER_USER = /^["']?(?:<>|\[\]|user|username)\\?["']?$/i;
/** What starts, quotes or ends a command; an `&amp;` ends none. */
const COMMAND_TOKEN = /\bcurl\b|\\?["']|\\.|&#?\w{1,8};|[|;]|&&/g;

function hasCurlPassword(command: string): boolean {
  for (const [, user = "", password = ""] of command.matchAll(CURL_USER)) {
    // `-u 1000:1000` belongs to another command, as in `docker run`.
    if (/^["']?\d+["']?$/.test(user) && /^\d+\W*$/.test(password)) continue;
    const word = /^([\w-]+|\[\])\W*$/.exec(password)?.[1] ?? "";
    const placeholder = word === "[]" || isLabel(word);
    if (placeholder && PLACEHOLDER_USER.test(user)) continue;
    // Not only references, a mask, or what ends the command.
    if (/[^$<>*.,;|&)]/.test(password)) return true;
  }
  return false;
}

/** JWTs, and passwords in a `curl` command, which `\` continues below. */
function hideShapes(lines: string[], hide: Hide): void {
  let inCurl = false;
  let quote = "";
  lines.forEach((line, i) => {
    if (JWT.test(line)) hide(i);
    const first = inCurl ? 0 : line.search(/\bcurl\b/);
    if (first < 0) return;
    // Only `${PASS:-default}` holds a literal; `${PASS:?message}` does not.
    const text = line.slice(first).replace(FILLED_IN, (reference) => {
      if (/\bcurl\b/.test(reference)) return reference;
      if (reference.startsWith("<")) return "<>";
      if (reference.startsWith("[")) return "[]";
      return /^\$\{\w+:[^?]/.test(reference) && isConfigSecretValue(reference)
        ? "x"
        : "$";
    });
    let from = 0;
    // The space stands for the line break before an option at column one.
    const check = (to: number) => {
      if (hasCurlPassword(` ${text.slice(from, to)}`)) hide(i);
    };
    for (const { 0: token, index } of text.matchAll(COMMAND_TOKEN)) {
      if (token === "curl") {
        if (inCurl) continue;
        inCurl = true;
        quote = "";
        from = index;
      } else if (/["']$/.test(token)) {
        if (quote === "") quote = token;
        else if (quote === token) quote = "";
      } else if (inCurl && quote === "" && /^(?:[|;]|&&)$/.test(token)) {
        check(index);
        inCurl = false;
      }
    }
    if (inCurl) check(text.length);
    inCurl &&= endsWithBackslash(line);
  });
}

const STRING =
  /"[^"\\]*(?:\\.[^"\\]*)*"|'[^'\\]*(?:\\.[^'\\]*)*'|`[^`\\]*(?:\\.[^`\\]*)*`/y;
const UNQUOTED = /[^"'`]*/y;
/** What stands before the text of a line, also in a comment. */
const LINE_START = /[ \t]*(?:\/\/+|\*+(?!\/)|#)?[ \t]*/y;
/** The end of a line's code: also a comment, or a `\` that continues it. */
const LINE_END = /$|\/[/*]|#|\\[ \t]*$/y;
/** How many comment and empty lines may stand before the next string. */
const MAX_SKIPPED_LINES = 5;

const TYPE_ARGUMENTS = "[\\w$.[\\], |?]{0,100}";
const TYPE = `[A-Za-z_$][\\w$.]{0,60}(?:<${TYPE_ARGUMENTS}(?:<${TYPE_ARGUMENTS}>${TYPE_ARGUMENTS})?>|\\[[\\w$., |]{0,60}\\]){0,3}\\??`;
/** From a name to its value: `: string | null = `, and ` string = ` in Go. */
const TYPED = new RegExp(
  `(?:\\??[ \\t]{0,4}:[ \\t]{0,20}${TYPE}(?:[ \\t]{0,4}\\|[ \\t]{0,4}${TYPE}){0,3}|[ \\t]{1,20}string)[ \\t]{0,20}=(?![=>])[ \\t]*`,
  "y"
);

/** Past the spaces and comments at `at`; `open` when one goes on below. */
function skipComments(
  line: string,
  at: number,
  work: Work
): { at: number; open: boolean } {
  for (;;) {
    at = skip(SPACE, line, at);
    if (!line.startsWith("/*", at)) return { at, open: false };
    const close = line.indexOf("*/", at + 2);
    const end = close < 0 ? line.length : close + 2;
    work.spend(end - at);
    if (close < 0) return { at: end, open: true };
    at = end;
  }
}

function endsLine(line: string, at: number): boolean {
  LINE_END.lastIndex = at;
  return LINE_END.test(line);
}

type Pieces = {
  /** The first string with its quotes, and the text of all. */
  first: string;
  text: string;
  /** Whether the last piece has a `+` after it. */
  plus: boolean;
  /** Whether the line ends after them, and so in an open comment. */
  ends: boolean;
  open: boolean;
  /** Whether what follows ends the value on this line. */
  closes: boolean;
};

/** The strings from `at` on that `+` joins, or null without one. */
function stringPieces(line: string, at: number, work: Work): Pieces | null {
  const pieces: string[] = [];
  let plus = false;
  let open = false;
  do {
    STRING.lastIndex = at;
    const piece = STRING.exec(line)?.[0];
    if (piece === undefined) break;
    pieces.push(piece);
    ({ at, open } = skipComments(line, at + piece.length, work));
    plus = line[at] === "+";
    if (plus) ({ at, open } = skipComments(line, at + 1, work));
  } while (plus);
  const [first] = pieces;
  if (first === undefined) return null;
  const text = pieces.map((piece) => piece.slice(1, -1)).join("");
  const ends = endsLine(line, at);
  const closes = !plus && /[;,)\]}]/.test(line[at] ?? "");
  return { first, text, plus, ends, open, closes };
}

/**
 * The lines below `i` whose strings are joined to what `start` says of line
 * `i`. `bracket` is true where one `(` may still open the value.
 */
function followJoin(
  lines: string[],
  i: number,
  start: Pick<Pieces, "text" | "plus" | "ends" | "open">,
  work: Work,
  bracket = false
): { text: string; at: number[]; first: Pieces | null } {
  let { text, plus, ends, open } = start;
  let first: Pieces | null = null;
  let skipped = 0;
  const at: number[] = [];
  const limit = Math.min(lines.length, i + 1 + MAX_VALUE_LINES);
  for (let j = i + 1; j < limit && ends && skipped <= MAX_SKIPPED_LINES; j++) {
    const line = lines[j] ?? "";
    work.spend(line.length);
    const close = open ? line.indexOf("*/") : 0;
    const from = open ? close + 2 : skip(LINE_START, line, 0);
    let next = { at: line.length, open: true };
    if (close >= 0) next = skipComments(line, from, work);
    const leading = line[next.at] === "+" || (bracket && line[next.at] === "(");
    if (leading) next = skipComments(line, next.at + 1, work);
    const pieces = plus || leading ? stringPieces(line, next.at, work) : null;
    if (pieces) {
      at.push(j);
      first ??= pieces;
      text += pieces.text;
      ({ plus, ends, open } = pieces);
      skipped = 0;
    } else if (
      endsLine(line, next.at) ||
      (!open && /[/*#]/.test(line.slice(0, from)))
    ) {
      open = next.open;
      skipped++;
    } else break;
    if (leading) bracket = false;
  }
  return { text, at, first };
}

/** The literal in the default of a `${name:default}`, from its colon on. */
function defaultLiteral(text: string): { secret: boolean; closed: boolean } {
  // Without the references in it, and with the defaults of those as its own.
  const own = text
    .replace(/\$\{[^{}:]*\}/g, "")
    .replace(/\$\{[^{}:]*:/g, "")
    // The only brace closes the default: `{abc}` is `{abc` and its end.
    .replace(/(?<!#)\{[^{}:]*\}(?=[^{}]*\})/g, "");
  const end = own.indexOf("}");
  const value = (end < 0 ? own : own.slice(0, end)).trim();
  // `:-`, `:=` and `:?` in a shell, where text after `?` is a message.
  const literal = value.replace(/^[-=?+]/, "").replace(/^(?:""|''|\[\])$/, "");
  const message = /^\?.*\s/.test(value);
  // `#{null}` is an expression, `#{'x'}` a literal, `<x>` a placeholder.
  const reference = /^(?:#\{(?!')|<[^<>]*>$)/.test(literal);
  return {
    secret: isLiteral(literal.replace(/^[[{<]+/, "")) && !message && !reference,
    closed: own.replace(/\{[^{}:]*\}/g, "").includes("}"),
  };
}

/**
 * What the code rules do not see, by the names and values of the strict pass
 * when `strict`:
 *
 * - The default of a `${app.password:default}`.
 * - A string that a key starts and `+` continues on the next lines.
 * - In `code`, a string after a type (`password: string = "…"`) or one `(`,
 *   and one on a line below its key.
 */
function hideJoinedLiterals(
  lines: string[],
  code: boolean,
  strict: boolean,
  hide: Hide,
  work: Work
): void {
  const followDefault = (i: number, a: Assignment, before: string) => {
    const line = lines[i] ?? "";
    const quote = Math.max(
      ...['"', "'", "`"].map((q) => before.lastIndexOf(q))
    );
    const from = a.start - before.length + quote;
    const at = line.indexOf(":", a.start) + 1;
    const pieces = quote < 0 ? null : stringPieces(line, from, work);
    const text = pieces
      ? pieces.text.slice(at - from - 1)
      : line.slice(at, skip(UNQUOTED, line, at));
    work.spend(text.length);
    const joined =
      pieces && !defaultLiteral(text).closed
        ? followJoin(lines, i, { ...pieces, text }, work)
        : { text, at: [] };
    if (defaultLiteral(joined.text).secret) {
      for (const j of [i, ...joined.at]) hide(j);
    }
  };
  /** The lines of the value that starts below line `i`, after `at`. */
  const followBelow = (i: number, at: number) => {
    const line = lines[i] ?? "";
    let next = skipComments(line, at, work);
    const bracket = line[next.at] === "(";
    if (bracket) next = skipComments(line, next.at + 1, work);
    if (!endsLine(line, next.at)) return null;
    const start = { text: "", plus: true, ends: true, open: next.open };
    const below = followJoin(lines, i, start, work, !bracket);
    const { first } = below;
    return first && (first.ends || first.closes) ? { ...below, first } : null;
  };
  const follow = (i: number, a: Assignment) => {
    const line = lines[i] ?? "";
    const before = line.slice(Math.max(0, a.start - 200), a.start);
    const strong = !strict || isStrongKey(a.name);
    if (a.op.startsWith(":") && /\$\{[^\s{}"'`]*$/.test(before)) {
      if (strong) followDefault(i, a, before);
      return;
    }
    const end = a.start + a.name.length;
    const typeEnd =
      code && !/\bcase[ \t]+$/.test(before) ? skip(TYPED, line, end) : end;
    const typed = typeEnd > end;
    const assigned = typed || /^(?::=?|=)$/.test(a.op);
    // Not `case TOKEN:`, `ok ? token :` or `def f(token):`.
    const entry =
      typed ||
      a.op !== ":" ||
      (/(?:^|[{,])[ \t]*["'`]?$/.test(before) && line[end] !== ")");
    let from = typed ? typeEnd : a.at;
    let bracket = false;
    if (code && assigned && entry && line[from] === "(") {
      const { at } = skipComments(line, from + 1, work);
      bracket = /["']/.test(line[at] ?? "");
      if (bracket) from = at;
    }
    let found: { text: string; at: number[]; first: Pieces | null } | null;
    if (/["']/.test(line[from] ?? "")) {
      if (!(strict || assigned)) return;
      const first = stringPieces(line, from, work);
      if (!first) return;
      work.spend(first.text.length);
      const joined = followJoin(lines, i, first, work);
      // The code rules know a string without a type on the line of its key.
      if (!(typed || bracket) && joined.at.length === 0) return;
      if (bracket && !(first.ends || first.closes)) return;
      found = { ...joined, at: [i, ...joined.at], first };
    } else {
      if (!(code && assigned && entry)) return;
      found = followBelow(i, from);
    }
    const quoted = found?.first?.first ?? "";
    if (!(found && /^["']/.test(quoted))) return;
    // The code rules read a value up to its first quote of either kind.
    const value = quoted.slice(1, -1).replace(/["'].*/s, "");
    if (
      (assigned && strong && [value, found.text].some(isCodeSecretValue)) ||
      (strict && from === a.at && isStrictValue(line, a, true))
    ) {
      for (const j of found.at) hide(j);
    }
  };
  lines.forEach((line, i) => {
    if (!(strict || BASE_KEY.test(line))) return;
    for (const a of assignments(line, strict ? isStrictKey : isBaseKey)) {
      follow(i, a);
    }
  });
}

function hideRecognized(
  lines: string[],
  code: boolean,
  configRules: boolean,
  hide: Hide,
  work: Work
): void {
  hideKeyBlocks(lines, hide);
  hideShapes(lines, hide);
  lines.forEach((line, i) => {
    if (isSecretLine(line, configRules)) hide(i);
  });
  hideJoinedLiterals(lines, code, false, hide, work);
}

// --- Step 2: values on another line than their key ---

/** `name`, `param-name`, `ParameterKey`; `value`, `env-entry-value`. */
const NAME_WORD = /(?:name|key|^id|^variable|^property)$/i;
const VALUE_WORD = /(?:value|^string|^default|^example)$/i;
/** `key: value` or `key=value`; base64 padding (`YWJj==`) is not an entry. */
const ENTRY =
  /^["']?([\w.$-]+)["']?[ \t]*(?::(?=[ \t"']|$)|=(?=[^=\s]|[ \t]+\S))[ \t]*(.*)$/;
const NAME_ELEMENT =
  /<(?:[\w.:-]*(?:name|key)|id|variable|property)(?:\s[^<>]*)?>\s*([\w.$/-]+)\s*(?:<\/|$)/i;
const VALUE_ELEMENT = /<([\w.:-]*value|string|default|example)(?:\s[^<>]*)?>/i;
const NAME_ATTRIBUTE =
  /(?<![\w.:-])[\w.:-]*(?:name|key)\s*=\s*["']([^"'<>]*)["']/gi;
/** Text that goes on after a quoted word. */
const QUOTED_PROSE = /^(?:"[^"]*"|'[^']*'|`[^`]*`)[ \t]*[^\s,;#}\]]/;
const BLOCK_SCALAR = /^[|>][-+\d]*$/;
const NAME_ON_LINE =
  /(?<![\w.-])[\w.-]*(?:name|key)["'\\]{0,2}[ \t]*[:=>][ \t]*["'\\]{0,2}([\w.-]+)/gi;
const VALUE_ON_LINE =
  /(?<![\w.-])[\w.-]*(?:value|default)["'\\]{0,2}[ \t]*[:=>][ \t]*(?:"([^"]*)"|'([^']*)'|([^\s"'<,}]+))/gi;

const indentOf = (line: string) => line.length - line.trimStart().length;

/** The column of a line's text, past the dashes of list items. */
function columnOf(line: string): number {
  let at = indentOf(line);
  while (line.startsWith("- ", at)) {
    at += 2;
    while (line[at] === " ") at++;
  }
  return at;
}

/** The column of a line's first key: also past the braces that open it. */
function keyColumnOf(line: string): number {
  let at = columnOf(line);
  // Not a template's `{{` or `{%`.
  while (
    line[at] === "[" ||
    (line[at] === "{" && !/[{%]/.test(line[at + 1] ?? ""))
  ) {
    at++;
    while (line[at] === " ") at++;
  }
  return at;
}

/**
 * Where an open tag ends: at its `>`, or at a `<`, which starts another tag;
 * -1 when it goes on below. Neither counts in quotes, but a quote that stays
 * `open` on this line may be a stray one: a `>` after it ends the tag.
 */
function tagEnd(text: string): { end: number; open: string } {
  for (const m of text.matchAll(/"[^"]*"|'[^']*'|["'<>]/g)) {
    if (/^[<>]/.test(m[0])) return { end: m.index, open: "" };
    if (m[0].length === 1) {
      const end = text.indexOf(">", m.index);
      return { end, open: end < 0 ? m[0] : "" };
    }
  }
  return { end: -1, open: "" };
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

/** A word that names the secret, as a form's label does. */
const isLabel = (value: string) =>
  LABEL_WORDS.has(value.toLowerCase().replace(/[_-]/g, ""));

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

type ChildKind = "value" | "secret" | "brace" | "other";

/** Lines hidden by one value: a key between them has nothing more to hide. */
type Span = { from: number; to: number };
const NO_SPAN: Span = { from: 0, to: 0 };
const within = (i: number, span: Span) => i > span.from && i < span.to;

/** Hides the value lines of the names `isKey` accepts, in files not code. */
class SplitValues {
  private readonly yaml: boolean;
  private readonly properties: boolean;
  /** Text in which `<password>` is more likely a placeholder than a tag. */
  private readonly prose: boolean;
  /** Per line: its indentation and column, and the next line with text. */
  private readonly indents: number[];
  private readonly columns: number[];
  private readonly nexts: number[];
  private backslashes = NO_SPAN;
  private block = NO_SPAN;
  private plain = NO_SPAN;
  /** What a line is as a child of a key, once it was asked for. */
  private readonly children = new Map<number, ChildKind>();
  private readonly entriesDone = new Set<number>();
  private readonly valuesDone = new Set<number>();

  constructor(
    path: string,
    private readonly lines: string[],
    private readonly isKey: KeyTest,
    private readonly hide: Hide,
    private readonly work: Work
  ) {
    this.yaml = /\.ya?ml(?:\.|$)/i.test(path);
    this.properties = /\.properties(?:\.|$)/i.test(path);
    this.prose = /\.(?:md|mdx|markdown|txt|rst|adoc)$/i.test(path);
    this.indents = lines.map(indentOf);
    this.columns = lines.map(columnOf);
    this.nexts = new Array(lines.length);
    let next = lines.length;
    for (let i = lines.length - 1; i >= 0; i--) {
      this.nexts[i] = next;
      if (this.indents[i] !== lines[i]?.length) next = i;
    }
  }

  run(): void {
    for (let i = 0; i < this.lines.length; i++) {
      const line = this.line(i);
      if (line.length > MAX_MATCHED_LINE) continue;
      this.followNames(i);
      this.pairOnLine(i);
      this.namedTag(i);
      this.pairAcrossLines(i);
    }
  }

  private line(i: number): string {
    return this.lines[i] ?? "";
  }

  /** A line that is read again, on behalf of another one. */
  private look(i: number): string {
    const line = this.line(i);
    this.work.spend(line.length);
    return line;
  }

  /** Follows the last assignment of the line, and the last before a comment. */
  private followNames(i: number): void {
    const line = this.line(i);
    const comment = line.search(/[ \t]#/);
    const length = line.trimEnd().length;
    let last: Assignment | undefined;
    let beforeComment: Assignment | undefined;
    for (const a of assignments(line, this.isKey)) {
      const tag = /<(?:[\w.-]{1,40}:)?$/.test(
        line.slice(Math.max(0, a.start - 42), a.start)
      );
      if (tag) {
        // `<password>`, not a `<password>` that stands for a value in prose.
        if (a.op !== ">" || a.at >= length) {
          this.followTag(i, a.start + a.name.length, a.name);
        }
        continue;
      }
      const option = a.op === "" && a.name.startsWith("-");
      if (!(option || /^(?::=?|=)$/.test(a.op))) continue;
      last = a;
      if (a.start < comment) beforeComment = a;
    }
    if (beforeComment && beforeComment !== last) {
      this.follow(i, beforeComment.op, beforeComment.at);
    }
    if (last) this.follow(i, last.op, last.at);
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
    if (BLOCK_SCALAR.test(plain)) this.followBlock(i);
    else if (/^[[{\s]*$/.test(plain)) {
      this.work.nest(() => this.followChildren(i, plain));
    } else if (this.yaml && op === ":" && !/^[[{]/.test(plain)) {
      this.followPlain(i);
    }
  }

  private followBackslashes(i: number, tail: string): void {
    // Elsewhere than in .properties, ` \` ends one argument of a command.
    const ends = (text: string) =>
      !(endsWithBackslash(text) && (this.properties || !/[ \t]/.test(text)));
    if (within(i, this.backslashes) || ends(tail)) return;
    let j = i + 1;
    while (j < this.lines.length - 1 && !ends(this.look(j).trim())) j++;
    for (let k = i + 1; k <= j && k < this.lines.length; k++) this.hide(k);
    this.backslashes = { from: i, to: j };
  }

  private followQuote(i: number, quote: string, startsHere: boolean): void {
    if (startsHere) this.hide(i);
    const limit = Math.min(this.lines.length, i + 1 + MAX_VALUE_LINES);
    let end = i + 1;
    while (end < limit && !this.look(end).includes(quote)) end++;
    // Never closed: more likely a stray quote than a value this long.
    if (end === limit) end = i + 1;
    for (let j = i + 1; j <= end && j < this.lines.length; j++) this.hide(j);
  }

  /** The lines below `i` that are indented deeper than its key. */
  private *deeper(i: number, items = false): Generator<number> {
    const column = this.columns[i] ?? 0;
    for (let j = this.nexts[i] ?? 0; j < this.lines.length; ) {
      this.work.spend(0);
      const indent = this.indents[j] ?? 0;
      const item =
        items && indent === column && this.line(j).startsWith("- ", indent);
      if (indent <= column && !item) return;
      yield j;
      j = this.nexts[j] ?? this.lines.length;
    }
  }

  private followBlock(i: number): void {
    if (within(i, this.block)) return;
    let to = i;
    for (const j of this.deeper(i)) {
      if (!isReference(this.look(j).trim())) this.hide(j);
      to = j + 1;
    }
    this.block = { from: i, to };
  }

  private followPlain(i: number): void {
    if (within(i, this.block) || within(i, this.plain)) return;
    let to = i;
    for (const j of this.deeper(i)) {
      const text = this.look(j).trim();
      if (!(text.startsWith("#") || ENTRY.test(text))) this.hide(j);
      to = j + 1;
    }
    this.plain = { from: i, to };
  }

  /** The value on the next line, a list of values, or a nested `value:`. */
  private followChildren(i: number, opener: string): void {
    if (within(i, this.block)) return;
    let first = -1;
    // A comment above the first child may stand at another column.
    let comment = -1;
    for (const j of this.deeper(i, opener === "")) {
      const column = this.columns[j] ?? 0;
      if (first < 0) {
        if (this.line(j)[column] === "#") comment = column;
        else first = column;
      }
      if (column !== first && column !== comment) continue;
      const kind = this.childKind(j);
      if (kind === "value") this.hideEntry(j);
      else if (kind === "secret") this.hide(j);
      else if (kind === "brace") {
        this.work.nest(() => this.followChildren(j, "{"));
      }
    }
  }

  private childKind(i: number): ChildKind {
    const known = this.children.get(i);
    if (known) return known;
    const text = this.look(i).slice(this.columns[i]);
    const entry = ENTRY.exec(text);
    let kind: ChildKind = "other";
    if (entry) {
      if (VALUE_WORD.test(entry[1] ?? "")) kind = "value";
    } else if (/^[[{][[{\s]*$/.test(text)) {
      kind = "brace";
    } else if (!(/^[[\]{}<#]/.test(text) || QUOTED_PROSE.test(text))) {
      if (isConfigSecretValue(bareValue(text))) kind = "secret";
    }
    this.children.set(i, kind);
    return kind;
  }

  /** Line `i` is the `value` entry that belongs to a secret name. */
  private hideEntry(i: number): void {
    if (this.entriesDone.has(i)) return;
    this.entriesDone.add(i);
    const line = this.look(i);
    const tail = ENTRY.exec(line.slice(keyColumnOf(line)))?.[2] ?? "";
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

  /** A secret `name` with its `value` above or below, as entries or elements. */
  private pairAcrossLines(i: number): void {
    const line = this.line(i);
    const element = NAME_ELEMENT.exec(line)?.[1];
    if (element !== undefined) {
      if (!this.isKey(element)) return;
      const column = this.indents[i] ?? 0;
      const found = this.siblings(i, 1, column, true);
      this.siblings(i, -1, column, !found);
      return;
    }
    let column = keyColumnOf(line);
    const entry = ENTRY.exec(line.slice(column));
    if (!(entry && NAME_WORD.test(entry[1] ?? ""))) return;
    if (!this.isKey(bareValue(entry[2] ?? ""))) return;
    // After a brace on its line, the others stand where the next one does.
    if (column > (this.columns[i] ?? 0)) {
      column = keyColumnOf(this.look(this.nexts[i] ?? 0));
    }
    this.siblings(i, 1, column, false);
    // A dash or brace on the name's own line starts the item.
    if (this.indents[i] === column) this.siblings(i, -1, column, false);
  }

  /**
   * Hides the values next to the name on line `from`: those at its `column`
   * until the item ends and, when `nearest`, the first value element at any
   * column before another name. Whether it found that one.
   */
  private siblings(
    from: number,
    step: 1 | -1,
    column: number,
    nearest: boolean
  ): boolean {
    let inItem = true;
    let looking = nearest;
    for (let n = 1; n <= MAX_PAIR_LINES && (inItem || looking); n++) {
      const i = from + n * step;
      if (i < 0 || i >= this.lines.length) break;
      const line = this.look(i);
      const indent = this.indents[i] ?? 0;
      if (indent === line.length || line.length > MAX_MATCHED_LINE) continue;
      if (/^(?:[}\]]|<\/)/.test(line.slice(indent, indent + 2))) break;
      if (looking && NAME_ELEMENT.test(line)) looking = false;
      const at = keyColumnOf(line);
      const brace = at > (this.columns[i] ?? 0);
      // Less indented: outside the item, or the line that starts it.
      const edge = indent < column;
      if (edge && (step === 1 || !(at === column || brace))) inItem = false;
      const sibling = inItem && (at === column || (edge && brace));
      if (sibling && VALUE_WORD.test(ENTRY.exec(line.slice(at))?.[1] ?? "")) {
        this.hideEntry(i);
      }
      if ((sibling || looking) && this.hideValueElement(i)) looking = false;
      if (edge) inItem = false;
    }
    return nearest && !looking;
  }

  /** Hides the text of a `<value>` element on line `i`, if there is one. */
  private hideValueElement(i: number): boolean {
    const m = VALUE_ELEMENT.exec(this.look(i));
    if (!m) return false;
    if (this.valuesDone.has(i)) return true;
    this.valuesDone.add(i);
    const at = m.index + m[0].length;
    this.work.nest(() => this.followContent(i, at, m[1] ?? ""));
    return true;
  }

  /** A tag, maybe over several lines, with `name="DB_PASSWORD"` in it. */
  private namedTag(i: number): void {
    const line = this.line(i);
    let at = -1;
    for (const m of line.matchAll(NAME_ATTRIBUTE)) {
      if (this.isKey(m[1] ?? "")) at = m.index;
    }
    if (at < 0) return;
    for (let n = 0; n <= MAX_PAIR_LINES && i - n >= 0; n++) {
      const before = n === 0 ? line.slice(0, at) : this.look(i - n);
      const open = before.lastIndexOf("<");
      if (before.lastIndexOf(">") > open) return;
      const tag = /^<([\w.:-]+)/.exec(before.slice(open, open + 200))?.[1];
      if (open >= 0) {
        if (tag) this.followTag(i - n, open + 1 + tag.length, tag);
        return;
      }
    }
  }

  /** Hides `value` attributes from `at` in an open tag on, then its content. */
  private followTag(i: number, at: number, tag: string): void {
    const limit = Math.min(this.lines.length, i + MAX_VALUE_LINES);
    let quote = "";
    for (let j = i; j < limit; j++) {
      const line = this.line(j);
      if (line.length > MAX_MATCHED_LINE) return;
      // Past the end of a quoted value that started above.
      const from = j === i ? at : quote ? line.indexOf(quote) + 1 : 0;
      const rest = line.slice(from);
      const { end, open } = tagEnd(rest);
      const attributes = line.slice(
        j === i ? at : 0,
        end < 0 ? line.length : from + end
      );
      this.work.spend(attributes.length);
      if (hasLiteral(VALUE_ON_LINE, attributes, isConfigSecretValue)) {
        this.hide(j);
      }
      if (end >= 0) {
        if (rest[end] === ">" && rest[end - 1] !== "/") {
          this.followContent(j, from + end + 1, tag);
        }
        return;
      }
      quote = open;
    }
  }

  /** Hides the text of the element `tag`, whose content starts at `at`. */
  private followContent(i: number, at: number, tag: string): void {
    const close = `</${tag}`.toLowerCase();
    const limit = Math.min(this.lines.length, i + 1 + MAX_VALUE_LINES);
    const textOf = (j: number) => this.look(j).slice(j === i ? at : 0);
    let end = i;
    while (end < limit && !textOf(end).toLowerCase().includes(close)) end++;
    // Never closed: a patch that ends inside the element, or a placeholder.
    const closed = end < limit;
    if (!closed) end = this.prose ? (this.nexts[i] ?? i) : limit - 1;
    let onlyChildren = false;
    for (let j = i; j <= end && j < this.lines.length; j++) {
      const text = textOf(j).trim();
      const cdata = text.startsWith("<![CDATA[");
      if (onlyChildren || (text.startsWith("<") && !cdata)) {
        // Only a `<value>` child holds the secret, not a `<description>`, and
        // text after the first child of an open element may be anything.
        this.hideValueElement(j);
        if (!(closed || text.startsWith("<!--"))) onlyChildren = true;
        continue;
      }
      const cut = text.indexOf("</");
      const value = (cut < 0 ? text : text.slice(0, cut)).trim();
      const secret =
        j > i
          ? value !== "" && !isReference(value)
          : cdata || (isLiteral(value) && !isLabel(value));
      if (secret) this.hide(j);
      if (!closed && cut >= 0) return;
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
/** Last words of a setting about a secret (`token-uri`), not the secret. */
const SETTING_NAME =
  /(?:host|uri|url|version|algorithm|validity|expiration|type|name)$/i;
/** Nginx directives, whose value is an address. */
const PASS_DIRECTIVE = /^(?:proxy|fastcgi|uwsgi|scgi|grpc|memcached)_pass$/i;
const LONG_LINE_KEY = /pass|secret|token|credential|salt|signature|auth|cert/i;

function keyStrength(name: string): "strong" | "weak" | null {
  if (isBaseKey(name)) return "strong";
  if (PASS_DIRECTIVE.test(name)) return null;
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

/** `1.14.2`, `v2.5.1.RELEASE`, also after an artifact's name. */
const VERSION = /^(?:[\w.-]+:)?v?\d+\.\d+[\w.-]*$/;

/** Whether what follows a strict name is a credential. */
function isStrictValue(line: string, a: Assignment, code: boolean): boolean {
  const found = valueAt(line, a.at);
  if (!found || (code && !found.quoted)) return false;
  const { value, quoted } = found;
  if (isPlaceholder(value) && !isConfigSecretValue(value)) return false;
  if (value.startsWith("ENC(") || TYPE_WORDS.test(value)) return false;
  if (isLabel(value)) return false;
  // The column type of `password varchar(255)`, cut at its bracket.
  if (a.op === "" && /^\w+\(\d+$/.test(value)) return false;
  const strong = isStrongKey(a.name);
  // An address may still hold a password (`acme:hunter2@example.com`).
  const setting = SETTING_NAME.test(a.name) && !value.includes("@");
  if (!strong && (setting || VERSION.test(value))) return false;
  if (looksLikeCredential(value)) return true;
  if (!strong) return false;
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
  /:\/\/:(?![${<]|\d{1,5}\/)[^\s@]{2,200}@/,
  /:\/\/[^\s:/@"'<>]{1,100}:(?![${<]|\d{1,5}\/)[^\s@"'<>]{2,200}@/,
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
function hideSecretColumns(
  path: string,
  lines: string[],
  hide: Hide,
  work: Work
): void {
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
      work.spend(columns.length);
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

/** The strict pass on a whole text; `code` files hold no split values. */
function hideStrictly(
  path: string,
  lines: string[],
  code: boolean,
  hide: Hide,
  work: Work
): void {
  lines.forEach((line, i) => {
    // The short last line of a wrapped key, below a full one.
    const wrapped =
      /^\s*[A-Za-z0-9+/]{48,}\s*$/.test(lines[i - 1] ?? "") &&
      /^\s*[A-Za-z0-9+/]+={0,2}\s*$/.test(line);
    if (wrapped || isStrictLine(line, code)) hide(i);
  });
  hideJoinedLiterals(lines, code, true, hide, work);
  if (code) return;
  new SplitValues(path, lines, isStrongKey, hide, work).run();
  hideSecretColumns(path, lines, hide, work);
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
 *    those and the config rules for every other file. In both also JWTs,
 *    `curl -u` passwords, `${password:default}`, and joined strings; in
 *    code also strings after a type or on a line below their key.
 * 2. Not in code: values on another line than their secret-like name.
 * 3. Only when 1 or 2 hid something: the strict pass, with more names and
 *    long random words.
 * 4. A result that `fileVerdict` still refuses is withheld whole, and so is
 *    a file on which these steps run out of work.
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
  try {
    const work = new Work(content.length);
    hideRecognized(lines, code, !code, hide, work);
    if (!code) new SplitValues(path, lines, isBaseKey, hide, work).run();
    if (hidden.size > 0) hideStrictly(path, lines, code, hide, work);
  } catch (error) {
    if (error instanceof OutOfWork) return { verdict: "withheld" };
    throw error;
  }
  const text = raw
    .map((line, i) => (hidden.has(i) ? redactedLine(line) : line))
    .join("\n");
  return fileVerdict(path, text, sizeBytes) === "withheld"
    ? { verdict: "withheld" }
    : { verdict: "allowed", text, redacted: hidden.size };
}

const HUNK_HEADER = /^(@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@)(?: (.*))?$/;

/**
 * One file's section of a unified diff, with its credential lines replaced;
 * several paths (the names of a renamed file) hide what any of them hides,
 * each judged on the original patch with its own work budget. The leading `+`, `-` or space and the hunk headers stay. The old and the
 * new side are each read as a text of their own, so a changed value is found
 * below an unchanged key.
 *
 * - Paths that are not code: steps 1 to 3 of `filterFile`, the strict pass
 *   always, because a patch cannot show whether the rest of its file holds a
 *   credential.
 * - Code paths: step 1 only, but with the config rules next to the code
 *   rules, unlike `filterFile`.
 *
 * On every path, each line that `redactSecretLines` hides in the patch as
 * plain text is hidden too, so a patch never shows more than with it. A
 * private key whose END is not in the patch therefore hides the rest of the
 * patch, on both sides and in later hunks.
 *
 * A patch on which these steps run out of work has every line of its hunks
 * hidden. Otherwise it withholds nothing: paths and seed SQL are the caller's to check. A
 * value whose key is outside the patch is found only by its shape.
 */
export function filterPatch(
  paths: string | readonly string[],
  patch: string
): { text: string; redacted: number } {
  const raw = patch.split("\n");
  const hidden = new Set<number>();
  for (const [first, last] of secretRuns(raw)) {
    for (let i = first; i <= last; i++) hidden.add(i);
  }
  // Also outside the hunks read below, as in a combined diff.
  hideShapes(raw.map(withoutReturn), (i) => hidden.add(i));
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
    } else if (inHunk && line !== "\\ No newline at end of file") {
      const text = /^[-+ ]/.test(line) ? line.slice(1) : line;
      if (!line.startsWith("+")) add(before, text, i);
      if (!line.startsWith("-")) add(after, text, i);
    }
  });
  for (const path of new Set(typeof paths === "string" ? [paths] : paths)) {
    const code = fileKind(path) === "code";
    try {
      const work = new Work(patch.length);
      for (const { lines, at } of [before, after]) {
        // Without the empty hunk headings on top, a CSV header is line one.
        let top = 0;
        while (top < lines.length && lines[top] === "") top++;
        const text = lines.slice(top);
        const hide: Hide = (n) => hidden.add(at[top + n] ?? -1);
        hideRecognized(text, code, true, hide, work);
        if (code) continue;
        new SplitValues(path, text, isBaseKey, hide, work).run();
        hideStrictly(path, text, code, hide, work);
      }
    } catch (error) {
      if (!(error instanceof OutOfWork)) throw error;
      for (const { at } of [before, after]) for (const i of at) hidden.add(i);
    }
  }
  let redacted = 0;
  const text = raw.map((line, i) => {
    if (!hidden.has(i)) return line;
    redacted++;
    const header = HUNK_HEADER.exec(withoutReturn(line));
    if (header) return `${header[1]} ${redactedLine(line)}`;
    return `${/^[-+ ]/.test(line) ? line[0] : ""}${redactedLine(line)}`;
  });
  return { text: text.join("\n"), redacted };
}
