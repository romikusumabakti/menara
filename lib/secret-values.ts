import { TOKEN_PATTERNS } from "@/lib/assistant/secret-filter";

// Text kept after the fact (a command's activity row, the Assistant's tool
// parts and audit; a file's preview on its approval) with only the secret
// VALUES masked in place: everything around a value stays visible
// (lib/assistant/secret-filter#redactSecretLines replaces whole lines). A
// command's approval never uses it: the approver reads the command
// verbatim (ApprovalSummary.sealed), since no masking is sure to hide
// nothing that runs. Values that may be what runs stay shown: a non-token,
// a path, a helper or command key's, a variable the text expands later.
//
// Masked: the value of a secret-named assignment or option
// (`PGPASSWORD=…`, `--password=…`, `--token …`, `"api_key": "…"`), an
// Authorization scheme's credential (`Bearer …`), a URL's password
// (`://user:…@`), a credential recognisable by its shape (an AWS key, a
// GitHub token, …), and a private key: its BEGIN and END markers and, only
// between a BEGIN and its END, the lines made of base64 alone. A marker
// without its END masks only itself.

/** What replaces a masked value. */
export const MASKED_VALUE = "••••";

const KEY =
  "[A-Za-z0-9_.-]*(?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|credentials?)[A-Za-z0-9_.-]*";
// A quoted value (its quotes kept) or a bare word up to a quote, a space
// or a shell separator; masked only when it is a plain token (TOKEN_SAFE).
const VALUE = `'[^'\\n]*'|"[^"\\n]*"|[^\\s'";|&<>()]+`;

/** `NAME=value`, `name: value`, `"name": "value"`, `--name=value`. */
const ASSIGNMENT = new RegExp(
  `(${KEY})(["']?[ \\t]*[=:][ \\t]*)(${VALUE})`,
  "gi"
);
/** `--name value` (an option whose value follows a space). */
const OPTION = new RegExp(`(--?${KEY})([ \\t]+)(${VALUE})`, "gi");
/** `Bearer …`, `Basic …`, `Token …`. */
const AUTH_SCHEME = /\b(Bearer|Basic|Token)([ \t]+)([A-Za-z0-9._~+/=-]{8,})/g;
/** The password of `scheme://user:password@host` (a plain one only). */
const URL_PASSWORD = /(:\/\/[^\s:/@]+:)([A-Za-z0-9._~+=%-]+)(@)/g;
const PEM_BEGIN = /-----BEGIN [A-Z ]*PRIVATE KEY-----/;
const PEM_END = /-----END [A-Z ]*PRIVATE KEY-----/;
const PEM_MARKER = /-----(?:BEGIN|END) [A-Z ]*PRIVATE KEY-----/g;
const BASE64_LINE = /^[ \t]*[A-Za-z0-9+/=]{16,}[ \t]*$/;

/**
 * The characters a credential is made of. A value holding anything else (a
 * quote of either kind, a backslash, whitespace, `$`, a backtick, a
 * separator, …) is shown whole, whatever its own quotes: quotes nest and
 * close across words, so only a plain token is sure to hide nothing that
 * runs.
 */
const TOKEN_SAFE = /^[A-Za-z0-9._~+/=:@%-]+$/;

/**
 * A key naming where a secret lives (a file, a folder) or what produces it
 * (a command, a helper the tool runs: `credential.helper`,
 * `RESTIC_PASSWORD_COMMAND`, msmtp `passwordeval`), not the secret itself.
 */
const SHOWN_KEY =
  /(?:file|dir|path|command|cmd|helper|eval|exec|program|prog|script|hook|process)$/i;

/** A path or an executable reference (`/…`, `./…`, `../…`, `~…`). */
const PATH_LIKE = /^(?:\/|\.\.?\/|~)/;

/** A value shown whole: a path or a program, never only a secret. */
const shownAsIs = (inner: string): boolean =>
  PATH_LIKE.test(inner) || !TOKEN_SAFE.test(inner);

/** A quoted value keeps its quotes; only a plain token is masked. */
function maskValue(key: string, value: string): string {
  if (SHOWN_KEY.test(key)) return value;
  const quote = value[0] === "'" || value[0] === '"' ? value[0] : "";
  const inner = quote ? value.slice(1, -1) : value;
  if (shownAsIs(inner)) return value;
  return `${quote}${MASKED_VALUE}${quote}`;
}

/** Masks the private key body lines between a BEGIN marker and its END. */
function maskKeyBodies(lines: string[]): string[] {
  const out = [...lines];
  for (let i = 0; i < out.length; i++) {
    if (!PEM_BEGIN.test(out[i] ?? "")) continue;
    const end = out.findIndex((line, j) => j > i && PEM_END.test(line));
    if (end < 0) continue;
    for (let j = i + 1; j < end; j++) {
      if (BASE64_LINE.test(out[j] ?? "")) out[j] = MASKED_VALUE;
    }
    i = end;
  }
  return out;
}

/** The text expands `key` as a variable (`$KEY`, `${KEY}`): it may run. */
function expandedLater(text: string, key: string): boolean {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) return false;
  return new RegExp(`\\$(?:\\{)?${key}(?![A-Za-z0-9_])`).test(text);
}

export function maskSecretValues(text: string): string {
  let out = maskKeyBodies(text.split("\n")).join("\n");
  out = out.replace(PEM_MARKER, MASKED_VALUE);
  for (const pattern of TOKEN_PATTERNS) {
    if (pattern.source.includes("PRIVATE KEY")) continue;
    out = out.replace(new RegExp(pattern.source, "g"), MASKED_VALUE);
  }
  out = out.replace(URL_PASSWORD, `$1${MASKED_VALUE}$3`);
  out = out.replace(
    AUTH_SCHEME,
    (match, scheme: string, sep: string, value: string) =>
      PATH_LIKE.test(value) ? match : `${scheme}${sep}${MASKED_VALUE}`
  );
  out = out.replace(
    ASSIGNMENT,
    (_m, key: string, sep: string, value: string) =>
      `${key}${sep}${expandedLater(text, key) ? value : maskValue(key, value)}`
  );
  out = out.replace(OPTION, (_m, key: string, sep: string, value: string) =>
    value.startsWith("-")
      ? `${key}${sep}${value}`
      : `${key}${sep}${maskValue(key, value)}`
  );
  return out;
}
