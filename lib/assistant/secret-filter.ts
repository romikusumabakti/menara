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
export const FILTER_VERSION = 3;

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
export const URL_CREDENTIALS = /:\/\/[^\s:/@]+:([^\s@/]{3,})@/g;

const KEY_NAMES =
  "(?:password|passwd|pwd|secret|client[_-]?secret|secret[_-]?key|token|auth[_-]?token|api[_-]?key|access[_-]?key(?:[_-]?id)?|private[_-]?key)";
/** Every name the credential rules know: also `_auth` for .npmrc. */
export const CONFIG_KEY_NAMES = `(?:${KEY_NAMES}|_auth)`;

// Code: key, optional closing quote, `:`/`=`/`:=`, then a quoted literal of 6+ chars on the same line.
const CODE_KEY_VALUE = new RegExp(
  `${KEY_NAMES}["'\`]?[ \\t]*(?::=|[:=])[ \\t]*["']([^"'\\n]{6,})["']`,
  "gi"
);

// Config: key, optional closing quote, `:`/`=`/`>`, then a quoted or bare value. Never crosses a newline.
const CONFIG_KEY_VALUE = new RegExp(
  `${CONFIG_KEY_NAMES}["']?[ \\t]*[:=>][ \\t]*(?:"([^"\\n]*)"|'([^'\\n]*)'|([^\\s"'<]+))`,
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
  if (!containsSecret(content, kind)) return "allowed";
  const rest = content
    .split("\n")
    .map((line) => (isPlainSetting(line) ? "" : line))
    .join("\n");
  return containsSecret(rest, kind) ? "withheld" : "allowed";
}

/** What replaces a line of free text that holds a credential. */
export const REDACTED_LINE = "[disembunyikan: berisi kredensial]";

const PRIVATE_KEY_BEGIN = /-----BEGIN [A-Z ]*PRIVATE KEY-----/;
const PRIVATE_KEY_END = /-----END [A-Z ]*PRIVATE KEY-----/;

/** Terminal colors and other control sequences, which split a name or token. */
const ESC = "\\u001b";
const TERMINAL_CODES = new RegExp(
  `${ESC}(?:\\[[0-?]*[ -/]*[@-~]|\\][^\\u0007${ESC}]*(?:\\u0007|${ESC}\\\\)?|[@-Z\\\\^_])`,
  "g"
);
const withoutCodes = (line: string) =>
  line.replace(TERMINAL_CODES, "").replaceAll("\r", "");

/**
 * The runs of lines `redactSecretLines` hides, first and last included: a
 * line with a literal secret (config rules), or a private key (PEM or
 * OpenSSH) from its BEGIN line through its END line, or through the end of
 * the text when END is missing. An END without its BEGIN (the last lines of a
 * log) hides the base64 lines right above it. A credential that only its shape
 * gives away counts too: nothing else in the text may hint at it. A line is
 * read as it is and without its terminal codes, and a command also with the
 * lines that a `\` joins to it.
 */
function* secretRuns(raw: string[]): Generator<[number, number]> {
  const lines = raw.map(withoutCodes);
  const shaped = new Set<number>();
  const hide: Hide = (i) => shaped.add(i);
  hideShapes(lines, hide);
  hideLoneWrapped(lines, hide);
  if (lines.some((line, i) => line !== raw[i])) hideShapes(raw, hide);
  /** The first line that is in no run yet. */
  let floor = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const begin = line.search(PRIVATE_KEY_BEGIN);
    if (begin < 0) {
      const ends = PRIVATE_KEY_END.test(line);
      const text = raw[i] ?? "";
      const hit =
        ends ||
        shaped.has(i) ||
        isSecretAlone(line) ||
        (text !== line && isSecretAlone(text));
      if (!hit) continue;
      let from = i;
      while (ends && from > floor && isKeyBody(lines[from - 1] ?? "")) from--;
      yield [from, i];
      floor = i + 1;
      continue;
    }
    const first = i;
    // The END may sit on the BEGIN line itself (a key pasted unwrapped).
    if (!PRIVATE_KEY_END.test(line.slice(begin + 1))) {
      i++;
      while (i < lines.length && !PRIVATE_KEY_END.test(lines[i] ?? "")) i++;
    }
    yield [first, Math.min(i, lines.length - 1)];
    floor = i + 1;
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

/** `redactSecretLines` with one REDACTED_LINE per hidden line: no line moves. */
export function redactKeepingLines(text: string): {
  text: string;
  redacted: number;
} {
  const lines = text.split("\n");
  let redacted = 0;
  for (const [first, last] of secretRuns([...lines])) {
    lines.fill(REDACTED_LINE, first, last + 1);
    redacted += last - first + 1;
  }
  return redacted === 0
    ? { text, redacted }
    : { text: lines.join("\n"), redacted };
}

/** The text holds a private key's BEGIN with no END after it. */
export function opensPrivateKey(text: string): boolean {
  const lines = text.split("\n").map(withoutCodes).join("\n");
  const [, ...keys] = lines.split(PRIVATE_KEY_BEGIN);
  const last = keys.at(-1);
  return last !== undefined && !PRIVATE_KEY_END.test(last);
}

/** The text holds a private key's END. */
export function closesPrivateKey(text: string): boolean {
  return text
    .split("\n")
    .some((line) => PRIVATE_KEY_END.test(withoutCodes(line)));
}

/** The text through its first END when no BEGIN is before that, else null. */
export function privateKeyTail(text: string): string | null {
  const lines = text.split("\n").map(withoutCodes).join("\n");
  const end = PRIVATE_KEY_END.exec(lines);
  if (!end) return null;
  const tail = lines.slice(0, end.index + end[0].length);
  return PRIVATE_KEY_BEGIN.test(tail) ? null : tail;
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
/** How far an `INSERT` without its `;` goes on in prose. */
const MAX_INSERT_LINES = 500;
/** More lines than a real file has: only an attack on the server's time. */
const MAX_LINES = 300_000;

type KeyTest = (name: string) => boolean;
type Hide = (line: number) => void;

const BASE_KEY = new RegExp(KEY_NAMES, "i");
const BASE_KEY_END = new RegExp(`${CONFIG_KEY_NAMES}$`, "i");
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
  /^\s*["']?(?=([A-Za-z0-9+/=]+))\1(?:\\[nr])*["'+,;\s]*$/.test(line);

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

/** Tokens of public services by their shape, and T-SQL's `PASSWORD = N'…'`. */
const ANYWHERE: readonly RegExp[] = [
  JWT,
  ...[
    "hooks\\.slack\\.com/services/\\w{8,}/\\w{8,}/",
    "discord(?:app)?\\.com/api/(?:v\\d{1,2}/)?webhooks/\\d{15,}/",
    "\\bglpat-",
    "\\bsk_live_",
    "\\bnpm_(?=\\w{36})",
    "\\bSG\\.[\\w-]{16,}\\.",
    "\\bGOCSPX-",
    // Not `XXXXXXXX`, which stands for a token.
  ].map((prefix) => new RegExp(`${prefix}(?!(\\w)\\1{7})[\\w-]{20,}`)),
  /\bwith\s+password\s*=\s*N'{1,3}(?!\$[({]|\{\{|<)[^'\s]/i,
];

/** What a command or a template fills in, also as `<user>` or `{user}`. */
const FILLED_IN =
  /\$?\{\{[^{}]*\}\}|\$?\{[^{}]*\}|\$\([^()]*\)|<[^<>]*>|\[[\w \t-]*\]|\$(?:env:)?\w+|%\w+%|%s\b/g;
/** The user and password of `-u user:password`, also `-su…` or `--user=…`. */
const CURL_USER =
  /\s(?:-[\d#BGIJLMNORSVZafgijklnpqsv]{0,20}u[ \t]*|--user(?:=|[ \t]+))\\?(["'`][^"'`:]*["']?|[^\s"'`:]*):\\?["']?([^\s"'`\\]+)/g;
/** A user no command would hold: `<user>` and `[user]` are cut to these. */
const PLACEHOLDER_USER = /^["'`]?(?:<>|\[\]|user|username)\\?["']?$/i;
/** What starts, quotes or ends a command; an `&amp;` ends none. */
const COMMAND_TOKEN = /\bcurl\b|\\?["']|`|\\.|&#?\w{1,8};|[|;]|&&/g;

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

/** `ANYWHERE`, and passwords in a `curl` command, which `\` continues below. */
function hideShapes(lines: string[], hide: Hide): void {
  let inCurl = false;
  let quote = "";
  // A quote of its own, unless it closes one that stands before the command.
  let backtick = false;
  let enclosed = false;
  lines.forEach((line, i) => {
    if (ANYWHERE.some((shape) => shape.test(line))) hide(i);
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
        backtick = false;
        enclosed = line.slice(0, first).split("`").length % 2 === 0;
        from = index;
      } else if (/["']$/.test(token)) {
        if (quote === "") quote = token;
        else if (quote === token) quote = "";
      } else if (token === "`") {
        if (enclosed) enclosed = false;
        else if (quote === "") backtick = !backtick;
      } else if (
        inCurl &&
        quote === "" &&
        !backtick &&
        /^(?:[|;]|&&)$/.test(token)
      ) {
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
const DECLARED = `(?:\\??[ \\t]{0,4}:[ \\t]{0,20}${TYPE}(?:[ \\t]{0,4}\\|[ \\t]{0,4}${TYPE}){0,3}|[ \\t]{1,20}string)[ \\t]{0,20}`;
const TYPED = new RegExp(`${DECLARED}=(?![=>])[ \\t]*`, "y");
/** A name with its type, and its value on the next line. */
const TYPED_ABOVE = new RegExp(`${DECLARED}$`, "y");
const VALUE_BELOW = /^[ \t]*=(?![=>])[ \t]*(?=["'])/;
/** `if token: kind = "x"`: a statement after a condition, not a type. */
const CONDITION = /(?:^|[;{}])[ \t]*(?:case|if|elif|while)\b[^;:{}]*$/;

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
 *   and one on a line below its key or its type.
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
  /** `= "…"` on the line below a name; in clean files, only after a type. */
  const followDeclaration = (i: number, end: number, before: string) => {
    const line = lines[i] ?? "";
    const next = lines[i + 1] ?? "";
    const bare = strict && skip(SPACE, line, end) === line.length;
    TYPED_ABOVE.lastIndex = end;
    if (CONDITION.test(before) || !(bare || TYPED_ABOVE.test(line))) return;
    work.spend(next.length);
    const from = VALUE_BELOW.exec(next)?.[0].length ?? 0;
    const first = stringPieces(next, from, work);
    if (!first) return;
    const { text, at } = followJoin(lines, i + 1, first, work);
    if ([first.first.slice(1, -1), text].some(isCodeSecretValue)) {
      for (const j of [i + 1, ...at]) hide(j);
    }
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
      code && !CONDITION.test(before) ? skip(TYPED, line, end) : end;
    const typed = typeEnd > end;
    if (code && strong && !typed) followDeclaration(i, end, before);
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
const ASSIGN_IF_UNSET = /(?:\|\||\?\?)=(?=[ \t"'`])/y;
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
    let to = from;
    if (isStrongKey(name)) to = skip(ASSIGN_IF_UNSET, line, from);
    if (to === from || name.startsWith("-")) to = skip(OPERATOR, line, from);
    const at = skip(SPACE, line, to);
    yield { name, start: m.index, op: line.slice(from, to), at };
  }
}

type ChildKind = "value" | "secret" | "brace" | "other";

/** Lines hidden by one value: a key between them has nothing more to hide. */
type Span = { from: number; to: number };
const NO_SPAN: Span = { from: 0, to: 0 };
const within = (i: number, span: Span) => i > span.from && i < span.to;

const PROSE = /\.(?:md|mdx|markdown|txt|rst|adoc)$/i;

/** Hides the value lines of secret names, in files that are not code. */
class SplitValues {
  private readonly isKey: KeyTest;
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
    private readonly strict: boolean,
    private readonly hide: Hide,
    private readonly work: Work
  ) {
    this.isKey = strict ? isStrongKey : isBaseKey;
    this.yaml = /\.ya?ml(?:\.|$)/i.test(path);
    this.properties = /\.properties(?:\.|$)/i.test(path);
    this.prose = PROSE.test(path);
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
      if (this.strict) this.variableBlock(i);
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
          // Also `# Usage: deploy.sh <token>`, unless its line starts with it.
          const placeholder = !/^\s*</.test(line);
          this.followTag(i, a.start + a.name.length, a.name, placeholder);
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

  /** The `default` of a Terraform `variable "db_password" {`. */
  private variableBlock(i: number): void {
    const line = this.line(i);
    const m = /^\s*variable\s+"([\w-]+)"\s*(?=\{)/.exec(line);
    if (!(m && this.isKey(m[1] ?? ""))) return;
    if (hasLiteral(VALUE_ON_LINE, line, isConfigSecretValue)) this.hide(i);
    this.follow(i, ":", m[0].length);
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

  /**
   * Hides `value` attributes from `at` in an open tag on, then its content.
   * One that may be a `placeholder` has content only when it is closed.
   */
  private followTag(
    i: number,
    at: number,
    tag: string,
    placeholder = false
  ): void {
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
          this.followContent(j, from + end + 1, tag, placeholder);
        }
        return;
      }
      quote = open;
    }
  }

  /** Hides the text of the element `tag`, whose content starts at `at`. */
  private followContent(
    i: number,
    at: number,
    tag: string,
    placeholder = false
  ): void {
    const close = `</${tag}`.toLowerCase();
    const limit = Math.min(this.lines.length, i + 1 + MAX_VALUE_LINES);
    const textOf = (j: number) => this.look(j).slice(j === i ? at : 0);
    let end = i;
    while (end < limit && !textOf(end).toLowerCase().includes(close)) end++;
    // Never closed: a patch that ends inside the element, or a placeholder.
    const closed = end < limit;
    if (!closed && placeholder) return;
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

/** A part of every name below, so that ordinary words are done at once. */
const KEY_PART =
  /pass|pw|pin|sandi|secret|cred|token|salt|key|sig|auth|cert|bearer|otp/i;

function keyStrength(name: string): "strong" | "weak" | null {
  if (!KEY_PART.test(name)) return null;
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
  if (last.endsWith("pass") && !/^(?:by|com|mini|sur|tres)pass$/.test(last)) {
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

/** Also what stands before a quote: `N'…'`, `rb"…"`, `@"…"`, `"""…"""`. */
const VALUE_OPENERS =
  /(?:\*\*)?[ \t]*(?:<!\[CDATA\[)?(?:(?:[BbEeFfNnRrUu]{1,2}|[@$]{1,2})(?=["']))?(?:""(?=")|''(?='))?/y;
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

/** `$uper5ecret!`: with a symbol no name or path has, it is no reference. */
const DOLLAR_LITERAL = /^\$[A-Za-z_][^\s$<>(){}[\]/=]*[!#%^*](?!=)/;

/** Whether what follows a strict name is a credential. */
function isStrictValue(line: string, a: Assignment, code: boolean): boolean {
  const found = valueAt(line, a.at);
  if (!found || (code && !found.quoted)) return false;
  const { value, quoted } = found;
  if (
    isPlaceholder(value) &&
    !isConfigSecretValue(value) &&
    !DOLLAR_LITERAL.test(value)
  ) {
    return false;
  }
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
/** So is the commit that an action is pinned to: `acme/build@<hash>`. */
const PINNED_COMMIT = /(?<=\w)@[0-9a-f]{40}(?![\w+/=$.~-])/g;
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
 * Without `names`, neither letters alone nor a name in camel case with one
 * number in it (`Db12MemberTransferTest`) is random.
 */
function isRandomWord(word: string, names = true): boolean {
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
  const changes = (digits + cases) / word.length;
  return (
    digits / word.length >= 0.25 ||
    (digits >= (names ? 2 : 3) && changes >= 0.35) ||
    (digits >= 2 && changes >= 0.45) ||
    (names && cases / word.length >= 0.5)
  );
}

/** Also public: the hash in the address of a Python package. */
const PACKAGE_PATH = /\/packages\/[0-9a-f]{2}\/[0-9a-f]{2}\/[0-9a-f]{60}\//;

function hasRandomWord(line: string, hit: boolean): boolean {
  const rest = line
    .replace(INTEGRITY, " ")
    .replace(PINNED_COMMIT, " ")
    .replace(UUID, " ");
  for (const [word] of rest.matchAll(LONG_WORD)) {
    if (isRandomWord(word, hit)) return true;
    // The path around one random part hides how often it changes.
    if (!word.includes("/") || PACKAGE_PATH.test(word)) continue;
    for (const part of word.split(/[/.=~]+/)) {
      if (part.length >= 20 && isRandomWord(part, false)) return true;
    }
  }
  return false;
}

/** Commands with a password, which the first group captures. */
const COMMANDS: readonly RegExp[] = [
  /\bsshpass\s+-p[ \t]*["']?([^\s"'$][^\s"']{0,200})/,
  /\b(?:mysql|mysqldump|mysqladmin|mariadb)\b[^|;]{0,200}(?:\s|["'](?!-p["']))-p["']?([^\s"'$][^\s"']{0,200})/,
  /\blogin\b[^|;]{0,200}\s-p[ \t]*["']?([^\s"'$-][^\s"']{0,200})/,
  /:([^\s:]{1,200})["']?[ \t]*\|[ \t]*(?:sudo[ \t]+)?chpasswd\b/,
];

/** Credentials that no name announces: a scheme, an address, an option. */
const SHAPES: readonly RegExp[] = [
  /\b(?:Bearer|Basic)[ \t]+(?=[A-Za-z._~+/=-]{0,200}\d)[A-Za-z0-9._~+/=-]{8,}/i,
  /:\/\/:(?![${<]|\d{1,5}\/)[^\s@]{2,200}@/,
  /:\/\/[^\s:/@"'<>]{1,100}:(?![${<]|\d{1,5}\/)[^\s@"'<>]{2,200}@/,
  /:thin:[\w$]{1,64}\/(?![${<])[^\s@/]{1,200}@/i,
  /\bidentified\s+by\s+["'][^"']/i,
  ...COMMANDS,
];

/** `-u user:password` of any command, or the user and group of `docker run`. */
const USER_OPTION =
  /(?:^|\s)-u[ \t]*["']?[A-Za-z_][^\s:"'$]{0,64}:(?!\$)[^\s"']{3}/;
/** Commands whose option may also be given a reference or another option. */
const VALUE_SHAPES: readonly RegExp[] = [
  /\b(?:sqlcmd|SQLCMD|bcp)\b[^|;]{0,200}[\s"']-P[\\"',\s]{0,6}([^\s"'\\-][^\s"'\\]{0,200})/,
  /\b(?:redis|valkey)-cli\b[^|;]{0,200}[\s"']-a[\\"',\s]{1,6}([^\s"'\\-][^\s"'\\]{0,200})/,
  /\b(?:echo|printf)\s([^|]{0,400}[^|\s])\s*\|[^|]{0,200}\blogin\b[^|]{0,200}--password-stdin/,
];
/** The user and password of HTTP basic authentication, given to a call. */
const BASIC_AUTH =
  /(?:\bauth[ \t]{0,4}=[ \t]{0,4}|\bbasic|BasicAuth|\bUsernamePassword\w{0,40})\([^(),]{1,100},[ \t]*(?:[bfru]{1,2}(?=["']))?["']([^"']{6,200})["']/;

/** The password in what a shape captured: its last word, not a reference. */
const passwordIn = (captured: string) =>
  captured
    .replace(FILLED_IN, " ")
    .replace(/%\w|\\\w|["'\\]/g, " ")
    .split(/\s+/)
    .findLast((word) => /\w/.test(word) && !word.startsWith("-"));

/** The passwords that a shape on the line gives away. */
function shapeValues(line: string): string[] {
  const values: string[] = [];
  for (const shape of VALUE_SHAPES) {
    const value = passwordIn(shape.exec(line)?.[1] ?? "");
    if (value) values.push(value);
  }
  const password = BASIC_AUTH.exec(line)?.[1] ?? "";
  if (isCodeSecretValue(password)) values.push(password);
  return values;
}

// A line that nothing else in its text confirms: `SHAPES` and `COMMANDS` would
// also hide ordinary text there, such as "Login -pastikan berhasil".

/** The first group is `sshpass`, the second a client that logs in itself. */
const COMMAND_START =
  /(?<![\w.@-])(?<!\s(?:-[uh]|--(?:user|username|host|name))[ \t=]{1,3})(?:(sshpass)|((?:mysql|mariadb)(?:-?(?:dump|admin|import|check|sh))?)|(?:docker|podman|nerdctl|buildah|skopeo|helm|oras|crane|az|oc|cf|ibmcloud)(?:\.exe)?(?:[ \t]+[^\s|;&,]{1,60}){0,3}?[ \t]+login)(?:\.exe)?(?=[\s"'\\]|$)/gi;
/** What ends a command, or starts another with a `-p` of its own. */
const COMMAND_END =
  /[|;]|&(?=[&\s])|(?<!\s--?[a-z][\w-]{0,20})\s(?:ssh|scp|mkdir|cp|kubectl|docker|podman|compose|psql|npx)\s/i;
/** Quotes may be escaped, as in JSON, or doubled, as in CSV. */
const OPTION_VALUE = String.raw`([^\s"'\\][^\s"'\\]{0,200})`;
const PASSWORD_OPTION = new RegExp(
  String.raw`[\s"'](?:-p|--password(?=[\s="',]))([\\"',=\s]{0,8})${OPTION_VALUE}`
);
/** `mysql -p acme` asks for the password: `acme` is the database. */
const ATTACHED_PASSWORD = new RegExp(
  String.raw`[\s"']-p((?:\\*["'])*)${OPTION_VALUE}`
);
const OTHER_OPTION = /\s(?:-[uhPD]|--(?!password)\w)/;
const PORT_MAPPING = /^(?:[\d.]+:)?\d{2,5}:\d{2,5}\b/;

/** The first group captures the password, whose end `d` gives. */
const LONE_PASSWORDS: readonly RegExp[] = [
  /:\/\/:(?!\d{1,5}\/)([^\s@]{2,200})@/dg,
  /:thin:[\w$]{1,64}\/([^\s@/]{1,200})@/dgi,
  /:([^\s:]{1,200})["']?[ \t]*\|[ \t]*(?:sudo[ \t]+)?chpasswd\b/dg,
  ...VALUE_SHAPES.map((shape) => new RegExp(shape, "dg")),
];
const IDENTIFIED_BY = new RegExp(
  String.raw`\bidentified\s{1,20}(?:with\s{1,20}\S{1,64}\s{1,20})?by\s{1,20}(?:password\s{1,20})?((?:\\*["'])*)${OPTION_VALUE}`,
  "gi"
);
const USER_STATEMENT =
  /\b(?:create|alter)\s+(?:user|role)\b|\bgrant\s.{1,200}\son\s/i;
const LONE_TOKEN =
  /\b(Bearer|Basic)[ \t]+(?:\\*["'])*([A-Za-z0-9._~+/=-]{8,})/gi;

/** A password, and no reference, mask or word that stands for one. */
function isLonePassword(captured: string): boolean {
  if (/^(?:<|\$\()/.test(captured)) return false;
  const value = passwordIn(captured);
  if (value === undefined || /^x+\W*$/i.test(value)) return false;
  const name = value
    .replace(/^(?:your|my)[_-]/i, "")
    .replace(/^([A-Z_-]+)[_-]\d{1,3}$|\W+$/, "$1");
  return !isLabel(name);
}

/** Where each password ends that a command or an address on the line holds. */
function* passwordEnds(line: string): Generator<number> {
  for (const shape of LONE_PASSWORDS) {
    for (const { 1: value = "", indices } of line.matchAll(shape)) {
      if (isLonePassword(value)) yield indices?.[1]?.[1] ?? 0;
    }
  }
  const starts = [...line.matchAll(COMMAND_START)];
  for (const [
    n,
    { 0: start, 1: sshpass, 2: client, index },
  ] of starts.entries()) {
    const from = index + start.length;
    const rest = line.slice(from, starts[n + 1]?.index);
    const end = rest.search(COMMAND_END);
    const options = end < 0 ? rest : rest.slice(0, end);
    const option = client ? ATTACHED_PASSWORD : PASSWORD_OPTION;
    const found = option.exec(options);
    if (!found) continue;
    const { 0: match, 1: before = "", 2: value = "" } = found;
    if (!sshpass) {
      if (PORT_MAPPING.test(value)) continue;
      // "Backup mysql -pastikan jalan" is a sentence.
      const word = !/["']/.test(before) && /^[a-z]+\W*$/.test(value);
      if (word && !OTHER_OPTION.test(options)) continue;
    }
    if (isLonePassword(value)) yield from + found.index + match.length;
  }
}

/** The passwords in commands that a `\` continues on the next lines. */
function hideLoneWrapped(lines: string[], hide: Hide): void {
  let command = "";
  /** Where each line of the command ends in it. */
  let ends: number[] = [];
  lines.forEach((line, i) => {
    const goesOn = endsWithBackslash(line) && i < lines.length - 1;
    if (!goesOn && ends.length === 0) return;
    command += `${(goesOn ? line.slice(0, -1) : line).trim()} `;
    ends.push(command.length);
    if (goesOn) return;
    let n = 0;
    for (const end of [...passwordEnds(command)].sort((a, b) => a - b)) {
      while ((ends[n] ?? end) < end) n++;
      hide(i + 1 - ends.length + n);
    }
    command = "";
    ends = [];
  });
}

function hasIdentifiedBy(line: string): boolean {
  const sql = USER_STATEMENT.test(line);
  return line
    .matchAll(IDENTIFIED_BY)
    .some(({ 0: match, 1: quote = "", 2: value = "" }) => {
      // "Members identified by 'CIF' number" is a sentence.
      if (!sql && quote === "") return false;
      const named = match.startsWith("IDENTIFIED") || (sql && quote !== "");
      if (!named && /^[a-z]+$/i.test(value)) return false;
      return isLonePassword(value);
    });
}

/** Base64 of `user:password`, which an ordinary word or amount is not. */
function isBasicToken(token: string): boolean {
  const text = Buffer.from(token, "base64").toString("utf8");
  return /^[^\p{C}\uFFFD:]*:[^\p{C}\uFFFD]+$/u.test(text);
}

function hasLoneToken(line: string): boolean {
  return line
    .matchAll(LONE_TOKEN)
    .some(({ 1: scheme = "", 2: token = "", index }) => {
      if (!isLonePassword(token.replace(/^-+/, ""))) return false;
      const basic = scheme.toLowerCase() === "basic";
      if (basic && isBasicToken(token)) return true;
      // A word, a constant's name, or `Bearer expires_in=3600`.
      if (/^(?:[A-Z]?[a-z._-]+|[A-Z._-]+)$|\w=\w/.test(token)) return false;
      const before = line.slice(Math.max(0, index - 24), index);
      if (/authorization[^A-Za-z0-9]*$/i.test(before)) return true;
      return (
        !basic &&
        /\d/.test(token) &&
        /[A-Za-z]/.test(token) &&
        // `authentication-v2`, `10.000.000/item`, `Rp10.000.000`
        !/^[A-Za-z]?[a-z]+[_-]v?\d{1,3}\W*$|^(?:Rp)?\d{1,3}(?:\.\d{3})+/i.test(
          token
        )
      );
    });
}

/** A line with a literal secret, whatever the text around it holds. */
function isSecretAlone(line: string): boolean {
  return (
    containsSecret(line, "config") ||
    hasLoneToken(line) ||
    !passwordEnds(line).next().done ||
    hasIdentifiedBy(line) ||
    isCodeSecretValue(BASIC_AUTH.exec(line)?.[1] ?? "")
  );
}

const WRAPPED_COMMANDS = [...COMMANDS, ...VALUE_SHAPES].map(
  (shape) => new RegExp(shape, "dg")
);

/** The passwords in commands that a `\` continues on the next lines. */
function hideWrappedCommands(lines: string[], { hide, collect }: Found): void {
  let command = "";
  /** Where each line of the command ends in it. */
  let ends: number[] = [];
  lines.forEach((line, i) => {
    const goesOn = endsWithBackslash(line) && i < lines.length - 1;
    if (!goesOn && ends.length === 0) return;
    command += `${(goesOn ? line.slice(0, -1) : line).trim()} `;
    ends.push(command.length);
    if (goesOn) return;
    // The shapes end at a `;`, and so at an `&&` between two commands.
    const text = command.replaceAll("&&", "; ");
    for (const shape of WRAPPED_COMMANDS) {
      let n = 0;
      for (const { 1: captured = "", indices } of text.matchAll(shape)) {
        const value = passwordIn(captured);
        if (!value) continue;
        const end = indices?.[1]?.[1] ?? 0;
        while ((ends[n] ?? end) < end) n++;
        hide(i + 1 - ends.length + n);
        collect(value);
      }
    }
    command = "";
    ends = [];
  });
}

/**
 * Without a `hit` elsewhere in the text, `-u acme:staff` and long names in
 * camel case are left alone.
 */
function isStrictLine(line: string, code: boolean, hit: boolean): boolean {
  if (line.length > MAX_MATCHED_LINE) {
    return LONG_LINE_KEY.test(line) || hasRandomWord(line, hit);
  }
  return (
    SHAPES.some((shape) => shape.test(line)) ||
    (hit && USER_OPTION.test(line)) ||
    shapeValues(line).length > 0 ||
    hasRandomWord(line, hit) ||
    hasStrictValue(line, code)
  );
}

/**
 * A line of plain text that the filter hides in a text with another
 * credential, but may show when it is read alone.
 */
export const isSecretBesideAnother = (line: string): boolean =>
  isStrictLine(line, false, true);

function hasStrictValue(line: string, code: boolean): boolean {
  for (const a of assignments(line, isStrictKey)) {
    if (isStrictValue(line, a, code)) return true;
  }
  return false;
}

// Code: the text in its strings and comments

/** The text of a string or a comment, or of its part on one line. */
type Piece = { at: number; text: string; string: boolean };

/** A comment holds plain text, also below a start that is not in a patch. */
const COMMENT_LINE = /^\s*(?:\/\/|\/?\*|#)/;
const REGEX_LITERAL = /\/(?:[^/\\[]|\\.|\[(?:[^\]\\]|\\.){0,60}\]){1,100}\//y;

/**
 * Reads the strings and comments of a code file line by line, with those that
 * go on over lines: block comments, `"""` and backticks. It knows no language
 * well: where it is wrong, a line is read as code or as text too much.
 */
class CodeReader {
  /** What closes the string or comment that is open, or "". */
  private open = "";
  private readonly hashes: boolean;
  private readonly backticks: boolean;

  constructor(path: string) {
    this.hashes = /\.(?:py|rb|php)$/i.test(path);
    this.backticks = /\.(?:[mc]?[jt]sx?|vue|go)$/i.test(path);
  }

  /** A hunk of a patch starts: what was open above it is not known. */
  reset(): void {
    this.open = "";
  }

  read(line: string): Piece[] {
    // Such a line is hidden for any name in it.
    if (line.length > MAX_MATCHED_LINE) return [];
    const pieces: Piece[] = [];
    let at = this.open ? this.take(line, 0, 0, this.open, pieces) : 0;
    const mark = /["'`#/]/g;
    while (at < line.length) {
      mark.lastIndex = at;
      at = mark.exec(line)?.index ?? line.length;
      const char = line[at] ?? "";
      if (char === "") break;
      if (char === "#" || char === "/") at = this.comment(line, at, pieces);
      else {
        const triple = char.repeat(3);
        const quote =
          !this.backticks && line.startsWith(triple, at) ? triple : char;
        at = this.take(line, at, at + quote.length, quote, pieces);
      }
    }
    return pieces;
  }

  /** Adds the comment at `at`, if there is one. Where to go on. */
  private comment(line: string, at: number, pieces: Piece[]): number {
    if (line.startsWith("/*", at)) {
      return this.take(line, at, at + 2, "*/", pieces);
    }
    const hash = line[at] === "#";
    if (hash ? this.hashes : line.startsWith("//", at)) {
      pieces.push({ at, text: line.slice(at + 1), string: false });
      return line.length;
    }
    // A quote in a regular expression opens no string.
    if (
      !hash &&
      this.backticks &&
      /(?:^|[(,=:[!&|?{;])\s*$/.test(line.slice(Math.max(0, at - 20), at))
    ) {
      return Math.max(at + 1, skip(REGEX_LITERAL, line, at));
    }
    return at + 1;
  }

  /** Adds the text from `from` to `close`, or to the end. Where to go on. */
  private take(
    line: string,
    at: number,
    from: number,
    close: string,
    pieces: Piece[]
  ): number {
    let end = line.indexOf(close, from);
    while (
      end > from &&
      close !== "*/" &&
      endsWithBackslash(line.slice(Math.max(from, end - 20), end))
    ) {
      end = line.indexOf(close, end + 1);
    }
    const goesOn =
      close.length > 1 || (close === "`" && this.backticks) ? close : "";
    this.open = end < 0 ? goesOn : "";
    const text = line.slice(from, end < 0 ? line.length : end);
    pieces.push({ at, text, string: close !== "*/" });
    return end < 0 ? line.length : end + close.length;
  }
}

/** Assignments and calls, not a comparison or a word in a sentence. */
const GIVES = /^(?::=?|=>?|\|\|=|\?\?=|[(,])$/;
/** `email: "…"`: the string belongs to that name, except after a `?`. */
const OTHER_NAME = /^[^?]*(?<![\w.-])([\w.-]+)["']?[ \t]*[:=][ \t]*$/;
const NEXT_ARGUMENT = /[ \t]*,[ \t]*/y;
/** What takes the string after it when nothing else is set. */
const FALLBACK = /(?:\|\||\?\?|\?:|\bor)[ \t]*[A-Za-z@]{0,2}$/;

/**
 * The strings that a line of code gives to a secret name, whatever stands
 * between: `password = env.X || "…"`, `password = new String("…")`. A plain
 * word is one only as a fallback, or as the default of a setting with a
 * secret name: in `token = getToken(user, "refresh")` it is ordinary.
 */
function laterLiterals(
  line: string,
  pieces: Piece[]
): { at: number; value: string; own: boolean }[] {
  let from = line.length;
  for (const a of assignments(line, isStrongKey)) {
    // Also `field("password").fill("…")`, `$("#password").val("…")`.
    const argument =
      a.op === "" &&
      /["'`][#.]?$/.test(line.slice(Math.max(0, a.start - 2), a.start)) &&
      /["'`]/.test(line[a.start + a.name.length] ?? "");
    if (!(argument || GIVES.test(a.op))) continue;
    from = a.at;
    break;
  }
  const values: { at: number; value: string; own: boolean }[] = [];
  // Where the value of an argument like `"DB_PASSWORD", ` may start.
  let next = -1;
  for (const { at, text, string } of pieces) {
    if (!string || at < from) continue;
    const value = text.replace(/\$\{[^{}]*\}/g, "");
    const fallback =
      at === next || FALLBACK.test(line.slice(Math.max(0, at - 20), at));
    const comma = isStrongKey(text) ? at + text.length + 2 : line.length;
    next = skip(NEXT_ARGUMENT, line, comma);
    if (next === comma) next = -1;
    if (
      isCodeSecretValue(value) &&
      (looksLikeCredential(value) || (fallback && !/[/:]/.test(value)))
    ) {
      const before = line.slice(Math.max(0, at - 60), at);
      const other = OTHER_NAME.exec(before)?.[1] ?? "value";
      const own = isStrongKey(other) || VALUE_WORD.test(other);
      values.push({ at, value, own });
    }
  }
  return values;
}

const isSecretText = (text: string) =>
  containsSecret(text, "config") || hasStrictValue(text, false);
/** What is filled in: `= :token`, `= {token}`, `${PASS:?message}`. */
const FILLED_IN_TEXT =
  /([=:][ \t]*)(?::[A-Za-z_]\w*|\{[A-Za-z_.]*\})|:\?[^{}"]{0,200}\}/g;

/** The strict pass on a line of code, with its strings and comments. */
function isStrictCode(line: string, pieces: Piece[], hit: boolean): boolean {
  if (isStrictLine(line, !COMMENT_LINE.test(line), hit)) return true;
  return pieces.some(({ text }) =>
    isSecretText(text.replace(FILLED_IN_TEXT, "$1$$"))
  );
}

/** The rows under a column that names a secret (Markdown tables, CSV). */
function hideSecretColumns(
  path: string,
  lines: string[],
  { hide, collect }: Found,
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
      for (const n of columns) {
        const cell = cells[n] ?? "";
        if (!isConfigSecretValue(cell) || TYPE_WORDS.test(cell)) continue;
        hide(i);
        collect(cell);
      }
    }
  }
}

/** What the rows of an `INSERT` start after. */
const ROWS = /\b(?:values|select)\b/i;
/** One value of a row, without a comma or bracket in a string counting. */
const CELL = /\bN?'[^']*(?:''[^']*)*'|'[^']*(?:''[^']*)*'|[^\s,()';][^,()';]*/g;

/**
 * The rows of an `INSERT` whose table or columns name a secret, through the
 * `;` that ends it. Without one, statements run into each other, and the rows
 * of all later ones are hidden too. In prose, which may only mention a
 * statement, that is what starts like a row, except close below the first.
 */
function hideInsertedSecrets(
  path: string,
  lines: string[],
  { hide, collect }: Found
): void {
  const prose = PROSE.test(path);
  let inside = false;
  let first = 0;
  let secret = false;
  let values = false;
  let hiding = false;
  /** Whether the first `INSERT` since a `;` names the secret, once known. */
  let own: boolean | undefined;
  let columns: string[] = [];
  lines.forEach((line, i) => {
    const far = prose && inside && i - first >= MAX_INSERT_LINES;
    const start = line.search(/\binsert\s+into\b/i);
    if (start >= 0) {
      if (!inside || far) {
        first = i;
        secret = false;
        hiding = false;
        own = undefined;
      }
      inside = true;
      values = false;
      columns = [];
    }
    if (!inside) return;
    let from = Math.max(0, start);
    if (!values) {
      const above = line.slice(0, from);
      const at = line.slice(from).search(ROWS);
      const head = at < 0 ? line.slice(from) : line.slice(from, from + at);
      values = at >= 0 || ROWS.test(above);
      if (!assignments(above + head, isStrongKey).next().done) secret = true;
      const names = head.slice(head.indexOf("(") + 1).split(/[\s,()]+/);
      columns.push(...names.filter((name) => name !== "").slice(0, 500));
      from = at < 0 ? line.length : from + at + "values".length;
    }
    hiding ||= values && secret;
    if (values) own ??= secret;
    const rowsOnly = prose && (far || !own);
    if (hiding && line.includes("'") && (!rowsOnly || /^\s*[(,']/.test(line))) {
      hide(i);
      const cells = line.slice(from).match(CELL) ?? [];
      const complete = cells.length % columns.length === 0;
      cells.forEach((cell, n) => {
        if (complete && isStrongKey(columns[n % columns.length] ?? "")) {
          collect(cell.replace(/^N?'|'$/g, ""));
        }
      });
    }
    if (line.trimEnd().endsWith(";")) inside = false;
  });
}

/**
 * `Password:`, then the value alone on the next line, also in a code fence;
 * and the option `--password` as an item of a list, then the value as the next.
 */
function hideValuesBelow(lines: string[], hide: Hide): void {
  lines.forEach((line, i) => {
    const option =
      /^\s*(?:- +)?["']?(-{1,2}\w[\w-]*)["']?,?\s*$/.exec(line)?.[1] ?? "";
    if (/^\s*(?:- |["'])/.test(line) && isStrongKey(option)) {
      const next = lines[i + 1] ?? "";
      const value = bareValue(next.trim().replace(/^-[ \t]+/, ""));
      if (isConfigSecretValue(value) && !/^(?:-|\$\()/.test(value)) hide(i + 1);
    }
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

/**
 * The strict pass on a whole text; `code` files hold no split values. A text
 * starts anew at the lines in `starts`, as the hunks of a patch do; `hit` is
 * false for a patch of code in which steps 1 and 2 found nothing.
 */
function hideStrictly(
  path: string,
  lines: string[],
  code: boolean,
  found: Found,
  work: Work,
  hit = true,
  starts?: ReadonlySet<number>
): void {
  const { hide } = found;
  const hideValue: Hide = (i) => {
    hide(i);
    for (const value of valuesAlone(lines[i] ?? "")) found.collect(value);
  };
  const reader = code ? new CodeReader(path) : null;
  lines.forEach((line, i) => {
    // The short last line of a wrapped key, below a full one.
    const wrapped =
      /^\s*[A-Za-z0-9+/]{48,}\s*$/.test(lines[i - 1] ?? "") &&
      /^\s*[A-Za-z0-9+/]+={0,2}\s*$/.test(line);
    if (starts?.has(i)) reader?.reset();
    const pieces = reader?.read(line);
    if (
      pieces ? isStrictCode(line, pieces, hit) : isStrictLine(line, false, true)
    ) {
      hide(i);
    }
    if (wrapped) hide(i);
    for (const { value, own } of laterLiterals(line, pieces ?? [])) {
      hide(i);
      if (own) found.collect(value);
    }
  });
  hideWrappedCommands(lines, found);
  if (hit) hideJoinedLiterals(lines, code, true, hideValue, work);
  if (code) return;
  new SplitValues(path, lines, true, hideValue, work).run();
  hideSecretColumns(path, lines, found, work);
  hideInsertedSecrets(path, lines, found);
  hideValuesBelow(lines, hideValue);
}

// --- Step 4: a hidden value on other lines ---

/** The value on a line without its key: `- x`, `value: x`, `<value>x</value>`. */
function valuesAlone(line: string): string[] {
  const text = line.slice(keyColumnOf(line));
  const entry = ENTRY.exec(text)?.[2];
  const element = /(?:>|\[CDATA\[)([^<>]+?)(?:\]\]>)?<\//.exec(text)?.[1];
  return [text, entry ?? "", element ?? ""].map(bareValue);
}

const OPTION_PASSWORD =
  /(?:\s-u[ \t]*["']?[^\s:"']{1,64}:|[\s"']-p[ \t]*["']?|\bidentified by ["'])([^\s"']{6,200})/gi;

/** The values that a hidden line gives to its secret names. */
function valuesOnLine(line: string): string[] {
  const values = shapeValues(line);
  for (const [, password = ""] of line.matchAll(OPTION_PASSWORD)) {
    values.push(password);
  }
  for (const [, password = ""] of line.matchAll(URL_CREDENTIALS)) {
    values.push(password);
  }
  for (const a of assignments(line, isStrongKey)) {
    const found = valueAt(line, a.at);
    // Not a word near the name: `the token (ACME-12)`, `| password | … |`.
    const directive = a.op === "" && a.start === skip(SPACE, line, 0);
    const given =
      /^(?::=?|=>?|>|\|\|=|\?\?=)$/.test(a.op) ||
      a.name.startsWith("-") ||
      directive ||
      (found?.quoted && a.op !== "|");
    if (!(found && given)) continue;
    const { value } = found;
    // `${DB_PASSWORD:-x}` as it stands after its name, and `x&next=y`.
    const end = value.includes("{") ? value : value.replace(/\}.*$/, "");
    values.push(value, end.replace(/^-/, ""), value.replace(/&.*$/, ""));
  }
  return values;
}

/**
 * Names that other lines give as well: of algorithms and encodings, a ticket
 * (`ACME-12`), a column type cut at its bracket, a CSS variable.
 */
const NAMED_LIKE =
  /^(?:(?:[Ss][Hh][Aa]|[Bb]ase|[Uu][Tt][Ff]|[Aa][Ee][Ss]|[Oo][Aa]uth)[-_]?\d+(?:mb\d)?$|[A-Z]{2,10}-\d{1,5}$|\w+\(\d|--)/;

/** `Pa$$w0rd1`: a dollar sign within a word, not before `$NAME`. */
const DOLLAR_IN_WORD = /\w\$\$|[\w$]\$[a-z]/;

/**
 * Whether other lines with this value repeat the credential: at least six
 * characters, letters with a digit or symbol. A plain word (`postgres`) or a
 * number is as likely something else.
 */
const isDistinct = (value: string) => {
  // Without what refers to another value: `%NAME%`, `$(command)`, `@Name`.
  const own = value.replace(FILLED_IN, "").replace(/^(?:\$\(|[@{]+)/, "");
  const literal = DOLLAR_LITERAL.test(value) || DOLLAR_IN_WORD.test(value);
  return (
    value.length <= MAX_REPEATED &&
    looksLikeCredential(literal ? value : own) &&
    !isLabel(value) &&
    !VERSION.test(value) &&
    !NAMED_LIKE.test(value)
  );
};

const MAX_REPEATED = 1000;
const PLACES = MAX_REPEATED + 1;
const WORD = /[\p{L}\p{N}]+/gu;

/**
 * Letters right before a value that are none of it: `\nx`, `-px`. Each is
 * taken out of a copy of its own, for a value may hold the other.
 */
const GLUED: readonly RegExp[] = [/\\[nrt]/g, /(?<![\w-])-[pPaw]/g];

type Found = { hide: Hide; collect: (value: string) => void };

/** What the filters found in one text. */
class Findings implements Found {
  readonly lines = new Set<number>();
  /**
   * The collected values by their first word, then by where it stands in them
   * and their length, so that a line is compared with the few it can hold and
   * not with every one.
   */
  private readonly values = new Map<string, Map<number, Set<string>>>();

  readonly hide: Hide = (i) => {
    this.lines.add(i);
  };

  readonly collect = (value: string): void => {
    if (!isDistinct(value)) return;
    const [word = ""] = value.match(WORD) ?? [];
    const place = value.indexOf(word) * PLACES + value.length;
    const places = this.values.get(word) ?? new Map<number, Set<string>>();
    this.values.set(word, places);
    places.set(place, (places.get(place) ?? new Set()).add(value));
  };

  /** Hides every line that holds a value of a hidden line as a whole word. */
  hideRepeated(lines: string[], from: number, work: Work): void {
    for (const i of this.lines) {
      const line = lines[i] ?? "";
      work.spend(line.length);
      for (const value of valuesOnLine(line)) this.collect(value);
    }
    if (this.values.size === 0) return;
    for (let i = from; i < lines.length; i++) {
      if (this.lines.has(i)) continue;
      const line = lines[i] ?? "";
      const copies = GLUED.map((glued) => line.replace(glued, " "));
      const texts = new Set([line, ...copies]);
      if ([...texts].some((text) => this.holdsValue(text, work))) this.hide(i);
    }
  }

  private holdsValue(line: string, work: Work): boolean {
    for (const { 0: word, index } of line.matchAll(WORD)) {
      for (const [place, values] of this.values.get(word) ?? []) {
        const at = index - Math.floor(place / PLACES);
        const end = at + (place % PLACES);
        work.spend(end - at);
        if (at < 0 || !values.has(line.slice(at, end))) continue;
        // It ends with a symbol, or where a word ends.
        const inWord = `${line[end - 1]}${line[end] ?? ""}`.match(WORD)?.[0];
        if (inWord?.length !== 2) return true;
      }
    }
    return false;
  }
}

// --- The filters ---

/**
 * A whole line `name: ${NAME:default}` whose default is a switch or number.
 * No digit in the names: one could be a credential that stands elsewhere too.
 */
const PLAIN_SETTING =
  /^\s*(?:- )?(["']?)([a-z_.-]{1,100})\1\s{0,4}[:=]\s{0,20}(["']?)\$\{[a-z_.-]{1,100}:-?(?:true|false|null|(\d{1,9}))\}\3,?\s*$/i;
/** A number is a setting only as a duration: `${OTP:482913}` may be a code. */
const DURATION_NAME =
  /(?:ttl|seconds|secs|minutes|hours|days|millis|[._-]ms|expiry|expiration|timeout|lifetime|validity)$/i;

/**
 * A line that the rules hide for its name, but that holds no value of its
 * own: `auth: ${MAIL_AUTH:true}`, `token-ttl: ${TOKEN_TTL:86400}`. It is shown
 * again only at the end, so it still counts as a hit for the strict pass.
 */
function isPlainSetting(line: string): boolean {
  const [, , name = "", , digits] = PLAIN_SETTING.exec(line) ?? [];
  return (
    KEY_PART.test(name) &&
    (digits === undefined || DURATION_NAME.test(name)) &&
    ![...TOKEN_PATTERNS, ...ANYWHERE].some((shape) => shape.test(line)) &&
    !hasRandomWord(line, true)
  );
}

/** Lines are split on `\n` only: a `\r` stays, but is not matched. */
const withoutReturn = (line: string) =>
  line.endsWith("\r") ? line.slice(0, -1) : line;
const redactedLine = (line: string) =>
  line.endsWith("\r") ? `${REDACTED_LINE}\r` : REDACTED_LINE;

/** What separates like a space, and what takes no space at all. */
const SPACE_LIKE = /[\r\u0085\u00a0\u2000-\u200a\u2028\u2029\u202f\u3000]/g;
const ZERO_WIDTH = /[\0\u00ad\u200b-\u200f\u2060\ufeff]/g;
const plain = (line: string) =>
  line.replace(SPACE_LIKE, " ").replace(ZERO_WIDTH, "");

/**
 * The texts to search for the lines of one: itself and, when it holds unusual
 * separators (a lone `\r`, a no-break space, zero-width characters), a copy
 * with ordinary ones. Both, so that the copy never shows more. Without a NUL
 * too: text in UTF-16 may stand below 8 KiB that `isBinary` reads.
 */
function readings(lines: string[]): string[][] {
  const copy = lines.map(plain);
  return copy.some((line, i) => line !== lines[i]) ? [lines, copy] : [lines];
}

/**
 * What a repository file becomes before it is stored: its text with every
 * credential line replaced by REDACTED_LINE, or "withheld". The number of
 * lines never changes, so line numbers match the repository.
 *
 * 1. The lines the present rules recognize: the code rules for code files,
 *    those and the config rules for every other file. In both also JWTs, the
 *    tokens of public services, `curl -u` passwords, T-SQL's
 *    `PASSWORD = N'…'`, `${password:default}`, and joined strings; in code
 *    also strings after a type or on a line below their key.
 * 2. Not in code: values on another line than their secret-like name.
 * 3. Only when 1 or 2 hid something: the strict pass, with more names and
 *    long random words; in code also the text in strings and comments.
 * 4. Every other line that repeats a value hidden for a strong name.
 * 5. A line that is only a switch or a duration (`isPlainSetting`) is shown.
 * 6. A result that `fileVerdict` still refuses is withheld whole, and so is
 *    a file on which these steps run out of work, or with too many lines.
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
  if (raw.length > MAX_LINES) return { verdict: "withheld" };
  const found = new Findings();
  try {
    const texts = readings(raw.map(withoutReturn)).map((lines) => ({
      lines,
      work: new Work(content.length),
    }));
    for (const { lines, work } of texts) {
      hideRecognized(lines, code, !code, found.hide, work);
      if (!code) new SplitValues(path, lines, false, found.hide, work).run();
    }
    if (found.lines.size > 0) {
      for (const { lines, work } of texts) {
        hideStrictly(path, lines, code, found, work);
      }
      for (const { lines, work } of texts) found.hideRepeated(lines, 0, work);
    }
  } catch (error) {
    if (error instanceof OutOfWork) return { verdict: "withheld" };
    throw error;
  }
  const hidden = new Set(
    [...found.lines].filter((i) => !isPlainSetting(raw[i] ?? ""))
  );
  const text = raw
    .map((line, i) => (hidden.has(i) ? redactedLine(line) : line))
    .join("\n");
  return fileVerdict(path, text, sizeBytes) === "withheld"
    ? { verdict: "withheld" }
    : { verdict: "allowed", text, redacted: hidden.size };
}

const HUNK_HEADER = /^(@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@)(?: (.*))?$/;

/** One side of a patch: its lines, where they stand, and where hunks start. */
class Side {
  readonly lines: string[] = [];
  readonly at: number[] = [];
  readonly starts = new Set<number>();

  add(text: string, i: number): void {
    this.lines.push(text);
    this.at.push(i);
  }

  addHeading(text: string, i: number): void {
    this.add(text, i);
    this.starts.add(this.lines.length);
  }

  /** Without the empty headings on top, so a CSV header is line one. */
  trim(): void {
    const first = this.lines.findIndex((line) => line !== "");
    const top = first < 0 ? this.lines.length : first;
    this.lines.splice(0, top);
    this.at.splice(0, top);
    const starts = [...this.starts].map((i) => i - top);
    this.starts.clear();
    for (const i of starts) this.starts.add(i);
  }
}

/**
 * One file's section of a unified diff, with its credential lines replaced;
 * several paths (the names of a renamed file) hide what any of them hides,
 * each judged on the original patch with its own work budget. The leading
 * `+`, `-` or space and the hunk headers stay. The old and the new side are
 * each read as a text of their own, so a changed value is found below an
 * unchanged key.
 *
 * - Steps 1 to 3 of `filterFile`, the strict pass always, because a patch
 *   cannot show whether the rest of its file holds a credential.
 * - Code paths: with the config rules next to the code rules, unlike
 *   `filterFile`.
 * - Step 4 on the whole patch: a value hidden on one side is hidden on both.
 *
 * On every path, each line that `redactSecretLines` hides in the patch as
 * plain text is hidden too, so a patch never shows more than with it. A
 * private key whose END is not in the patch therefore hides the rest of the
 * patch, on both sides and in later hunks.
 *
 * A line that `isPlainSetting` recognizes is shown again, as in a file.
 *
 * A patch on which these steps run out of work, or with too many lines, has
 * every line of its hunks hidden. Otherwise it withholds nothing: paths and
 * seed SQL are the caller's to check. A value whose key is outside the patch
 * is found only by its shape.
 */
export function filterPatch(
  paths: string | readonly string[],
  patch: string
): { text: string; redacted: number } {
  const raw = patch.split("\n");
  const firstHunk = Math.max(
    0,
    raw.findIndex((line) => line.startsWith("@@"))
  );
  const found = new Findings();
  if (raw.length > MAX_LINES) {
    for (let i = firstHunk; i < raw.length; i++) found.hide(i);
    return redactPatch(raw, found.lines);
  }
  for (const [first, last] of secretRuns(raw)) {
    for (let i = first; i <= last; i++) found.hide(i);
  }
  // Also outside the hunks read below, as in a combined diff.
  const whole = readings(raw.map(withoutReturn));
  for (const lines of whole) hideShapes(lines, found.hide);
  const before = new Side();
  const after = new Side();
  const inHunks: number[] = [];
  let inHunk = false;
  raw.forEach((rawLine, i) => {
    const line = withoutReturn(rawLine);
    const header = HUNK_HEADER.exec(line);
    if (header) {
      inHunk = true;
      inHunks.push(i);
      // Git repeats a line of the file here, which may be the credential.
      before.addHeading(header[2] ?? "", i);
      after.addHeading(header[2] ?? "", i);
    } else if (inHunk && line !== "\\ No newline at end of file") {
      inHunks.push(i);
      const text = /^[-+ ]/.test(line) ? line.slice(1) : line;
      if (!line.startsWith("+")) before.add(text, i);
      if (!line.startsWith("-")) after.add(text, i);
    }
  });
  before.trim();
  after.trim();
  try {
    for (const path of new Set(typeof paths === "string" ? [paths] : paths)) {
      const code = fileKind(path) === "code";
      const work = new Work(patch.length * whole.length);
      const texts = [before, after].flatMap(({ lines, at, starts }) =>
        readings(lines).map((text) => ({
          text,
          starts,
          hide: (n: number) => found.hide(at[n] ?? -1),
        }))
      );
      for (const { text, hide } of texts) {
        hideRecognized(text, code, true, hide, work);
        if (!code) new SplitValues(path, text, false, hide, work).run();
      }
      const hit = !code || found.lines.size > 0;
      for (const { text, starts, hide } of texts) {
        const { collect } = found;
        hideStrictly(path, text, code, { hide, collect }, work, hit, starts);
      }
    }
    for (const lines of whole) {
      const texts = lines.map((line) => line.replace(/^[-+ ]/, ""));
      found.hideRepeated(texts, firstHunk, new Work(patch.length));
    }
  } catch (error) {
    if (!(error instanceof OutOfWork)) throw error;
    for (const i of inHunks) found.hide(i);
  }
  return redactPatch(raw, found.lines);
}

function redactPatch(
  raw: string[],
  hidden: ReadonlySet<number>
): { text: string; redacted: number } {
  let redacted = 0;
  const text = raw.map((line, i) => {
    if (!hidden.has(i)) return line;
    if (isPlainSetting(line.replace(/^[-+ ]/, ""))) return line;
    redacted++;
    const header = HUNK_HEADER.exec(withoutReturn(line));
    if (header) return `${header[1]} ${redactedLine(line)}`;
    return `${/^[-+ ]/.test(line) ? line[0] : ""}${redactedLine(line)}`;
  });
  return { text: text.join("\n"), redacted };
}
