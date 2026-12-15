import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { locales } from "@/i18n/locales";
import {
  applyCopySource,
  buildSetupInput,
  type CopySourceLike,
  type DraftContext,
  defaultDeployDir,
  draftFromSetup,
  emptyDraft,
  PUBLIC_POLICY,
  parseRepoKey,
  parseSetupInput,
  repoKeyOf,
  variableHandling,
} from "@/lib/setup/draft";
import {
  issueMessagePath,
  SETUP_ISSUE_MESSAGE_CODES,
} from "@/lib/setup/issues";

const UUID = "0197f3a0-1b2c-7def-8000-0123456789f1";
const SERVER = "0197f3a0-1b2c-7def-8000-0123456789c1";

const ctx: DraftContext = {
  projectKey: "HRIS",
  slug: "staging",
  suggestedServices: [
    { role: "backend", serviceName: "hris-staging-api-1" },
    { role: "frontend", serviceName: "hris-staging-web-1" },
  ],
  suggestedEntryPort: 8104,
  defaultZoneId: UUID,
};

const source: CopySourceLike = {
  environment: { id: UUID },
  serverId: SERVER,
  targets: [
    {
      componentKey: "hris",
      sourceBranch: "release/1.x",
      autoDeploy: true,
      services: ["api", "web"],
      tagVariable: "IMAGE_TAG",
      preStartCommand: null,
      healthUrl: null,
      healthTimeoutSeconds: 240,
      backupBeforeDeploy: true,
    },
  ],
  database: { kind: "shared", databaseHostId: UUID },
  domain: { kind: "tunnel", zoneId: UUID, accessPolicyId: "pol-staff" },
  variables: [
    {
      name: "APP_NAME",
      kind: "plain",
      escrow: false,
      hasValue: true,
      copyable: true,
      value: "Hris",
    },
    // A server never sends this; the draft must not keep it if one did.
    {
      name: "SMTP_PASSWORD",
      kind: "secret",
      escrow: false,
      hasValue: true,
      copyable: true,
      value: "leaked-secret",
    } as CopySourceLike["variables"][number],
    {
      name: "DATA_KEY",
      kind: "secret",
      escrow: true,
      hasValue: true,
      copyable: false,
    },
    // Escrowed plain: a server sends no value; if one did, it is not kept.
    {
      name: "ESCROW_PLAIN",
      kind: "plain",
      escrow: true,
      hasValue: true,
      copyable: false,
      value: "escrow-leak",
    } as CopySourceLike["variables"][number],
    {
      name: "SESSION",
      kind: "generated",
      escrow: false,
      hasValue: true,
      copyable: false,
    },
  ],
};

describe("defaults", () => {
  it("puts the deploy dir under /deployments/<project key>-<slug>", () => {
    expect(defaultDeployDir(ctx)).toBe("/deployments/hris-staging");
    const dirs = (repoOf: Record<string, string> | undefined) =>
      (
        buildSetupInput(
          emptyDraft(UUID, [
            { componentKey: "api" },
            { componentKey: "web" },
            { componentKey: "worker" },
          ]),
          { ...ctx, repoOf }
        ).input as { targets: { deployDir: string }[] }
      ).targets.map((t) => t.deployDir);
    // One repository: its services share the stack dir.
    const one = repoKeyOf(UUID, "acme/hris");
    expect(dirs({ api: one, web: one, worker: one })).toEqual([
      "/deployments/hris-staging",
      "/deployments/hris-staging",
      "/deployments/hris-staging",
    ]);
    // Another repository's bundle would overwrite the stack's: its own dir,
    // shared by its services.
    const other = repoKeyOf(UUID, "acme/hris-web");
    expect(dirs({ api: one, web: other, worker: other })).toEqual([
      "/deployments/hris-staging",
      "/deployments/hris-staging-web",
      "/deployments/hris-staging-web",
    ]);
    // A service of unknown repository is never put in another's dir.
    expect(dirs(undefined)).toEqual([
      "/deployments/hris-staging",
      "/deployments/hris-staging-web",
      "/deployments/hris-staging-worker",
    ]);
  });

  it("builds the input from the draft with the defaults filled in", () => {
    const draft = {
      ...emptyDraft(UUID, [{ componentKey: "hris" }]),
      name: "Staging",
      serverId: SERVER,
    };
    draft.targets[0] = { ...draft.targets[0], services: "api, web" } as never;
    const { input, issues } = buildSetupInput(draft, ctx);
    expect(issues).toEqual([]);
    const parsed = parseSetupInput(input);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.input.targets[0]?.deployDir).toBe(
      "/deployments/hris-staging"
    );
    expect(parsed.input.targets[0]?.services).toEqual(["api", "web"]);
    expect(parsed.input.services).toEqual(ctx.suggestedServices);
  });

  it("makes the role follow the database name until it is edited", () => {
    const base = emptyDraft(UUID, [{ componentKey: "hris" }]);
    const shared = (dbRole: string | null) => ({
      ...base,
      database: {
        ...base.database,
        kind: "shared" as const,
        dbName: "hris_qa",
        dbRole,
      },
    });
    const db = (draft: ReturnType<typeof shared>) =>
      (buildSetupInput(draft, ctx).input as { database: { dbRole: string } })
        .database.dbRole;
    expect(db(shared(null))).toBe("hris_qa");
    expect(db(shared("hris_owner"))).toBe("hris_owner");
  });

  it("turns a resolved setup back into an explicit draft", () => {
    const setup = {
      projectId: UUID,
      name: "QA",
      copyFromEnvironmentId: null,
      server: { serverId: SERVER },
      targets: [
        {
          componentKey: "hris",
          sourceBranch: "main",
          autoDeploy: true,
          deployDir: "/deployments/hris-qa",
          services: ["api", "web"],
          tagVariable: "IMAGE_TAG",
          preStartCommand: null,
          healthUrl: null,
          healthTimeoutSeconds: 180,
          backupBeforeDeploy: false,
        },
      ],
      services: [{ role: "backend" as const, serviceName: "hris-qa-api-1" }],
      database: {
        kind: "shared" as const,
        databaseHostId: SERVER,
        dbName: "hris_qa",
        dbRole: "hris_qa",
        passwordVariable: "DB_PASSWORD",
      },
      variables: [
        { name: "SMTP_PASSWORD", kind: "secret" as const, copy: true },
        { name: "DATA_KEY", kind: "secret" as const, value: "" },
      ],
      domain: {
        kind: "tunnel" as const,
        zoneId: SERVER,
        label: "hris-qa",
        accessPolicyId: null,
        entryPort: 8104,
      },
    };
    const draft = draftFromSetup(setup, [
      { field: "variables.DATA_KEY", code: "valueRequired" },
    ]);
    expect(draft.targets[0]?.services).toBe("api, web");
    expect(draft.serviceNames).toEqual({ backend: "hris-qa-api-1" });
    expect(draft.database).toMatchObject({ dbName: "hris_qa", dbRole: null });
    expect(draft.domain).toMatchObject({
      label: "hris-qa",
      accessPolicyId: PUBLIC_POLICY,
      entryPort: "8104",
    });
    expect(
      draft.variables.map((v) => [v.name, variableHandling(v), v.required])
    ).toEqual([
      ["SMTP_PASSWORD", "copy", false],
      ["DATA_KEY", "enter", true],
    ]);
    // Built again, it is the same setup.
    const rebuilt = parseSetupInput(
      buildSetupInput(draft, { ...ctx, suggestedServices: [] }).input
    );
    expect(rebuilt.ok && rebuilt.input.database).toEqual(setup.database);
    expect(rebuilt.ok && rebuilt.input.domain).toEqual(setup.domain);
  });

  it("keeps a container name the user edited", () => {
    const draft = {
      ...emptyDraft(UUID, [{ componentKey: "hris" }]),
      serviceNames: { backend: "hris-custom-1" },
    };
    const { input } = buildSetupInput(draft, ctx);
    expect((input as { services: unknown }).services).toEqual([
      { role: "backend", serviceName: "hris-custom-1" },
      { role: "frontend", serviceName: "hris-staging-web-1" },
    ]);
  });

  it("uses the suggested entry port, and asks for one when there is none", () => {
    const draft = {
      ...emptyDraft(UUID, [{ componentKey: "hris" }]),
      domain: {
        kind: "tunnel" as const,
        zoneId: "",
        label: null,
        accessPolicyId: "pol-staff",
        entryPort: null,
        hostname: "",
      },
    };
    const withPort = buildSetupInput(draft, ctx);
    expect(
      (withPort.input as { domain: { entryPort: number } }).domain.entryPort
    ).toBe(8104);
    const without = buildSetupInput(draft, {
      ...ctx,
      suggestedEntryPort: null,
    });
    expect(without.issues).toContainEqual({
      field: "domain.entryPort",
      code: "required",
    });
    // The probe still asks the server, which is where the suggestion comes from.
    const probe = buildSetupInput(draft, {
      ...ctx,
      suggestedEntryPort: null,
      probe: true,
    });
    expect(probe.issues).toEqual([]);
  });

  it("reports a schema failure as an invalid issue at the field", () => {
    const draft = emptyDraft(UUID, [{ componentKey: "hris" }]);
    const parsed = parseSetupInput(buildSetupInput(draft, ctx).input);
    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.issues).toContainEqual({
      field: "targets.0.services",
      code: "invalid",
    });
  });
});

describe("copying from an environment", () => {
  const base = emptyDraft(UUID, [{ componentKey: "hris" }]);

  it("fills the server, target, database, domain and variables", () => {
    const draft = applyCopySource(base, source, [SERVER]);
    expect(draft.copyFromEnvironmentId).toBe(UUID);
    expect(draft.serverId).toBe(SERVER);
    expect(draft.targets[0]).toMatchObject({
      sourceBranch: "release/1.x",
      autoDeploy: true,
      services: "api, web",
      backupBeforeDeploy: true,
      deployDir: null,
    });
    expect(draft.database).toMatchObject({
      kind: "shared",
      databaseHostId: UUID,
    });
    expect(draft.domain).toMatchObject({
      kind: "tunnel",
      accessPolicyId: "pol-staff",
      entryPort: null,
    });
    expect(draft.variables.map((v) => v.name)).toEqual([
      "APP_NAME",
      "SMTP_PASSWORD",
      "DATA_KEY",
      "ESCROW_PLAIN",
      "SESSION",
      // The shared database needs its password variable.
      "DB_PASSWORD",
    ]);
  });

  it("leaves a server the caller may not use unchosen", () => {
    expect(applyCopySource(base, source, []).serverId).toBe("");
  });

  it("never keeps a secret value, and says how each value is handled", () => {
    const draft = applyCopySource(base, source, [SERVER]);
    expect(JSON.stringify(draft)).not.toContain("leaked-secret");
    expect(JSON.stringify(draft)).not.toContain("escrow-leak");
    const by = Object.fromEntries(
      draft.variables.map((v) => [v.name, variableHandling(v)])
    );
    expect(by).toEqual({
      APP_NAME: "enter",
      SMTP_PASSWORD: "copy",
      DATA_KEY: "enter",
      ESCROW_PLAIN: "enter",
      SESSION: "generate",
      DB_PASSWORD: "generate",
    });
    const entries = (
      buildSetupInput(draft, ctx).input as {
        variables: Record<string, unknown>[];
      }
    ).variables;
    expect(entries.find((e) => e.name === "SMTP_PASSWORD")).toEqual({
      name: "SMTP_PASSWORD",
      kind: "secret",
      copy: true,
    });
    expect(entries.find((e) => e.name === "SESSION")).toEqual({
      name: "SESSION",
      kind: "generated",
    });
    expect(entries.find((e) => e.name === "APP_NAME")).toMatchObject({
      value: "Hris",
    });
  });

  it("requires a value for a secret that is not copyable", () => {
    const draft = applyCopySource(base, source, [SERVER]);
    const { issues } = buildSetupInput(draft, ctx);
    expect(issues).toContainEqual({
      field: "variables.DATA_KEY",
      code: "valueRequired",
    });
    // An escrowed plain value must be entered too, not re-sent as prefilled.
    expect(issues).toContainEqual({
      field: "variables.ESCROW_PLAIN",
      code: "valueRequired",
    });
  });
});

describe("issue messages", () => {
  function messages(locale: string): Record<string, unknown> {
    return JSON.parse(readFileSync(`messages/${locale}.json`, "utf8"));
  }
  const at = (tree: unknown, path: string) =>
    path
      .split(".")
      .reduce<unknown>((n, k) => (n as Record<string, unknown>)?.[k], tree);

  it("lists every code the setup can report", async () => {
    // The tables the codes come from (a new code must be added to the list).
    const { SETUP_ERRORS } = await import(
      "@/server/services/environment-setup"
    );
    const { VARIABLE_ERRORS } = await import("@/server/services/variables");
    const { TARGET_ERRORS } = await import("@/server/services/deploys");
    const { DOMAIN_ERRORS } = await import("@/lib/domains/errors");
    for (const table of [
      SETUP_ERRORS,
      VARIABLE_ERRORS,
      TARGET_ERRORS,
      DOMAIN_ERRORS,
    ]) {
      for (const code of Object.keys(table)) {
        expect(SETUP_ISSUE_MESSAGE_CODES, code).toContain(code);
      }
    }
  });

  for (const locale of locales) {
    it(`${locale} has a message for every code`, () => {
      const tree = messages(locale);
      for (const code of SETUP_ISSUE_MESSAGE_CODES) {
        expect(
          typeof at(tree, issueMessagePath(code)),
          `${locale} ${code}`
        ).toBe("string");
      }
      expect(typeof at(tree, issueMessagePath("not-a-code"))).toBe("string");
    });
  }
});

describe("parseRepoKey", () => {
  it("round-trips repoKeyOf", () => {
    const id = "0197f3a0-1b2c-7def-8000-0123456789c2";
    expect(parseRepoKey(repoKeyOf(id, "acme/web"))).toEqual({
      ciConnectionId: id,
      repoFullName: "acme/web",
    });
  });
});
