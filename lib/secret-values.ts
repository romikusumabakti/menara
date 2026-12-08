import { TOKEN_PATTERNS } from "@/lib/assistant/secret-filter";

// Text a person must read to decide on it (a command an agent asks to run, a
// file it asks to write), shown with only the secret VALUES masked in place:
// everything around a value stays visible, so a credential never hides what
// runs or what is written (lib/assistant/secret-filter#redactSecretLines,
// which replaces whole lines, is for text nobody approves).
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
// or a shell separator (a bare word with `$` or a backtick stays shown).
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
const URL_PASSWORD = /(:\/\/[^\s:/@]+:)([^\s@/$`;|&<>()'"]+)(@)/g;
const PEM_BEGIN = /-----BEGIN [A-Z ]*PRIVATE KEY-----/;
const PEM_END = /-----END [A-Z ]*PRIVATE KEY-----/;
const PEM_MARKER = /-----(?:BEGIN|END) [A-Z ]*PRIVATE KEY-----/g;
const BASE64_LINE = /^[ \t]*[A-Za-z0-9+/=]{16,}[ \t]*$/;

/**
 * Text a shell may act on: an expansion or substitution ($, backtick), a
 * separator, pipe or redirection. A value holding any of it is shown whole,
 * whatever its quotes (single quotes nest in a double-quoted `sh -c`): a
 * mask must never hide something that runs.
 */
const SHELL_ACTIVE = /[$`;|&<>\n]/;

/** A key naming where a secret lives (a file, a folder), not the secret. */
const LOCATION_KEY = /[_.-](?:file|dir|path)$/i;

/** A quoted value keeps its quotes; a value the shell acts on stays shown. */
function maskValue(key: string, value: string): string {
  if (LOCATION_KEY.test(key)) return value;
  const quote = value[0] === "'" || value[0] === '"' ? value[0] : "";
  const inner = quote ? value.slice(1, -1) : value;
  if (inner === "" || SHELL_ACTIVE.test(inner)) return value;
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

export function maskSecretValues(text: string): string {
  let out = maskKeyBodies(text.split("\n")).join("\n");
  out = out.replace(PEM_MARKER, MASKED_VALUE);
  for (const pattern of TOKEN_PATTERNS) {
    if (pattern.source.includes("PRIVATE KEY")) continue;
    out = out.replace(new RegExp(pattern.source, "g"), MASKED_VALUE);
  }
  out = out.replace(URL_PASSWORD, `$1${MASKED_VALUE}$3`);
  out = out.replace(AUTH_SCHEME, `$1$2${MASKED_VALUE}`);
  out = out.replace(
    ASSIGNMENT,
    (_m, key: string, sep: string, value: string) =>
      `${key}${sep}${maskValue(key, value)}`
  );
  out = out.replace(OPTION, (_m, key: string, sep: string, value: string) =>
    value.startsWith("-")
      ? `${key}${sep}${value}`
      : `${key}${sep}${maskValue(key, value)}`
  );
  return out;
}
