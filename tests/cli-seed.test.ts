import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { pgClient } from "@/lib/db";
import { isEncrypted } from "@/lib/secrets";
import {
  DEMO_ACCOUNTS,
  runSeed,
  type SeedOptions,
  SeedRefusedError,
  seedDemo,
} from "@/scripts/cli/seed";
import { DEMO_PROJECTS } from "@/scripts/cli/seed-data/catalog";
import { descriptionFor } from "@/scripts/cli/seed-data/content-issues";
import {
  planBuilds,
  planDeployments,
  plannedTargets,
} from "@/scripts/cli/seed-data/deploys";
import {
  ORIGINAL_ISSUES,
  PROJECT_ISSUES,
} from "@/scripts/cli/seed-data/issues";
import { DEMO_STAFF } from "@/scripts/cli/seed-data/people";
import { seedAssistant } from "@/scripts/cli/seed-steps/assistant";
import {
  seedEnvironments,
  seedProjects,
  seedServers,
  seedServices,
} from "@/scripts/cli/seed-steps/catalog";
import {
  plannedUploads,
  type SeedStorage,
} from "@/scripts/cli/seed-steps/content-files";
import type { SeedContext } from "@/scripts/cli/seed-steps/context";
import { seedDeploys } from "@/scripts/cli/seed-steps/deploys";
import { seedIssues } from "@/scripts/cli/seed-steps/issues";
import { seedKnowledge } from "@/scripts/cli/seed-steps/knowledge";
import { seedAccounts, seedStaff } from "@/scripts/cli/seed-steps/people";

// The seed against a real Postgres: a throwaway database made in the local
// menara-postgres container (superuser password read from the container,
// never printed) and dropped afterwards.
//
//   SEED_SCRATCH=1 env -u SECRETS_KEY bun --bun vitest run tests/cli-seed.test.ts
const enabled = process.env.SEED_SCRATCH === "1";

describe("menara seed demo arguments", () => {
  it("rejects an unknown subcommand or flag", async () => {
    const original = console.error;
    console.error = () => {};
    try {
      expect(await runSeed(["nope"])).toBe(1);
      expect(await runSeed(["demo", "--bogus"])).toBe(1);
    } finally {
      console.error = original;
    }
  });
});

// The fixed end of the demo history in these tests.
const NOW = new Date("2026-11-16T08:00:00Z");
// When the first seed wrote DEMOPORTAL's sample issues on that instance.
const FIRST_SEED = new Date("2026-10-01T03:00:00Z");

describe("demo deploy history plan", () => {
  const host = (p: { defaultServer: string }) => p.defaultServer;
  const builds = planBuilds(NOW, "example.invalid");
  const deployments = planDeployments(NOW, builds, plannedTargets(), host);

  it("is deterministic", () => {
    expect(planBuilds(NOW, "example.invalid")).toEqual(builds);
    expect(planDeployments(NOW, builds, plannedTargets(), host)).toEqual(
      deployments
    );
  });

  it("plans fake 40-hex commits and unique tags per component", () => {
    expect(builds.every((b) => /^[0-9a-f]{40}$/.test(b.commitSha))).toBe(true);
    const tags = builds.map((b) => `${b.componentKey} ${b.tag}`);
    expect(new Set(tags).size).toBe(tags.length);
    expect(
      builds.every((b) => b.commitAuthorEmail.endsWith("@example.invalid"))
    ).toBe(true);
  });

  it("ends every deployment, in the 30 days before now", () => {
    expect(deployments.length).toBeGreaterThan(0);
    const start = NOW.getTime() - 31 * 24 * 3600_000;
    for (const d of deployments) {
      expect(["success", "failed"]).toContain(d.status);
      expect(d.finishedAt.getTime()).toBeLessThan(NOW.getTime());
      expect(d.createdAt.getTime()).toBeGreaterThan(start);
      expect(d.startedAt <= d.scriptStartedAt).toBe(true);
      expect(d.scriptStartedAt <= d.finishedAt).toBe(true);
    }
    expect(deployments.some((d) => d.status === "failed")).toBe(true);
    expect(deployments.some((d) => d.trigger === "rollback")).toBe(true);
    // The last word on every target is a success.
    const lastByTarget = new Map<string, string>();
    for (const d of deployments) {
      lastByTarget.set(`${d.projectKey} ${d.slug} ${d.componentKey}`, d.status);
    }
    expect(lastByTarget.size).toBe(plannedTargets().length);
    expect([...lastByTarget.values()].every((s) => s === "success")).toBe(true);
  });
});

describe.skipIf(!enabled)("menara seed demo on a real Postgres", () => {
  const dbName = `seed_${randomBytes(4).toString("hex")}`;
  const password = enabled
    ? encodeURIComponent(
        execFileSync("podman", [
          "exec",
          "menara-postgres",
          "printenv",
          "POSTGRES_PASSWORD",
        ])
          .toString()
          .trim()
      )
    : "";
  const base = `postgres://postgres:${password}@127.0.0.1:5432`;
  const admin = postgres(`${base}/postgres`, { max: 1, onnotice: () => {} });
  let sql: ReturnType<typeof postgres>;
  let db: ReturnType<typeof drizzle>;

  const lines: string[] = [];
  const options = (over: Partial<SeedOptions> = {}): SeedOptions => ({
    printPasswords: false,
    force: false,
    nodeEnv: "test",
    hashPassword: async (p) => `hash:${p}`,
    encryptSecret: (p) => `enc:v1:${p.length}`,
    out: (l) => lines.push(l),
    now: NOW,
    ...over,
  });
  const accountLines = () =>
    lines.filter((l) => l.startsWith("created") || l.startsWith("exists"));

  const counts = async () => {
    const [row] = await sql`
      select
        (select count(*) from projects)::int as projects,
        (select count(*) from project_groups)::int as "projectGroups",
        (select count(*) from chat_conversations)::int as "chatConversations",
        (select count(*) from environments)::int as environments,
        (select count(*) from servers)::int as servers,
        (select count(*) from issues)::int as issues,
        (select count(*) from users)::int as users,
        (select count(*) from accounts)::int as accounts,
        (select count(*) from project_members)::int as members,
        (select count(*) from apps)::int as apps,
        (select count(*) from app_components)::int as components,
        (select count(*) from ci_connections)::int as ci,
        (select count(*) from project_apps)::int as "projectApps",
        (select count(*) from project_services)::int as "projectServices",
        (select count(*) from project_component_branches)::int as branches,
        (select count(*) from deploy_targets)::int as targets,
        (select count(*) from builds)::int as builds,
        (select count(*) from deployments)::int as deployments,
        (select count(*) from runs)::int as runs,
        (select count(*) from runs where kind = 'test')::int as "testRuns",
        (select count(*) from saved_views)::int as "savedViews",
        (select count(*) from labels)::int as labels,
        (select count(*) from issue_labels)::int as "issueLabels",
        (select count(*) from milestones)::int as milestones,
        (select count(*) from issue_comments)::int as comments,
        (select count(*) from notifications)::int as notifications,
        (select count(*) from activity_log)::int as activity,
        (select count(*) from knowledge_collections)::int as collections,
        (select count(*) from knowledge_documents)::int as documents,
        (select count(*) from knowledge_revisions)::int as revisions,
        (select count(*) from knowledge_links)::int as links,
        (select count(*) from knowledge_attachments)::int as "knowledgeAssets",
        (select count(*) from issue_attachments)::int as attachments,
        (select count(*) from environment_variables)::int as variables,
        (select count(*) from service_variable_templates)::int as "variableTemplates",
        (select count(*) from assistant_conversations)::int as conversations,
        (select count(*) from assistant_messages)::int as "assistantMessages"`;
    return row as Record<string, number>;
  };
  let first: Record<string, number>;

  beforeAll(async () => {
    await admin.unsafe(`create database ${dbName}`);
    sql = postgres(`${base}/${dbName}`, {
      max: 2,
      onnotice: () => {},
      connection: { TimeZone: "UTC" },
    });
    db = drizzle({ client: sql });
    await migrate(db, { migrationsFolder: "drizzle" });
    // Rows that exist before seeding: a real project under the DEMO key
    // (with a Dev environment without an app and a real DEMO-1), a real
    // NPMB, DEMOPORTAL as the first seed wrote it (no client, its 4 sample
    // issues: demo data), a
    // real collection named like a demo one, and someone else already
    // called Joko Santoso.
    await sql`insert into projects (key, name) values ('DEMO', 'Customer Demo')`;
    await sql`
      insert into projects (key, name, client)
      values ('NPMB', 'Membership (in-house)', 'In-house')`;
    await sql`insert into projects (key, name) values ('DEMOPORTAL', 'Demo Portal')`;
    for (const issue of ORIGINAL_ISSUES) {
      await sql`
        insert into issues (project_id, number, title, status, type, priority, created_at, updated_at)
        select id, ${issue.number}, ${issue.title}, ${issue.status}, ${issue.type}, ${issue.priority},
          ${FIRST_SEED}, ${FIRST_SEED}
        from projects where key = 'DEMOPORTAL'`;
    }
    await sql`
      insert into knowledge_collections (name, description, rank)
      values ('Catatan Teknis', 'Our own notes', 'a0')`;
    await sql`
      insert into environments (project_id, name, slug, kind)
      select id, 'Dev', 'dev', 'dev' from projects where key = 'DEMO'`;
    await sql`
      insert into issues (project_id, number, title, description)
      select id, 1, 'A real issue', 'kept' from projects where key = 'DEMO'`;
    await sql`
      insert into users (id, name, email, role)
      values (uuidv7(), 'Joko Santoso', 'joko@other.invalid', 'engineer')`;
  });

  afterAll(async () => {
    // The app's own pool, when a test used the services on this database.
    if (process.env.DATABASE_URL?.endsWith(`/${dbName}`)) {
      await pgClient().end();
    }
    await sql?.end();
    await admin.unsafe(`drop database if exists ${dbName} with (force)`);
    await admin.end();
  });

  it("seeds every area on the first run", async () => {
    lines.length = 0;
    const inserted = await seedDemo(db, options({ printPasswords: true }));
    first = await counts();
    const newIssues = Object.values(PROJECT_ISSUES).flat().length;
    expect(newIssues).toBe(45);
    expect(first).toMatchObject({
      projects: 5,
      // The two projects created now (NPCP, BSAC) bring their groups.
      projectGroups: 2,
      // General, from the migration, and one for each of those two.
      chatConversations: 3,
      // DEMO keeps its own Dev; NPMB gets none; the other 3 × 3.
      environments: 10,
      servers: 3,
      // 7 sign-in accounts, 9 staff (Joko's name was taken), 1 pre-existing.
      users: 17,
      accounts: 7,
      // demo-engineer, demo-qa and demo-ba in DEMOPORTAL, staff in NPCP/BSAC (11).
      members: 14,
      // Services are registered without an app (Stage 8).
      apps: 0,
      components: 5,
      ci: 1,
      projectApps: 0,
      projectServices: 5,
      branches: 5,
      targets: 15,
      // DEMO-1 (real) + DEMOPORTAL 8 + NPCP and BSAC 15 each.
      issues: 39,
      labels: 9,
      // NPCP and BSAC 2 each, DEMOPORTAL 2 from the content step.
      milestones: 6,
      // 2 per sign-in account.
      savedViews: 14,
      // Panduan Operasional (4 documents, and 3 of the content step's 4) is
      // seeded; the real Catatan Teknis gets none of its 3 + 4. The content
      // document with an image waits for object storage, which this run has
      // not. One content document links a fixture one.
      collections: 2,
      documents: 7,
      revisions: 1,
      links: 3,
      knowledgeAssets: 0,
      attachments: 0,
      // DEMOPORTAL and NPCP 14 per environment (DEMOPORTAL QA 13), BSAC 12;
      // DEMO's real Dev none.
      variables: 119,
      // 11 per backend, 2 per frontend, on all 5 demo services.
      variableTemplates: 37,
      // demo-admin's chats: the one pinned to DEMO (real here) is skipped.
      conversations: 2,
      assistantMessages: 4,
    });
    expect(first.builds).toBe(66);
    expect(first.deployments).toBeGreaterThan(40);
    expect(first.runs).toBe((first.deployments ?? 0) + (first.testRuns ?? 0));
    // QA results on the issues pinned to a demo QA environment.
    expect(first.testRuns).toBe(17);
    // The fixture's threads plus the content step's, 2–6 per issue.
    expect(first.comments).toBe(155);
    expect(first.issueLabels).toBeGreaterThan(30);
    expect(first.notifications).toBeGreaterThan(0);
    expect(first.activity).toBeGreaterThan(40);
    expect(inserted.projects).toBe(2);
    expect(inserted.projectGroups).toBe(2);
    const filed = await sql`
      select p.key, g.name as "group" from projects p
      left join project_groups g on g.id = p.group_id order by p.key`;
    expect(filed).toEqual([
      { key: "BSAC", group: "Dana Pensiun Bahari Sejahtera" },
      // Rows the seed did not create keep no group.
      { key: "DEMO", group: null },
      { key: "DEMOPORTAL", group: null },
      { key: "NPCP", group: "DPLK Nusantara Pensiun" },
      { key: "NPMB", group: null },
    ]);
    const ranks = await sql`select rank from project_groups order by rank`;
    expect(new Set(ranks.map((r) => r.rank)).size).toBe(2);
    expect(inserted.issues).toBe(34);
    // DEMOPORTAL's 4 sample issues, and the NPCP and BSAC issues the issue
    // fixture leaves without one.
    expect(inserted.descriptions).toBe(30);
    expect(inserted.savedViews).toBe(14);
    expect(inserted.milestones).toBe(6);
    expect(inserted.testRuns).toBe(first.testRuns);
    expect(inserted.notifications).toBe(first.notifications);
    expect(first.notifications).toBe(49);
    // DEMOPORTAL: 4 issues into its milestones, 2 children under a parent.
    expect(inserted.issueLinks).toBe(6);
    expect(inserted.variables).toBe(119);
    expect(inserted.variableTemplates).toBe(37);
    expect(lines).toEqual(
      expect.arrayContaining([
        "skipped DEMO (not demo data)",
        "skipped NPMB (not demo data)",
        'skipped collection "Catatan Teknis" (not demo data)',
      ])
    );
    expect(lines.filter((l) => l.startsWith("skipped"))).toHaveLength(3);
    expect(lines.filter((l) => l.startsWith("demo files skipped: "))).toEqual([
      "demo files skipped: no object storage (S3_ENDPOINT or S3_BUCKET unset)",
    ]);
    expect(accountLines()).toHaveLength(7);
    expect(
      accountLines().every(
        (l) => l.startsWith("created") && l.includes("password: ")
      )
    ).toBe(true);
    expect(lines.at(-1)).toMatch(/^demo data added: .*issues 34/);
  });

  it("inserts nothing on a second run", async () => {
    lines.length = 0;
    const inserted = await seedDemo(db, options({ printPasswords: true }));
    expect(await counts()).toEqual(first);
    expect(Object.values(inserted).every((n) => n === 0)).toBe(true);
    expect(accountLines()).toHaveLength(7);
    expect(
      accountLines().every(
        (l) => l.startsWith("exists") && !l.includes("password")
      )
    ).toBe(true);
    expect(lines.at(-1)).toBe("demo data added: nothing (already present)");
    // A later clock plans different times, but still nothing new.
    await seedDemo(db, options({ now: new Date("2026-12-24T08:00:00Z") }));
    expect(await counts()).toEqual(first);
  });

  it("gives every demo environment its variables, secrets encrypted, hosts fictional", async () => {
    const rows = await sql`
      select p.key, e.slug, v.name, v.kind, v.value, v.updated_by is not null as "byPerson"
      from environment_variables v
      join environments e on e.id = v.environment_id
      join projects p on p.id = e.project_id`;
    const byEnv = Map.groupBy(rows, (r) => `${r.key}/${r.slug}`);
    expect([...byEnv.keys()].sort()).toEqual(
      ["BSAC", "DEMOPORTAL", "NPCP"].flatMap((k) =>
        ["demo", "dev", "qa"].map((s) => `${k}/${s}`)
      )
    );
    for (const [at, vars] of byEnv) {
      expect(vars.length, at).toBeGreaterThanOrEqual(8);
      expect(vars.length, at).toBeLessThanOrEqual(14);
      expect(new Set(vars.map((v) => v.kind)), at).toEqual(
        new Set(["plain", "secret", "generated"])
      );
    }
    for (const r of rows) {
      const at = `${r.key}/${r.slug} ${r.name}`;
      expect(r.byPerson, at).toBe(true);
      if (r.kind === "plain") {
        expect(isEncrypted(r.value), at).toBe(false);
        for (const [host] of r.value.matchAll(
          /[a-z0-9-]+(\.[a-z0-9-]+)+(?=[/:]|$)/gi
        )) {
          expect(host, at).toMatch(/\.example\.invalid$/);
        }
      } else {
        // Stored through ctx.encryptSecret, as the Variables page stores it.
        expect(isEncrypted(r.value), at).toBe(true);
      }
    }
    const templates = await sql`
      select component_key, name, kind, required, default_value, generated_length
      from service_variable_templates`;
    expect(
      templates.every(
        (t) =>
          (t.default_value === null || t.kind === "plain") &&
          (t.generated_length === null || t.kind === "generated")
      )
    ).toBe(true);
  });

  it("keeps a variable and a template a person changed, and adds back a deleted variable", async () => {
    const envId = (key: string, slug: string) => sql`
      select e.id from environments e join projects p on p.id = e.project_id
      where p.key = ${key} and e.slug = ${slug}`;
    const [dev] = await envId("DEMOPORTAL", "dev");
    const [npcp] = await envId("NPCP", "qa");
    await sql`
      update environment_variables set value = 'trace'
      where environment_id = ${dev?.id} and name = 'LOG_LEVEL'`;
    await sql`
      update service_variable_templates set required = false, default_value = 'warn'
      where component_key = 'demo-portal-backend' and name = 'LOG_LEVEL'`;
    await sql`
      delete from environment_variables
      where environment_id = ${npcp?.id} and name = 'TZ'`;
    const again = await seedDemo(db, options());
    expect(again.variables).toBe(1);
    expect(again.variableTemplates ?? 0).toBe(0);
    const [level] = await sql`
      select value from environment_variables
      where environment_id = ${dev?.id} and name = 'LOG_LEVEL'`;
    expect(level?.value).toBe("trace");
    const [template] = await sql`
      select required, default_value from service_variable_templates
      where component_key = 'demo-portal-backend' and name = 'LOG_LEVEL'`;
    expect(template).toEqual({ required: false, default_value: "warn" });
    const [tz] = await sql`
      select value from environment_variables
      where environment_id = ${npcp?.id} and name = 'TZ'`;
    expect(tz?.value).toBe("Asia/Jakarta");
    expect(await counts()).toEqual(first);
  });

  it("leaves one required variable unset in one QA environment, as the Variables page reports it", async () => {
    // The app's own services, on this database.
    process.env.DATABASE_URL = `${base}/${dbName}`;
    const { accessScopeForUser } = await import("@/lib/access-scope");
    const { applyTemplateFor } = await import("@/server/services/variables");
    const [adminUser] = await sql`
      select id from users where email = 'demo-admin@example.invalid'`;
    const scope = await accessScopeForUser(adminUser?.id);
    const envs = await sql`
      select e.id, p.key || '/' || e.slug as at from environments e
      join projects p on p.id = e.project_id
      where p.key in ('DEMOPORTAL', 'NPCP', 'BSAC') order by at`;
    expect(envs).toHaveLength(9);
    const reported: Record<string, string[]> = {};
    for (const env of envs) {
      // Fill from template: every template variable is there already, so it
      // adds nothing and reports what it cannot fill.
      const { added, missing, conflicts } = await applyTemplateFor(
        scope,
        env.id
      );
      expect(added, env.at).toEqual([]);
      expect(conflicts, env.at).toEqual([]);
      if (missing.length > 0) reported[env.at] = missing;
    }
    expect(reported).toEqual({ "DEMOPORTAL/qa": ["MAIL_PASSWORD"] });
    expect(await counts()).toEqual(first);
  });

  it("stores the demo files once object storage is there, rows only for stored ones", async () => {
    const bucket = new Map<string, { size: number; mime: string }>();
    const storage = (failAt?: number): SeedStorage => {
      let calls = 0;
      return {
        async put(key, body, mime) {
          calls += 1;
          if (calls === failAt) throw new Error("connect ECONNREFUSED");
          bucket.set(key, { size: body.byteLength, mime });
        },
      };
    };
    const uploads = plannedUploads();
    const attachments = () => sql`
      select p.key, i.number, a.filename, a.storage_key, a.mime, a.size_bytes,
        u.email as uploader
      from issue_attachments a
      join issues i on i.id = a.issue_id
      join projects p on p.id = i.project_id
      left join users u on u.id = a.uploaded_by_id
      order by p.key, i.number, a.filename`;

    // The 10th upload fails: DEMO's 6 objects (DEMO is not demo data here, so
    // they get no row) and DEMOPORTAL's first 3 are stored; only those 3 get
    // attachments, and the document with an image waits.
    lines.length = 0;
    const partial = await seedDemo(db, options({ storage: storage(10) }));
    expect(lines.filter((l) => l.startsWith("demo files skipped: "))).toEqual([
      "demo files skipped: 19 of 28 not stored (Error: connect ECONNREFUSED)",
    ]);
    expect([...bucket.keys()]).toEqual(uploads.slice(0, 9).map((u) => u.key));
    const some = await attachments();
    expect(some.map((a) => `${a.key}-${a.number} ${a.filename}`)).toEqual([
      "DEMOPORTAL-1 data-iuran-contoh.csv",
      "DEMOPORTAL-1 import-peserta.log",
      "DEMOPORTAL-2 laporan-uji-regresi.pdf",
    ]);
    expect(partial.attachments).toBe(3);
    expect(partial.knowledgeDocuments ?? 0).toBe(0);

    // With a healthy bucket every object is stored (the 9 again, overwritten)
    // and the rest of the rows are added, none twice.
    const full = await seedDemo(db, options({ storage: storage() }));
    expect(bucket.size).toBe(uploads.length);
    const all = await attachments();
    // DEMOPORTAL 6, NPCP 5, BSAC 4 (DEMO and NPMB are not demo data here).
    expect(all).toHaveLength(15);
    expect(full.attachments).toBe(12);
    expect(
      new Set(all.map((a) => `${a.key}-${a.number} ${a.filename}`)).size
    ).toBe(15);
    // One object per attachment: deleting one never breaks another.
    expect(new Set(all.map((a) => a.storage_key)).size).toBe(15);
    const [shared] = await sql`
      select count(*)::int as n from (
        select storage_key from issue_attachments group by storage_key
        having count(*) > 1) s`;
    expect(shared?.n).toBe(0);
    for (const a of all) {
      const upload = uploads.find((u) => u.key === a.storage_key);
      expect(upload?.slot, a.storage_key).toBe(
        `${a.key}/${a.number}/${upload?.file.name}`
      );
      expect(a.filename).toBe(upload?.file.filename);
      expect(a.mime).toBe(upload?.file.mime);
      expect(a.size_bytes).toBe(upload?.file.bytes().byteLength);
      expect(a.size_bytes).toBe(bucket.get(a.storage_key)?.size);
      expect(a.uploader).toMatch(/^demo-[a-z]+@example\.invalid$/);
    }
    expect(all.some((a) => a.uploader === "demo-qa@example.invalid")).toBe(
      true
    );

    // Each upload's activity row, as recordIssueAttachmentUploaded writes it,
    // dated with its attachment.
    const activity = await sql`
      select a.id, l.actor_id = a.uploaded_by_id as "byUploader",
        l.created_at = a.created_at as "sameTime",
        a.created_at >= i.created_at and a.created_at < ${NOW} as "inLife",
        l.data->>'key' = p.key || '-' || i.number as "keyed",
        (l.data->>'sizeBytes')::int = a.size_bytes as "sized",
        l.data
      from issue_attachments a
      join activity_log l on l.action = 'issue.attachmentUploaded'
        and l.entity_type = 'issue' and l.entity_id = a.issue_id
        and l.data->>'attachmentId' = a.id::text
      join issues i on i.id = a.issue_id
      join projects p on p.id = i.project_id`;
    expect(activity).toHaveLength(15);
    for (const row of activity) {
      expect(row.byUploader).toBe(true);
      expect(row.sameTime).toBe(true);
      expect(row.inLife).toBe(true);
      expect(row.keyed).toBe(true);
      expect(row.sized).toBe(true);
      expect(Object.keys(row.data).sort()).toEqual([
        "attachmentId",
        "filename",
        "key",
        "mime",
        "sizeBytes",
      ]);
    }

    // The diagram as a knowledge asset of its own, embedded the way the
    // editor saves an uploaded image.
    const diagramKey = uploads.find((u) => u.use === "knowledge")?.key;
    const assets = await sql`
      select id, storage_key, mime, size_bytes from knowledge_attachments`;
    expect(assets).toEqual([
      {
        id: expect.any(String),
        storage_key: diagramKey,
        mime: "image/png",
        size_bytes: bucket.get(diagramKey ?? "")?.size,
      },
    ]);
    const [diagramDoc] = await sql`
      select content from knowledge_documents where slug = 'demo-diagram-alur-rilis'`;
    expect(diagramDoc?.content).toContain(
      `](/api/knowledge/asset/${assets[0]?.id})`
    );
    const linked = await sql`
      select slug from knowledge_documents
      where content like '%/api/issues/attachments/%'`;
    expect(linked).toEqual([]);
    expect(full.knowledgeDocuments).toBe(1);
    expect(full.knowledgeAssets).toBe(1);
    // It links an existing demo document, as a backlink.
    expect(full.knowledgeLinks).toBe(1);

    // And a run after that adds nothing more.
    const after = await counts();
    const again = await seedDemo(db, options({ storage: storage() }));
    expect(Object.values(again).every((n) => n === 0)).toBe(true);
    expect(await counts()).toEqual(after);
  });

  it("gives every demo issue a description, comments and their activity", async () => {
    const issues = await sql`
      select p.key, i.number, i.description, i.milestone_id, i.parent_id,
        (select count(*) from issue_comments c where c.issue_id = i.id)::int as comments
      from issues i join projects p on p.id = i.project_id
      where p.key in ('DEMOPORTAL', 'NPCP', 'BSAC')`;
    expect(issues).toHaveLength(38);
    for (const issue of issues) {
      expect(issue.description.trim(), `${issue.key}-${issue.number}`).not.toBe(
        ""
      );
      expect(issue.comments).toBeGreaterThanOrEqual(2);
      expect(issue.comments).toBeLessThanOrEqual(6);
    }
    // Mixed lengths: short notes, steps to reproduce, and long specs with a
    // heading, a table and a code block.
    const long = issues.filter(
      (i) => i.description.includes("## ") && i.description.includes("```")
    );
    expect(long.length).toBeGreaterThanOrEqual(8);
    expect(
      issues.filter((i) => i.description.length < 200).length
    ).toBeGreaterThanOrEqual(8);
    // Half of DEMOPORTAL's issues are planned into its two milestones, and
    // one parent has two children.
    const portal = issues.filter((i) => i.key === "DEMOPORTAL");
    expect(portal.filter((i) => i.milestone_id).length).toBe(4);
    expect(portal.filter((i) => i.parent_id).length).toBe(2);
    // Every comment has the issue.commented entry the UI writes.
    const [{ comments, commented }] = (await sql`
      select (select count(*) from issue_comments)::int as comments,
        (select count(*) from activity_log where action = 'issue.commented')::int as commented`) as unknown as [
      { comments: number; commented: number },
    ];
    expect(commented).toBe(comments);
    const mentions = await sql`
      select body from issue_comments where body like '%@%'`;
    expect(mentions.length).toBeGreaterThan(comments / 8);
    const coded = await sql`
      select body from issue_comments where position(${"```"} in body) > 0`;
    expect(coded.length).toBeGreaterThan(5);
  });

  it("notifies the sign-in accounts of mentions and comments, some read", async () => {
    const rows = await sql`
      select u.name, n.type, n.read_at is not null as read, n.data, n.href
      from notifications n join users u on u.id = n.user_id
      where n.type in ('issue_mention', 'issue_commented')`;
    expect(rows.some((r) => r.type === "issue_mention")).toBe(true);
    expect(rows.some((r) => r.type === "issue_commented")).toBe(true);
    expect(rows.some((r) => r.read)).toBe(true);
    expect(rows.some((r) => !r.read)).toBe(true);
    expect(rows.every((r) => r.name.startsWith("demo-"))).toBe(true);
    for (const r of rows) {
      expect(r.href).toBe(`/${r.data.key}/issues/${r.data.number}`);
      expect(typeof r.data.title).toBe("string");
    }
  });

  it("records QA test runs on issues pinned to an environment", async () => {
    const rows = await sql`
      select r.status, r.description, r.output, r.environment_id, i.environment_id as pinned,
        r.completed_at = r.run_at as done
      from runs r join issues i on i.id = r.issue_id where r.kind = 'test'`;
    expect(new Set(rows.map((r) => r.status))).toEqual(
      new Set(["success", "failed"])
    );
    for (const r of rows) {
      expect(r.environment_id).toBe(r.pinned);
      expect(r.output).toBe(r.description);
      expect(r.done).toBe(true);
    }
    const [{ n }] = (await sql`
      select count(*)::int as n from activity_log where action = 'test.recorded'`) as unknown as [
      { n: number },
    ];
    expect(n).toBe(rows.length);
  });

  it("saves two issue views per sign-in account, in the shape the UI saves", async () => {
    const rows = await sql`
      select u.name as owner, v.name, v.params from saved_views v
      join users u on u.id = v.user_id order by u.name, v.name`;
    expect(rows).toHaveLength(14);
    const mine = rows.find(
      (r) => r.owner === "demo-qa" && r.name === "Bug terbuka saya"
    );
    const [bug] = await sql`select id from labels where name = 'bug'`;
    expect(mine?.params).toEqual({ mine: "1", label: bug?.id });
    for (const r of rows) {
      expect(Object.values(r.params).every((v) => typeof v === "string")).toBe(
        true
      );
    }
  });

  it("dates every comment within its issue's life, never after now", async () => {
    const [{ n }] = (await sql`
      select count(*)::int as n from issue_comments`) as unknown as [
      { n: number },
    ];
    expect(n).toBeGreaterThan(100);
    const outside = await sql`
      select p.key, i.number from issue_comments c
      join issues i on i.id = c.issue_id join projects p on p.id = i.project_id
      where c.created_at < i.created_at or c.created_at > ${NOW}`;
    expect(outside).toEqual([]);
    // The 4 sample issues' threads spread out, not one moment: days on the
    // open ones, hours on the done ones (resolved with no time of their own).
    const spans = await sql`
      select i.number, i.status in ('resolved', 'closed') as done,
        extract(epoch from max(c.created_at) - min(c.created_at))::int as span
      from issue_comments c join issues i on i.id = c.issue_id
      join projects p on p.id = i.project_id
      where p.key = 'DEMOPORTAL' and i.number <= 4 group by i.number, i.status`;
    expect(spans).toHaveLength(4);
    for (const s of spans)
      expect(s.span, `DEMOPORTAL-${s.number}`).toBeGreaterThan(
        s.done ? 15 * 60 : 24 * 3600
      );
  });

  // An older seed's sample issues were resolved with no time of their own
  // (updatedAt = createdAt); every other done issue has one.
  it("puts no comment or test run of a done issue after its resolution", async () => {
    const [{ done }] = (await sql`
      select count(*)::int as done from issues
      where status in ('resolved', 'closed') and updated_at > created_at`) as unknown as [
      { done: number },
    ];
    expect(done).toBeGreaterThan(5);
    const resolvedAt = sql`(
      select max(a.created_at) from activity_log a
      where a.entity_id = i.id and a.action = 'issue.status_changed')`;
    const late = await sql`
      select p.key, i.number, 'comment' as what from issue_comments c
      join issues i on i.id = c.issue_id join projects p on p.id = i.project_id
      where i.status in ('resolved', 'closed') and i.updated_at > i.created_at
        and (c.created_at > i.updated_at or c.created_at > ${resolvedAt})
      union all
      select p.key, i.number, 'test run' from runs r
      join issues i on i.id = r.issue_id join projects p on p.id = i.project_id
      where r.kind = 'test' and i.status in ('resolved', 'closed')
        and i.updated_at > i.created_at and (r.completed_at > i.updated_at or r.completed_at > ${resolvedAt})`;
    expect(late).toEqual([]);
  });

  it("leaves an issue in a demo project alone once it no longer matches the fixture", async () => {
    const [issue] = await sql`
      update issues set title = 'Judul diubah manusia', description = ''
      where number = 10 and project_id = (select id from projects where key = 'NPCP')
      returning id`;
    await sql`delete from issue_comments where issue_id = ${issue?.id}`;
    await sql`delete from runs where issue_id = ${issue?.id}`;
    await seedDemo(db, options());
    const [after] = await sql`
      select i.description, i.milestone_id, i.parent_id,
        (select count(*) from issue_comments c where c.issue_id = i.id)::int as comments,
        (select count(*) from runs r where r.issue_id = i.id)::int as runs
      from issues i where i.id = ${issue?.id}`;
    expect(after).toEqual({
      description: "",
      milestone_id: null,
      parent_id: null,
      comments: 0,
      runs: 0,
    });
  });

  it("fills a description a person cleared on a demo issue", async () => {
    await sql`
      update issues set description = ''
      where number = 6 and project_id = (select id from projects where key = 'BSAC')`;
    const inserted = await seedDemo(db, options());
    expect(inserted.descriptions).toBe(1);
    const [row] = await sql`
      select description from issues
      where number = 6 and project_id = (select id from projects where key = 'BSAC')`;
    const fixture = PROJECT_ISSUES.BSAC?.find((i) => i.number === 6);
    expect(fixture).toBeDefined();
    if (fixture) expect(row?.description).toBe(descriptionFor("BSAC", fixture));
  });

  it("never overwrites a human edit", async () => {
    await sql`
      update issues set description = 'diubah manusia'
      where number = 2 and project_id = (select id from projects where key = 'NPCP')`;
    lines.length = 0;
    const inserted = await seedDemo(db, options());
    expect(Object.values(inserted).every((n) => n === 0)).toBe(true);
    const [row] = await sql`
      select description from issues
      where number = 2 and project_id = (select id from projects where key = 'NPCP')`;
    expect(row?.description).toBe("diubah manusia");
  });

  it("a deleted seed comment comes back, exactly once", async () => {
    const [victim] = await sql`
      select c.id, c.issue_id, c.author_id, c.body from issue_comments c
      join issues i on i.id = c.issue_id join projects p on p.id = i.project_id
      where p.key = 'BSAC' and i.number = 7 order by c.created_at desc limit 1`;
    expect(victim).toBeDefined();
    await sql`delete from issue_comments where id = ${victim?.id}`;
    const inserted = await seedDemo(db, options());
    expect(inserted.comments).toBe(1);
    const back = await sql`
      select id from issue_comments
      where issue_id = ${victim?.issue_id} and author_id = ${victim?.author_id}
        and body = ${victim?.body}`;
    expect(back).toHaveLength(1);
    const again = await seedDemo(db, options());
    expect(again.comments ?? 0).toBe(0);
  });

  it("leaves pre-existing rows untouched", async () => {
    const [demo] = await sql`
      select name, client, description, default_server_id from projects where key = 'DEMO'`;
    expect(demo).toEqual({
      name: "Customer Demo",
      client: null,
      description: null,
      default_server_id: null,
    });
    const [issue] = await sql`
      select i.id, i.title, i.description, i.assignee_id, i.created_by_id
      from issues i join projects p on p.id = i.project_id
      where p.key = 'DEMO' and i.number = 1`;
    expect(issue).toMatchObject({
      title: "A real issue",
      description: "kept",
      assignee_id: null,
      created_by_id: null,
    });
    const [attached] = await sql`
      select
        (select count(*) from issue_comments where issue_id = ${issue?.id})::int as comments,
        (select count(*) from issue_labels where issue_id = ${issue?.id})::int as labels`;
    expect(attached).toEqual({ comments: 0, labels: 0 });
    const [dev] = await sql`
      select e.id, e.url from environments e
      join projects p on p.id = e.project_id where p.key = 'DEMO' and e.slug = 'dev'`;
    expect(dev).toMatchObject({ url: null });
    const [{ n }] = (await sql`
      select count(*)::int as n from deploy_targets where environment_id = ${dev?.id}`) as unknown as [
      { n: number },
    ];
    expect(n).toBe(0);
    const joko =
      await sql`select email, role from users where name = 'Joko Santoso'`;
    expect(joko).toEqual([{ email: "joko@other.invalid", role: "engineer" }]);
  });

  it("adds nothing under projects and collections the seed does not own", async () => {
    for (const key of ["DEMO", "NPMB"]) {
      const [row] = await sql`
        select
          (select count(*) from environments e where e.project_id = p.id)::int as environments,
          (select count(*) from issues i where i.project_id = p.id)::int as issues,
          (select count(*) from project_services a where a.project_id = p.id)::int as sources,
          (select count(*) from project_component_branches b where b.project_id = p.id)::int as branches,
          (select count(*) from project_members m where m.project_id = p.id)::int as members,
          (select count(*) from milestones m where m.project_id = p.id)::int as milestones,
          (select count(*) from knowledge_documents d where d.project_id = p.id)::int as documents,
          p.name, p.client, p.default_server_id
        from projects p where p.key = ${key}`;
      expect(row).toEqual(
        key === "DEMO"
          ? {
              environments: 1,
              issues: 1,
              sources: 0,
              branches: 0,
              members: 0,
              milestones: 0,
              documents: 0,
              name: "Customer Demo",
              client: null,
              default_server_id: null,
            }
          : {
              environments: 0,
              issues: 0,
              sources: 0,
              branches: 0,
              members: 0,
              milestones: 0,
              documents: 0,
              name: "Membership (in-house)",
              client: "In-house",
              default_server_id: null,
            }
      );
    }
    // DEMOPORTAL as the first seed wrote it is demo data: it is filled in
    // (its own row stays as it was).
    const [portal] = await sql`
      select p.client,
        (select count(*) from environments e where e.project_id = p.id)::int as environments,
        (select count(*) from issues i where i.project_id = p.id)::int as issues
      from projects p where p.key = 'DEMOPORTAL'`;
    expect(portal).toEqual({ client: null, environments: 3, issues: 8 });
    const [collection] = await sql`
      select c.description,
        (select count(*) from knowledge_documents d where d.collection_id = c.id)::int as documents
      from knowledge_collections c where c.name = 'Catatan Teknis'`;
    expect(collection).toEqual({ description: "Our own notes", documents: 0 });
  });

  it("stores finished Assistant chats for demo-admin, with their context", async () => {
    const rows = await sql`
      select c.title, u.name as owner, m.role, m.status, m.project_name as "projectName",
             m.finished_at is not null as finished
      from assistant_conversations c
      join users u on u.id = c.user_id
      join assistant_messages m on m.conversation_id = c.id
      order by c.created_at, m.created_at`;
    expect(new Set(rows.map((r) => r.owner))).toEqual(new Set(["demo-admin"]));
    expect(rows.every((r) => r.status === "done" && r.finished)).toBe(true);
    const pinned = rows.find(
      (r) => r.role === "user" && r.title.includes("Demo Portal QA")
    );
    expect(pinned?.projectName).toBe("Demo Portal");
    const automatic = rows.find(
      (r) => r.role === "user" && r.title.startsWith("Summarize")
    );
    expect(automatic?.projectName).toBeNull();
  });

  it("numbers issues uniquely and contiguously per project", async () => {
    const dupes = await sql`
      select project_id, number from issues group by project_id, number having count(*) > 1`;
    expect(dupes).toHaveLength(0);
    const perProject = await sql`
      select p.key, count(*)::int as n, max(i.number)::int as max
      from issues i join projects p on p.id = i.project_id group by p.key`;
    for (const row of perProject) expect(row.max).toBe(row.n);
    const parents = await sql`
      select c.project_id from issues c join issues p on p.id = c.parent_id
      where p.project_id <> c.project_id`;
    expect(parents).toHaveLength(0);
    const children =
      await sql`select count(*)::int as n from issues where parent_id is not null`;
    expect(children[0]?.n).toBeGreaterThanOrEqual(4);
  });

  it("leaves no queued or running deploys, only finished history", async () => {
    const open = await sql`
      select status from deployments where status not in ('success', 'failed')`;
    expect(open).toHaveLength(0);
    const started =
      await sql`select id from runs where status = 'started' or completed_at is null`;
    expect(started).toHaveLength(0);
    const mismatched = await sql`
      select d.id from deployments d join runs r on r.id = d.run_id
      where r.status::text <> d.status::text or r.kind <> 'deploy'
        or d.finished_at > ${NOW} or d.build_id is null`;
    expect(mismatched).toHaveLength(0);
    const orphans = await sql`select id from deployments where run_id is null`;
    expect(orphans).toHaveLength(0);
    // Every target deploys one of its project's services.
    const foreign = await sql`
      select t.id from deploy_targets t
      join environments e on e.id = t.environment_id
      left join project_services s
        on s.project_id = e.project_id and s.component_key = t.component_key
      where s.component_key is null or t.auto_deploy`;
    expect(foreign).toHaveLength(0);
  });

  it("uses only fictional addresses, and staff cannot sign in", async () => {
    const emails =
      await sql`select email from users where email <> 'joko@other.invalid'`;
    expect(emails.every((u) => u.email.endsWith("@example.invalid"))).toBe(
      true
    );
    const staff = await sql`
      select u.email from users u join accounts a on a.user_id = u.id
      where u.email not like 'demo-%'`;
    expect(staff).toHaveLength(0);
    expect(DEMO_STAFF).toHaveLength(10);
    const hosts = await sql`select host from servers`;
    expect(hosts.every((h) => h.host.endsWith(".invalid"))).toBe(true);
    const repos = await sql`select repo_full_name from app_components`;
    expect(repos.every((r) => r.repo_full_name.startsWith("demo-org/"))).toBe(
      true
    );
    const projects = await sql`select key from projects order by key`;
    expect(projects.map((p) => p.key).sort()).toEqual(
      DEMO_PROJECTS.map((p) => p.key).sort()
    );
  });

  it("never prints passwords without --print-passwords", async () => {
    await sql`delete from users where email = 'demo-qa@example.invalid'`;
    lines.length = 0;
    await seedDemo(db, options());
    expect(accountLines().filter((l) => l.startsWith("created"))).toEqual([
      "created demo-qa@example.invalid (qa)",
    ]);
  });

  it("prints passwords only once the transaction commits", async () => {
    await sql`delete from users where email in ('demo-engineer@example.invalid', 'demo-qa@example.invalid')`;
    lines.length = 0;
    let hashed = 0;
    await expect(
      seedDemo(
        db,
        options({
          printPasswords: true,
          hashPassword: async (p) => {
            hashed += 1;
            if (hashed === 2) throw new Error("hash failed");
            return `hash:${p}`;
          },
        })
      )
    ).rejects.toThrow("hash failed");
    // The first account was created inside the rolled-back transaction: its
    // password was never printed, and the account does not exist.
    expect(lines).toEqual([]);
    const [{ n }] =
      (await sql`select count(*)::int as n from users where email in ('demo-engineer@example.invalid', 'demo-qa@example.invalid')`) as unknown as [
        { n: number },
      ];
    expect(n).toBe(0);
    await seedDemo(db, options());
  });

  it("keeps the roles and memberships exactly as specified", async () => {
    const roles =
      await sql`select email, role from users where email like 'demo-%' order by email`;
    expect(Object.fromEntries(roles.map((r) => [r.email, r.role]))).toEqual({
      "demo-admin@example.invalid": "admin",
      "demo-infra@example.invalid": "infra",
      "demo-observer@example.invalid": "observer",
      "demo-engineer@example.invalid": "engineer",
      "demo-qa@example.invalid": "qa",
      "demo-ba@example.invalid": "ba",
      "demo-staff@example.invalid": "staff",
    });
    const members = await sql`
      select u.email, p.key from project_members m
      join users u on u.id = m.user_id join projects p on p.id = m.project_id
      where u.email like 'demo-%'`;
    // DEMO here is a real project, so only DEMOPORTAL.
    expect(members).toHaveLength(3);
    for (const name of ["demo-engineer", "demo-qa", "demo-ba"]) {
      const mine = members.filter((m) => m.email === `${name}@example.invalid`);
      expect(mine.map((m) => m.key)).toEqual(["DEMOPORTAL"]);
    }
    expect(DEMO_ACCOUNTS).toHaveLength(7);
    const credential = await sql`select provider_id from accounts`;
    expect(credential.every((a) => a.provider_id === "credential")).toBe(true);
  });

  it("creates only unreachable placeholder servers, and mixed issue statuses", async () => {
    const rows = await sql`select host, placement from servers`;
    expect(rows).toHaveLength(3);
    expect(
      rows.every((r) => r.host.endsWith(".invalid") && r.placement === "open")
    ).toBe(true);
    const statuses = await sql`select distinct status from issues`;
    expect(statuses.length).toBeGreaterThan(1);
  });

  it("adds the content to an instance seeded before the content step", async () => {
    const otherName = `${dbName}_c`;
    await admin.unsafe(`create database ${otherName}`);
    const other = postgres(`${base}/${otherName}`, {
      max: 2,
      onnotice: () => {},
      connection: { TimeZone: "UTC" },
    });
    try {
      const otherDb = drizzle({ client: other });
      await migrate(otherDb, { migrationsFolder: "drizzle" });
      // The step list as it was before seedDemoContent.
      await otherDb.transaction(async (tx) => {
        const ctx: SeedContext = {
          tx,
          now: NOW,
          encryptSecret: (p) => `enc:v1:${p.length}`,
          newPassword: () => "pw",
          emailDomain: "example.invalid",
          servers: new Map(),
          projects: new Map(),
          environments: new Map(),
          people: new Map(),
          inserted: {},
          lines: [],
        };
        await seedServers(ctx);
        await seedProjects(ctx);
        await seedServices(ctx);
        await seedEnvironments(ctx);
        await seedAccounts(ctx, {
          printPasswords: false,
          hashPassword: async (p) => `hash:${p}`,
        });
        await seedStaff(ctx);
        await seedDeploys(ctx);
        await seedIssues(ctx);
        await seedKnowledge(ctx);
        await seedAssistant(ctx);
      });
      const inserted = await seedDemo(otherDb, options());
      expect(inserted.issues ?? 0).toBe(0);
      expect(inserted.comments).toBeGreaterThan(100);
      const issues = await other`
        select p.key, i.number, i.description,
          (select count(*) from issue_comments c where c.issue_id = i.id)::int as comments
        from issues i join projects p on p.id = i.project_id`;
      expect(issues).toHaveLength(61);
      for (const issue of issues) {
        const at = `${issue.key}-${issue.number}`;
        expect(issue.description.trim(), at).not.toBe("");
        expect(issue.comments, at).toBeGreaterThanOrEqual(2);
      }
      // And a full run after that adds nothing more.
      const again = await seedDemo(otherDb, options());
      expect(Object.values(again).every((n) => n === 0)).toBe(true);
    } finally {
      await other.end();
      await admin.unsafe(`drop database if exists ${otherName} with (force)`);
    }
  });

  it("completes when both demo projects are real, hand-made ones", async () => {
    // A database of its own: DEMO is someone's project, and DEMOPORTAL a
    // hand-made "Demo Portal" with no client, no demo app and no sample
    // issues, which must not pass for the first seed's.
    const otherName = `${dbName}_b`;
    await admin.unsafe(`create database ${otherName}`);
    const other = postgres(`${base}/${otherName}`, {
      max: 2,
      onnotice: () => {},
      connection: { TimeZone: "UTC" },
    });
    try {
      const otherDb = drizzle({ client: other });
      await migrate(otherDb, { migrationsFolder: "drizzle" });
      await other`insert into projects (key, name) values ('DEMO', 'Customer Demo')`;
      await other`insert into projects (key, name) values ('DEMOPORTAL', 'Demo Portal')`;
      await other`
        insert into issues (project_id, number, title)
        select id, 1, 'Our first issue' from projects where key = 'DEMOPORTAL'`;
      lines.length = 0;
      await seedDemo(otherDb, options());
      expect(lines).toEqual(
        expect.arrayContaining([
          "skipped DEMO (not demo data)",
          "skipped DEMOPORTAL (not demo data)",
        ])
      );
      const accounts = await other`
        select u.email, count(m.project_id)::int as memberships
        from users u left join project_members m on m.user_id = u.id
        where u.email like 'demo-%' group by u.email`;
      expect(accounts).toHaveLength(7);
      expect(accounts.every((a) => a.memberships === 0)).toBe(true);
      const [row] = await other`
        select
          (select count(*) from environments e join projects p on p.id = e.project_id
            where p.key in ('DEMO', 'DEMOPORTAL'))::int as environments,
          (select count(*) from issues i join projects p on p.id = i.project_id
            where p.key in ('DEMO', 'DEMOPORTAL'))::int as issues,
          (select count(*) from projects)::int as projects`;
      expect(row).toEqual({ environments: 0, issues: 1, projects: 5 });
    } finally {
      await other.end();
      await admin.unsafe(`drop database if exists ${otherName} with (force)`);
    }
  });

  it("skips a demo account whose name someone else holds", async () => {
    await sql`delete from users where email = 'demo-observer@example.invalid'`;
    await sql`
      insert into users (id, name, email, role)
      values (uuidv7(), 'Demo-Observer', 'observer@other.invalid', 'observer')`;
    lines.length = 0;
    await seedDemo(db, options());
    expect(lines).toContain("skipped demo-observer (name taken)");
    const rows =
      await sql`select email from users where lower(name) = 'demo-observer'`;
    expect(rows).toEqual([{ email: "observer@other.invalid" }]);
    await sql`delete from users where email = 'observer@other.invalid'`;
    await seedDemo(db, options());
  });

  it("refuses on a stable channel in production, unless forced", async () => {
    await expect(
      seedDemo(db, options({ nodeEnv: "production" }))
    ).rejects.toBeInstanceOf(SeedRefusedError);
    await seedDemo(db, options({ nodeEnv: "production", force: true }));

    await sql`update instance_settings set update_channel = 'beta' where id = 1`;
    await seedDemo(db, options({ nodeEnv: "production" }));
    await sql`update instance_settings set update_channel = 'stable' where id = 1`;
  });
});
