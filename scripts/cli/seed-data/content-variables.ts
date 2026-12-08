// Demo environment variables and the service templates they are filled from
// (seed-steps/content seedVariables). Pure data: every value is fictional,
// every host is under example.invalid, and the random-looking ones derive
// from a seed string, so the same environment always gets the same values.
import { createHash } from "node:crypto";
import type { VariableKind } from "@/lib/db/schema";
import {
  type DemoComponent,
  type DemoEnvironmentSlug,
  type DemoProject,
  environmentUrl,
} from "./catalog";

/** A service variable template, as an admin would define it. */
export interface DemoTemplate {
  name: string;
  kind: VariableKind;
  required: boolean;
  // Plain only; may contain {url} and {envSlug}.
  defaultValue: string | null;
  // Generated only, 16–128.
  generatedLength: number | null;
  description: string;
}

const plain = (
  name: string,
  required: boolean,
  defaultValue: string | null,
  description: string
): DemoTemplate => ({
  name,
  kind: "plain",
  required,
  defaultValue,
  generatedLength: null,
  description,
});

const secret = (
  name: string,
  required: boolean,
  description: string
): DemoTemplate => ({
  name,
  kind: "secret",
  required,
  defaultValue: null,
  generatedLength: null,
  description,
});

const JWT_LENGTH = 48;
const SECRET_LENGTH = 24;

export const BACKEND_TEMPLATES: readonly DemoTemplate[] = [
  plain("APP_URL", true, "{url}", "URL publik aplikasi di environment ini."),
  plain(
    "DB_HOST",
    true,
    "db-{envSlug}.example.invalid",
    "Host PostgreSQL per tahap (dev, qa, demo)."
  ),
  plain("DB_NAME", true, null, "Nama database aplikasi."),
  plain("DB_USER", true, null, "User database yang dipakai aplikasi."),
  secret("DB_PASSWORD", true, "Kata sandi user database."),
  {
    name: "JWT_SECRET",
    kind: "generated",
    required: true,
    defaultValue: null,
    generatedLength: JWT_LENGTH,
    description: "Kunci penanda token sesi; dibuat otomatis.",
  },
  plain(
    "MAIL_HOST",
    false,
    "smtp.example.invalid",
    "Server SMTP untuk email notifikasi peserta."
  ),
  plain("MAIL_FROM", false, null, "Alamat pengirim email notifikasi."),
  secret("MAIL_PASSWORD", true, "Kata sandi akun SMTP."),
  plain("S3_BUCKET", false, null, "Bucket dokumen peserta (KTP, formulir)."),
  plain(
    "LOG_LEVEL",
    false,
    "info",
    "Tingkat log: debug di Dev, info di QA, warn di Demo."
  ),
];

export const FRONTEND_TEMPLATES: readonly DemoTemplate[] = [
  plain(
    "PUBLIC_API_URL",
    true,
    "{url}/api",
    "Alamat API yang dipanggil dari browser."
  ),
  plain(
    "PUBLIC_ENV_NAME",
    false,
    "{envSlug}",
    "Label environment yang tampil di pojok layar."
  ),
];

/** The templates of a demo service. */
export const templatesFor = (
  component: Pick<DemoComponent, "service">
): readonly DemoTemplate[] =>
  component.service === "backend" ? BACKEND_TEMPLATES : FRONTEND_TEMPLATES;

/**
 * The one required variable left unset, so the missing-required warning
 * shows there: a secret, which "Fill from template" cannot fill.
 */
export const MISSING_REQUIRED = {
  environment: "DEMOPORTAL/qa",
  name: "MAIL_PASSWORD",
} as const;

/** A variable to write, its value in clear (the step encrypts non-plain). */
export interface DemoVariable {
  name: string;
  kind: VariableKind;
  value: string;
}

const LOG_LEVELS: Record<DemoEnvironmentSlug, string> = {
  dev: "debug",
  qa: "info",
  demo: "warn",
};

/** `length` base64url characters derived from `seed`. */
export function derivedValue(seed: string, length: number): string {
  let out = "";
  for (let block = 0; out.length < length; block++) {
    out += createHash("sha256")
      .update(`menara-demo-variable:${seed}:${block}`)
      .digest("base64url");
  }
  return out.slice(0, length);
}

/**
 * The variables of one demo environment: its services' template variables
 * (but {@link MISSING_REQUIRED}) plus TZ, which no template defines.
 * `seed` (the environment's id) keys the secret and generated values.
 */
export function planVariables(
  project: DemoProject,
  slug: DemoEnvironmentSlug,
  components: readonly Pick<DemoComponent, "service">[],
  seed: string
): DemoVariable[] {
  const url = environmentUrl(project, slug);
  const host = new URL(url).hostname;
  const app = project.app.replace(/^demo-/, "");
  const projectSlug = project.key.toLowerCase();
  const values: Record<string, string> = {
    APP_URL: url,
    DB_HOST: `db-${slug}.example.invalid`,
    DB_NAME: `${app}_${projectSlug}_${slug}`,
    DB_USER: `${app}_app`,
    DB_PASSWORD: derivedValue(`${seed}:DB_PASSWORD`, SECRET_LENGTH),
    JWT_SECRET: derivedValue(`${seed}:JWT_SECRET`, JWT_LENGTH),
    MAIL_HOST: "smtp.example.invalid",
    MAIL_FROM: `noreply@${host}`,
    MAIL_PASSWORD: derivedValue(`${seed}:MAIL_PASSWORD`, SECRET_LENGTH),
    S3_BUCKET: `${projectSlug}-${slug}-dokumen`,
    LOG_LEVEL: LOG_LEVELS[slug],
    PUBLIC_API_URL: `${url}/api`,
    PUBLIC_ENV_NAME: slug,
  };
  const templates = [
    ...new Map(
      components.flatMap(templatesFor).map((t) => [t.name, t])
    ).values(),
  ];
  const skip =
    `${project.key}/${slug}` === MISSING_REQUIRED.environment
      ? MISSING_REQUIRED.name
      : null;
  const variables = templates
    .filter((t) => t.name !== skip)
    .map((t): DemoVariable => {
      const value = values[t.name];
      if (value === undefined) throw new Error(`No demo value for ${t.name}`);
      return { name: t.name, kind: t.kind, value };
    });
  return [...variables, { name: "TZ", kind: "plain", value: "Asia/Jakarta" }];
}
