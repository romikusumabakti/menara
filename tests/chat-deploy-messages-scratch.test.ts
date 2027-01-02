import type postgres from "postgres";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import type { ChatBusMessage } from "@/lib/chat/bus";
import type { ChatMessage, ChatThreadList } from "@/lib/chat/types";
import {
  type ChatScratch,
  chatScratchEnabled,
  createChatScratch,
} from "@/tests/support/chat-scratch";

// The result of a deploy in its project's channel, on a real Postgres
// (tests/support/chat-scratch.ts). Deploys run through the real job and
// repository; only the server behind SSH is a double.
//
//   CHAT_SCRATCH_DB=1 env -u SECRETS_KEY bun --bun vitest run tests/chat-deploy-messages-scratch.test.ts

const doubles = vi.hoisted(() => ({
  ssh: vi.fn(),
  prune: vi.fn(),
  events: [] as Pick<ChatBusMessage, "userIds" | "event">[],
  bells: [] as string[][],
}));
vi.mock("@/lib/ssh", async (original) => ({
  ...(await original<typeof import("@/lib/ssh")>()),
  executeRemoteCommand: doubles.ssh,
  uploadRemoteContent: async () => {},
}));
vi.mock("@/lib/environments", async (original) => ({
  ...(await original<typeof import("@/lib/environments")>()),
  loadServerCredentials: async () => ({
    host: "192.0.2.5",
    username: "ops",
    password: "not-used",
  }),
}));
vi.mock("@/lib/disk/preflight", () => ({ ensureFreeSpace: async () => {} }));
vi.mock("@/lib/disk/estimates", async (original) => ({
  ...(await original<typeof import("@/lib/disk/estimates")>()),
  dockerRootDir: async () => "/var/lib/docker",
}));
vi.mock("@/lib/disk/prune", () => ({ pruneUnusedImages: doubles.prune }));
vi.mock("@/lib/queue", async (original) => ({
  ...(await original<typeof import("@/lib/queue")>()),
  enqueue: async () => {},
  enqueueAll: async () => {},
}));
vi.mock("@/lib/chat/bus", async (original) => ({
  ...(await original<typeof import("@/lib/chat/bus")>()),
  publishChatEvent: async (userIds: string[], event: ChatBusMessage["event"]) =>
    void doubles.events.push({ userIds, event }),
  publishBellChange: async (userIds: string[]) =>
    void doubles.bells.push(userIds),
}));

type Kind = "dev" | "release" | "prod" | "demo" | null;

describe.skipIf(!chatScratchEnabled)("deploy results in the channel", () => {
  let chat: ChatScratch;
  let sql: ReturnType<typeof postgres>;
  let posts: typeof import("@/lib/chat/deploy-messages");
  let jobs: typeof import("@/lib/jobs/deploy");
  let repo: typeof import("@/lib/deploy/repository");
  let admin: string;
  let dana: string;
  let eka: string;
  /** Has an account, but not the project. */
  let omar: string;
  let server: string;
  let channel: { id: string; project: string };
  let key: string;
  let keys = 0;

  const first = <T>(rows: readonly T[]): T => {
    const [row] = rows;
    if (!row) throw new Error("expected a row");
    return row;
  };

  beforeAll(async () => {
    chat = await createChatScratch();
    sql = chat.sql;
    posts = await import("@/lib/chat/deploy-messages");
    jobs = await import("@/lib/jobs/deploy");
    repo = await import("@/lib/deploy/repository");
    admin = await chat.addUser("admin", "Ada");
    dana = await chat.addUser("engineer", "Dana");
    eka = await chat.addUser("observer", "Eka");
    omar = await chat.addUser("engineer", "Omar");
    server = first(
      await sql`insert into servers (name, host, username)
        values ('Example', '192.0.2.5', 'ops') returning id`
    ).id;
    const connection = first(
      await sql`insert into ci_connections (name, provider, forge, base_url)
        values ('CI', 'woodpecker', 'bitbucket', 'https://ci.example.com')
        returning id`
    ).id;
    for (const component of ["acme-backend", "acme-frontend"]) {
      await sql`insert into app_components
        (component_key, ci_connection_id, repo_full_name, bundle_image,
          notify_secret)
        values (${component}, ${connection}, ${`acme/${component}`},
          ${`${component}-deploy`}, 'not-a-secret')`;
    }
  }, 120_000);
  afterAll(() => chat?.drop());
  beforeEach(async () => {
    vi.stubEnv("DEPLOY_REGISTRY", "registry.example.com");
    doubles.ssh.mockReset().mockResolvedValue("HEALTHY\n");
    doubles.prune.mockReset().mockResolvedValue(undefined);
    keys += 1;
    key = `DEP${keys}`;
    channel = await chat.addChannel(key, [dana, eka]);
    doubles.events.length = 0;
    doubles.bells.length = 0;
  });
  /** Ends what a test holds, also when it failed. */
  let letGo: () => Promise<void> = async () => {};
  afterEach(async () => {
    await letGo();
    letGo = async () => {};
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  const addEnvironment = async (kind: Kind = "prod", slug = "live") =>
    first(
      await sql`insert into environments (project_id, name, slug, kind)
        values (${channel.project}, ${`Env ${slug}`}, ${slug}, ${kind})
        returning id`
    ).id as string;
  const addTarget = async (environment: string, component = "acme-backend") =>
    first(
      await sql`insert into deploy_targets
        (environment_id, component_key, server_id, source_branch, deploy_dir,
          services)
        values (${environment}, ${component}, ${server}, 'main',
          ${`/srv/${component}`}, ${["web"]})
        returning id`
    ).id as string;

  type Deploy = { id: string; runId: string };
  type DeployInput = {
    status?: string;
    trigger?: string;
    userId?: string | null;
    triggeredBy?: string | null;
    minutesAgo?: number;
    started?: boolean;
    tag?: string;
    kind?: string;
  };
  const addDeploy = async (
    target: string,
    {
      status = "success",
      trigger = "manual",
      userId = null,
      triggeredBy = null,
      minutesAgo = 0,
      started = true,
      tag = "v1.2.3",
    }: DeployInput = {}
  ): Promise<Deploy> => {
    const ago = `${minutesAgo} minutes`;
    const isOver = !["queued", "running"].includes(status);
    const run = first(
      await sql`insert into runs
        (environment_id, user_id, triggered_by, description, status, kind,
          run_at)
        select environment_id, ${userId}, ${triggeredBy}, 'Deploy', 'started',
          'deploy', now() - ${ago}::interval
        from deploy_targets where id = ${target}
        returning id, environment_id`
    );
    const row = first(
      await sql`insert into deployments
        (target_id, environment_id, run_id, tag, trigger, status, started_at,
          finished_at)
        values (${target}, ${run.environment_id}, ${run.id}, ${tag},
          ${trigger}, ${status},
          ${started && status !== "queued" ? sql`now() - ${ago}::interval` : null},
          ${isOver ? sql`now() - ${ago}::interval` : null})
        returning id`
    );
    return { id: row.id, runId: run.id };
  };
  const stored = async (conversation = channel.id) =>
    sql`select * from chat_messages where conversation_id = ${conversation}
      order by id`;
  const markOf = async (id: string) =>
    first(await sql`select chat_posted_at from deployments where id = ${id}`)
      .chat_posted_at;
  /** The channel's messages once there are this many. */
  const waitForMessages = (count: number) =>
    vi.waitFor(
      async () => {
        const rows = await stored();
        expect(rows).toHaveLength(count);
        return rows;
      },
      { timeout: 5_000 }
    );
  const read = async (user: string): Promise<ChatMessage[]> => {
    const answer = await chat.get(
      user,
      `get-messages?conversationId=${channel.id}`
    );
    expect(answer.status).toBe(200);
    return answer.body.messages;
  };
  const say = async (user: string, body: string, rootId?: string) => {
    const answer = await chat.post(user, "send-message", {
      conversationId: channel.id,
      body,
      nonce: crypto.randomUUID(),
      rootId,
    });
    expect(answer.status, JSON.stringify(answer.body)).toBe(200);
    return answer.body as ChatMessage;
  };
  const threadsOf = async (user: string) =>
    ((await chat.get(user, "list-threads")).body as ChatThreadList).threads
      .filter((thread) => thread.conversationId === channel.id)
      .map((thread) => thread.root.id);

  describe("what is posted", () => {
    it.each(["dev", "release", "prod", "demo", null] as const)(
      "a failure in an environment of kind %s",
      async (kind) => {
        const target = await addTarget(await addEnvironment(kind));
        const { id, runId } = await addDeploy(target, {
          status: "failed",
          userId: dana,
        });
        await posts.postDeployResult(id);
        const [row, ...more] = await stored();
        expect(more).toEqual([]);
        expect(row).toMatchObject({
          author_id: null,
          root_id: null,
          deployment_id: id,
          body: "Env live · acme-backend · v1.2.3",
          system: {
            type: "deploy",
            result: "failed",
            rollback: false,
            environment: "Env live",
            component: "acme-backend",
            version: "v1.2.3",
            startedBy: { userId: dana, name: null },
            runId,
          },
        });
        // No address: the environment may get another.
        expect(Object.keys(row?.system).sort()).toEqual([
          "component",
          "environment",
          "result",
          "rollback",
          "runId",
          "startedBy",
          "type",
          "version",
        ]);
        expect(await markOf(id)).not.toBeNull();
      }
    );

    it.each([
      ["release", 1],
      ["prod", 1],
      ["demo", 1],
      [null, 1],
      ["dev", 0],
    ] as const)("a success in kind %s: %i", async (kind, count) => {
      const target = await addTarget(await addEnvironment(kind));
      const { id } = await addDeploy(target);
      await posts.postDeployResult(id);
      expect(await stored()).toHaveLength(count);
      // Done with either way, so no later look takes it up.
      expect(await markOf(id)).not.toBeNull();
      await sql`update environments set kind = 'prod'
        where project_id = ${channel.project}`;
      await posts.postMissedDeployResults(new Date());
      expect(await stored()).toHaveLength(count);
    });

    it.each([
      ["canceled before it started", { status: "failed", started: false }],
      ["superseded", { status: "superseded", started: false }],
      ["held", { status: "held", started: false }],
      ["queued", { status: "queued" }],
      ["still running", { status: "running" }],
    ])("not one that was %s", async (_, input) => {
      const target = await addTarget(await addEnvironment());
      const { id } = await addDeploy(target, input);
      await posts.postDeployResult(id);
      await posts.postMissedDeployResults(new Date());
      expect(await stored()).toEqual([]);
      expect(await markOf(id)).toBeNull();
    });

    it("no other kind of run", async () => {
      const environment = await addEnvironment();
      const { completeRun, createRun, failRun } = await import(
        "@/lib/run-progress"
      );
      for (const kind of ["teardown", "backup", "restore", "test"] as const) {
        const input = {
          environmentId: environment,
          userId: dana,
          description: kind,
          kind,
        };
        await failRun(await createRun(input), "failed");
        await completeRun(await createRun(input));
      }
      await posts.postMissedDeployResults(new Date());
      expect(await stored()).toEqual([]);
    });

    it("a rollback as one, and each component by itself", async () => {
      const environment = await addEnvironment();
      for (const component of ["acme-backend", "acme-frontend"]) {
        const target = await addTarget(environment, component);
        await posts.postDeployResult(
          (await addDeploy(target, { trigger: "rollback" })).id
        );
      }
      expect(
        (await stored()).map(({ system }) => [
          system.component,
          system.rollback,
        ])
      ).toEqual([
        ["acme-backend", true],
        ["acme-frontend", true],
      ]);
    });

    it("once, however many post it at the same moment", async () => {
      const { id } = await addDeploy(await addTarget(await addEnvironment()));
      // As several processes would: one of them posts one at a time.
      const { insertDeployMessage } = await import("@/lib/chat/store");
      const rows = await Promise.all(
        Array.from({ length: 6 }, () =>
          insertDeployMessage({
            deploymentId: id,
            projectId: channel.project,
            body: "x",
            system: {} as never,
            followerId: dana,
          })
        )
      );
      expect(rows.filter(Boolean)).toHaveLength(1);
      expect(await stored()).toHaveLength(1);
      await Promise.all([
        posts.postDeployResult(id),
        posts.postDeployResult(id),
      ]);
      await posts.postDeployResult(id);
      expect(await stored()).toHaveLength(1);
    });

    it("into a channel made for a project that has none", async () => {
      await sql`delete from chat_conversations where id = ${channel.id}`;
      const { id } = await addDeploy(await addTarget(await addEnvironment()));
      await posts.postDeployResult(id);
      const rows = await sql`select m.id from chat_messages m
        join chat_conversations c on c.id = m.conversation_id
        where c.project_id = ${channel.project}`;
      expect(rows).toHaveLength(1);
    });
  });

  describe("who started it", () => {
    const post = async (input: DeployInput) => {
      const target = await addTarget(await addEnvironment());
      await posts.postDeployResult((await addDeploy(target, input)).id);
      const row = first(await stored());
      const follows = await sql`select user_id, last_read_id
        from chat_thread_follows where root_id = ${row.id}`;
      return { row, follows: [...follows] };
    };

    it("the person follows the thread, which Threads lists after the first reply", async () => {
      const { row, follows } = await post({ userId: dana });
      expect(follows).toEqual([{ user_id: dana, last_read_id: row.id }]);
      expect(await threadsOf(dana)).toEqual([]);
      await say(eka, "What broke?", row.id);
      expect(await threadsOf(dana)).toEqual([row.id]);
      expect(await threadsOf(admin)).toEqual([]);
      // Their bell has the reply, and nobody's had the message itself.
      await vi.waitFor(async () => {
        const rows = await sql`select user_id, root_id from chat_notices
          where conversation_id = ${channel.id}`;
        expect([...rows]).toEqual([{ user_id: dana, root_id: row.id }]);
      });
    });

    it("the account with the email of the commit, whatever its case", async () => {
      const { row, follows } = await post({
        trigger: "auto",
        triggeredBy: "DANA@example.com",
      });
      expect(row.system.startedBy).toEqual({ userId: dana, name: null });
      expect((await read(eka))[0]?.system?.startedBy).toEqual({
        userId: dana,
        name: "Dana",
      });
      expect(follows.map((f) => f.user_id)).toEqual([dana]);
    });

    it("one without access is named and does not follow", async () => {
      const { row, follows } = await post({
        trigger: "auto",
        triggeredBy: "omar@example.com",
      });
      expect(row.system.startedBy).toEqual({ userId: omar, name: null });
      expect((await read(eka))[0]?.system?.startedBy?.name).toBe("Omar");
      expect(follows).toEqual([]);
    });

    it("a login of the forge as it is, or nobody", async () => {
      const login = await post({ trigger: "auto", triggeredBy: "octo" });
      expect(login.row.system.startedBy).toEqual({
        userId: null,
        name: "octo",
      });
      expect(login.follows).toEqual([]);
      await sql`delete from chat_messages where conversation_id = ${channel.id}`;
      await sql`delete from environments where project_id = ${channel.project}`;
      const nobody = await post({ trigger: "auto" });
      expect(nobody.row.system.startedBy).toBeNull();
    });

    it("by their present name, which goes with the account", async () => {
      const gone = await chat.addUser("admin", "Before");
      const { row } = await post({ userId: gone });
      await sql`update users set name = 'After' where id = ${gone}`;
      expect((await read(eka))[0]?.system?.startedBy).toEqual({
        userId: gone,
        name: "After",
      });
      await sql`delete from users where id = ${gone}`;
      expect((await read(eka))[0]?.system?.startedBy).toEqual({
        userId: gone,
        name: null,
      });
      expect(JSON.stringify(row)).not.toContain("Before");
    });

    it.each([
      ["manual", { userId: null, name: null }],
      ["rollback", { userId: null, name: null }],
      ["auto", null],
    ])("nobody left to name when it was %s", async (trigger, startedBy) => {
      const gone = await chat.addUser("admin", "Before");
      const target = await addTarget(await addEnvironment());
      const { id } = await addDeploy(target, { trigger, userId: gone });
      await sql`delete from users where id = ${gone}`;
      await posts.postDeployResult(id);
      expect((await read(eka))[0]?.system?.startedBy).toEqual(startedBy);
    });
  });

  describe("for its readers", () => {
    it("is unread for everybody, the starter included, rings no bell and is sent live", async () => {
      const target = await addTarget(await addEnvironment());
      const { id } = await addDeploy(target, { userId: dana });
      await posts.postDeployResult(id);
      const message = first(await stored());
      for (const user of [dana, eka, admin]) {
        const { body } = await chat.get(user, "list-conversations");
        expect(
          body.find((c: { id: string }) => c.id === channel.id)
        ).toMatchObject({ unread: true, count: 0 });
      }
      await vi.waitFor(() => expect(doubles.events).toHaveLength(1));
      const [sent] = doubles.events;
      expect(sent?.event).toEqual({
        conversationId: channel.id,
        rootId: null,
        messageId: message.id,
        change: "created",
        affectsUnread: true,
      });
      expect(sent?.userIds).toEqual(expect.arrayContaining([dana, eka, admin]));
      expect(sent?.userIds).not.toContain(omar);
      expect(doubles.bells).toEqual([]);
      const bells = await sql`select 1 from chat_notices
        where conversation_id = ${channel.id}`;
      expect(bells).toHaveLength(0);
    });

    it("stays readable when its environment is deleted", async () => {
      const environment = await addEnvironment();
      const { id } = await addDeploy(await addTarget(environment));
      await posts.postDeployResult(id);
      const before = await read(eka);
      await sql`delete from environments where id = ${environment}`;
      const [now] = await read(eka);
      expect(now).toEqual({
        ...before[0],
        system: { ...before[0]?.system, href: null },
      });
      expect(before[0]).toMatchObject({
        author: null,
        nonce: null,
        system: { environment: "Env live" },
      });
    });

    it("links to where its run is now", async () => {
      const environment = await addEnvironment();
      const target = await addTarget(environment);
      const { id, runId } = await addDeploy(target);
      await posts.postDeployResult(id);
      const root = first(await stored());
      await say(eka, "Oh no", root.id);
      const hrefs = async () => {
        const thread = await chat.get(eka, `get-thread?rootId=${root.id}`);
        const { threads } = (await chat.get(eka, "list-threads"))
          .body as ChatThreadList;
        const [message] = await read(eka);
        return [
          message,
          thread.body.root as ChatMessage,
          threads.find((found) => found.root.id === root.id)?.root,
        ].map((found) => found?.system?.href);
      };
      const at = (path: string) =>
        Array.from({ length: 3 }, () => `/${path}/history/${runId}`);
      expect(await hrefs()).toEqual(at(`${key}/live`));
      await sql`update environments set slug = 'renamed'
        where id = ${environment}`;
      await sql`update projects set key = ${`${key}B`}
        where id = ${channel.project}`;
      expect(await hrefs()).toEqual(at(`${key}B/renamed`));
      // The run outlives its deploy target.
      await sql`delete from deploy_targets where id = ${target}`;
      expect(await hrefs()).toEqual(at(`${key}B/renamed`));
      await sql`delete from runs where id = ${runId}`;
      expect(await hrefs()).toEqual([null, null, null]);
    });

    it("has no link to a run the reader may not see", async () => {
      const other = await chat.addChannel(`${key}X`, [dana]);
      const mine = channel;
      channel = other;
      const { id, runId } = await addDeploy(
        await addTarget(await addEnvironment())
      );
      await posts.postDeployResult(id);
      // As if it were in a channel that more people read.
      await sql`update chat_messages set conversation_id = ${mine.id}
        where deployment_id = ${id}`;
      channel = mine;
      await sql`insert into project_members (project_id, user_id)
        values (${mine.project}, ${omar})`;
      expect((await read(dana))[0]?.system?.href).toBe(
        `/${key}X/live/history/${runId}`
      );
      expect((await read(omar))[0]?.system).toMatchObject({
        version: "v1.2.3",
        href: null,
      });
    });

    it("has no link when that cannot be looked up, and is there", async () => {
      const { id } = await addDeploy(await addTarget(await addEnvironment()));
      await posts.postDeployResult(id);
      const logged = vi.spyOn(console, "error").mockImplementation(() => {});
      await sql`alter table deployments rename to deployments_away`;
      try {
        expect((await read(eka))[0]?.system).toMatchObject({
          version: "v1.2.3",
          href: null,
        });
      } finally {
        await sql`alter table deployments_away rename to deployments`;
      }
      expect(logged).toHaveBeenCalled();
    });

    it.each([
      ["a type of a later version", { type: "backup", result: "failed" }],
      ["a broken value", { type: "deploy", result: "maybe" }],
      ["no object", "deploy"],
    ])("shows the body with %s", async (_, system) => {
      const { id } = await addDeploy(await addTarget(await addEnvironment()));
      await posts.postDeployResult(id);
      await sql`update chat_messages set system = ${sql.json(system)}
        where deployment_id = ${id}`;
      expect((await read(eka))[0]).toMatchObject({
        system: null,
        isSystem: true,
        body: "Env live · acme-backend · v1.2.3",
      });
    });

    it("nobody edits it; an administrator deletes it, and it stays away", async () => {
      const { id } = await addDeploy(await addTarget(await addEnvironment()), {
        userId: dana,
      });
      await posts.postDeployResult(id);
      const message = first(await stored());
      for (const user of [dana, admin]) {
        const edit = await chat.post(user, "edit-message", {
          id: message.id,
          body: "Fine",
        });
        expect(edit.status).toBe(403);
      }
      const refused = await chat.post(dana, "delete-message", {
        id: message.id,
      });
      expect(refused.status).toBe(403);
      const deleted = await chat.post(admin, "delete-message", {
        id: message.id,
      });
      expect(deleted.body).toEqual({ removed: true });
      const [activity] = await sql`select data from activity_log
        where action = 'chat.messageDeleted' and entity_id = ${channel.id}`;
      expect(activity?.data).toMatchObject({ author: "Menara", key });

      await posts.postDeployResult(id);
      await posts.postMissedDeployResults(new Date());
      expect(await stored()).toEqual([]);
      // Nor by one that looked before it was posted and stores it only now.
      const { insertDeployMessage } = await import("@/lib/chat/store");
      const late = await insertDeployMessage({
        deploymentId: id,
        projectId: channel.project,
        body: message.body,
        system: message.system,
        followerId: null,
      });
      expect(late).toBeNull();
      expect(await stored()).toEqual([]);
    });

    it("is by the app in Activity, also when its words are lost", async () => {
      const { id } = await addDeploy(await addTarget(await addEnvironment()));
      await posts.postDeployResult(id);
      const message = first(await stored());
      await sql`update chat_messages set system = null where id = ${message.id}`;
      await chat.post(admin, "delete-message", { id: message.id });
      const [activity] = await sql`select data from activity_log
        where action = 'chat.messageDeleted' and entity_id = ${channel.id}`;
      expect(activity?.data).toMatchObject({ author: "Menara", key });
    });

    it("one with replies loses its words when it is deleted, and stays away", async () => {
      const { id } = await addDeploy(await addTarget(await addEnvironment()));
      await posts.postDeployResult(id);
      const root = first(await stored());
      await say(eka, "Oh no", root.id);
      const deleted = await chat.post(admin, "delete-message", { id: root.id });
      expect(deleted.body).toEqual({ removed: false });
      expect(first(await stored())).toMatchObject({
        body: "",
        system: null,
        deployment_id: id,
      });
      expect((await read(eka))[0]).toMatchObject({
        deleted: true,
        body: null,
        system: null,
        isSystem: true,
      });
      expect(await read(eka).then(([, reply]) => reply)).toBeUndefined();
      const thread = await chat.get(eka, `get-thread?rootId=${root.id}`);
      expect(thread.body.root.isSystem).toBe(true);
      expect(thread.body.messages[0].isSystem).toBe(false);
      // Without the mark the message's own id still holds.
      await sql`update deployments set chat_posted_at = null where id = ${id}`;
      await posts.postMissedDeployResults(new Date());
      expect(await stored()).toHaveLength(2);
      expect(await markOf(id)).not.toBeNull();
    });
  });

  describe("the catch-up", () => {
    it("posts what was missed in the last hour, oldest first", async () => {
      const target = await addTarget(await addEnvironment());
      await addDeploy(target, { minutesAgo: 120, tag: "v1" });
      await addDeploy(target, { minutesAgo: 5, tag: "v3" });
      await addDeploy(target, { minutesAgo: 10, tag: "v2" });
      await posts.postMissedDeployResults(new Date());
      await posts.postMissedDeployResults(new Date());
      expect((await stored()).map((row) => row.system.version)).toEqual([
        "v2",
        "v3",
      ]);
    });

    it("does not read the history for it", async () => {
      const target = await addTarget(await addEnvironment("dev"));
      await sql`insert into deployments
        (target_id, environment_id, tag, trigger, status, started_at,
          finished_at)
        select ${target}, (select environment_id from deploy_targets
            where id = ${target}), 'old', 'auto', 'success',
          now() - n * interval '1 hour', now() - n * interval '1 hour'
        from generate_series(2, 50000) n`;
      await sql`analyze deployments`;
      const plan = await sql`explain (analyze, format json) select id
        from deployments where chat_posted_at is null
          and finished_at > now() - interval '1 hour'
          and status in ('success', 'failed') and started_at is not null
        order by finished_at`;
      const text = JSON.stringify(plan[0]);
      expect(text).toContain("deployments_chat_unposted_idx");
      expect(text).not.toContain("Seq Scan");
    });
  });

  describe("beside the deploy", () => {
    /** Keeps others from writing to the channel until `release`. */
    const holdChannel = async () => {
      const release = Promise.withResolvers<void>();
      const held = Promise.withResolvers<void>();
      const holder = sql.begin(async (tx) => {
        await tx`select 1 from chat_conversations where id = ${channel.id}
          for update`;
        held.resolve();
        await release.promise;
      });
      await held.promise;
      letGo = async () => {
        release.resolve();
        await holder;
      };
      return letGo;
    };
    const statusOf = async (id: string) =>
      first(await sql`select status from deployments where id = ${id}`).status;

    it("posts a success before the images are pruned", async () => {
      const pruned = Promise.withResolvers<void>();
      doubles.prune.mockReturnValue(pruned.promise);
      const { id, runId } = await addDeploy(
        await addTarget(await addEnvironment()),
        { status: "queued" }
      );
      const job = jobs.handleDeploy({ deploymentId: id, runId });
      const [row] = await waitForMessages(1);
      expect(row?.system.result).toBe("success");
      expect(doubles.prune).toHaveBeenCalledTimes(1);
      pruned.resolve();
      expect(await job).toEqual({ status: "success" });
    });

    it("posts a failure of the job itself and one of a dead worker", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      doubles.ssh.mockRejectedValue(new Error("connection lost"));
      const target = await addTarget(await addEnvironment("dev"));
      const { id, runId } = await addDeploy(target, { status: "queued" });
      expect(await jobs.handleDeploy({ deploymentId: id, runId })).toEqual({
        status: "failed",
      });
      await waitForMessages(1);

      // Two environments, as one has at most one running deploy.
      const others = await addTarget(await addEnvironment("dev", "other"));
      const stale = [
        await addDeploy(target, { status: "running", minutesAgo: 30 }),
        await addDeploy(others, { status: "running", minutesAgo: 30 }),
      ];
      await jobs.failStaleDeployments();
      await jobs.failStaleDeployments();
      const rows = await waitForMessages(3);
      expect(
        rows
          .slice(1)
          .map((row) => row.deployment_id)
          .sort()
      ).toEqual(stale.map((deploy) => deploy.id).sort());
    });

    it("ends, prunes and lets the next one run while the channel hangs", async () => {
      const logged = vi.spyOn(console, "error").mockImplementation(() => {});
      const target = await addTarget(await addEnvironment());
      const release = await holdChannel();
      const before = performance.now();
      const ids: string[] = [];
      for (const tag of ["v1", "v2"]) {
        const { id, runId } = await addDeploy(target, {
          status: "queued",
          tag,
        });
        ids.push(id);
        expect(await jobs.handleDeploy({ deploymentId: id, runId })).toEqual({
          status: "success",
        });
      }
      expect(performance.now() - before).toBeLessThan(3_000);
      expect(doubles.prune).toHaveBeenCalledTimes(2);
      for (const id of ids) expect(await statusOf(id)).toBe("success");

      // They give up by themselves, without a word of the data in the log.
      await vi.waitFor(() => expect(logged).toHaveBeenCalledTimes(2), {
        timeout: 13_000,
      });
      for (const id of ids) {
        expect(logged).toHaveBeenCalledWith(
          `Chat message of deployment ${id} failed:`,
          "25P04"
        );
      }
      expect(await stored()).toEqual([]);
      await release();
      await posts.postMissedDeployResults(new Date());
      expect((await stored()).map((row) => row.system.version)).toEqual([
        "v1",
        "v2",
      ]);
    }, 20_000);

    it("waits a few seconds in all, not for each lock, and goes on after", async () => {
      const logged = vi.spyOn(console, "error").mockImplementation(() => {});
      const { id } = await addDeploy(await addTarget(await addEnvironment()));
      const release = await holdChannel();
      const held = Promise.withResolvers<void>();
      const project = sql.begin(async (tx) => {
        await tx`select 1 from projects where id = ${channel.project}
          for update`;
        held.resolve();
        await Bun.sleep(3_000);
      });
      await held.promise;
      const before = performance.now();
      await posts.postDeployResult(id);
      expect(performance.now() - before).toBeLessThan(6_500);
      expect(logged).toHaveBeenCalledWith(
        `Chat message of deployment ${id} failed:`,
        "25P04"
      );
      // The project is not held any longer either.
      await sql.begin(
        (tx) => tx`select 1 from projects where id = ${channel.project}
          for update nowait`
      );
      await Promise.all([project, release()]);
      await posts.postDeployResult(id);
      expect(await stored()).toHaveLength(1);
    }, 20_000);

    it("holds no deployment while it waits for the channel", async () => {
      const target = await addTarget(await addEnvironment());
      const { id } = await addDeploy(target);
      const release = await holdChannel();
      const posting = posts.postDeployResult(id);
      await Bun.sleep(300);
      // Would fail at once if the row were locked.
      await sql.begin(
        (tx) => tx`select 1 from deployments where id = ${id} for update nowait`
      );
      await release();
      await posting;
      expect(await stored()).toHaveLength(1);
    });
  });

  describe("beside a deletion", () => {
    it.each(["project", "environment"])(
      "of the %s, and sends: no deadlock",
      async (what) => {
        const logged = vi.spyOn(console, "error").mockImplementation(() => {});
        const before = first(
          await sql`select deadlocks from pg_stat_database
            where datname = current_database()`
        ).deadlocks;
        for (let round = 0; round < 15; round++) {
          keys += 1;
          key = `DEL${keys}`;
          channel = await chat.addChannel(key, [dana]);
          const environment = await addEnvironment();
          const targets = [
            await addTarget(environment),
            await addTarget(environment, "acme-frontend"),
          ];
          const deploys = await Promise.all(
            targets.map((target) => addDeploy(target, { userId: dana }))
          );
          const remove =
            what === "project"
              ? sql`delete from projects where id = ${channel.project}`
              : sql`delete from environments where id = ${environment}`;
          await Promise.all([
            ...deploys.map(({ id }) => posts.postDeployResult(id)),
            remove.then(() => {}),
            ...["a", "b", "c"].map((body) =>
              chat.post(dana, "send-message", {
                conversationId: channel.id,
                body,
                nonce: crypto.randomUUID(),
              })
            ),
          ]);
        }
        const after = first(
          await sql`select deadlocks from pg_stat_database
            where datname = current_database()`
        ).deadlocks;
        expect(after).toBe(before);
        expect(logged).not.toHaveBeenCalled();
      },
      30_000
    );

    it("half way through the project's: it waits, then there is nothing to post", async () => {
      const { id } = await addDeploy(await addTarget(await addEnvironment()));
      const gone = Promise.withResolvers<void>();
      const held = Promise.withResolvers<void>();
      const removing = sql.begin(async (tx) => {
        await tx`delete from projects where id = ${channel.project}`;
        held.resolve();
        await gone.promise;
      });
      await held.promise;
      const posting = posts.postDeployResult(id);
      await Bun.sleep(300);
      gone.resolve();
      await Promise.all([removing, posting]);
      expect(await stored()).toEqual([]);
    });

    it("half way through the environment's: it does not wait", async () => {
      const environment = await addEnvironment();
      const { id } = await addDeploy(await addTarget(environment));
      const gone = Promise.withResolvers<void>();
      const held = Promise.withResolvers<void>();
      const removing = sql
        .begin(async (tx) => {
          await tx`delete from environments where id = ${environment}`;
          held.resolve();
          await gone.promise;
          throw new Error("undone");
        })
        .catch(() => {});
      await held.promise;
      await posts.postDeployResult(id);
      expect(await stored()).toEqual([]);
      gone.resolve();
      await removing;
      // The deletion was undone: the next look finds it.
      await posts.postMissedDeployResults(new Date());
      expect(await stored()).toHaveLength(1);
    });
  });

  it("marks a dev success without waiting for its environment's deletion", async () => {
    const environment = await addEnvironment("dev");
    const { id } = await addDeploy(await addTarget(environment));
    const other = await addDeploy(
      await addTarget(await addEnvironment("prod", "other"))
    );
    const gone = Promise.withResolvers<void>();
    const held = Promise.withResolvers<void>();
    const removing = sql
      .begin(async (tx) => {
        await tx`delete from environments where id = ${environment}`;
        held.resolve();
        await gone.promise;
        throw new Error("undone");
      })
      .catch(() => {});
    letGo = async () => {
      gone.resolve();
      await removing;
    };
    await held.promise;
    void posts.postDeployResult(id);
    await posts.postDeployResult(other.id);
    expect(await stored()).toHaveLength(1);
    expect(await markOf(id)).toBeNull();
    await letGo();
    await posts.postMissedDeployResults(new Date());
    expect(await markOf(id)).not.toBeNull();
    expect(await stored()).toHaveLength(1);
  });

  it("the statements of the version before still run", async () => {
    const environment = await addEnvironment();
    const target = await addTarget(environment);
    const { id } = await addDeploy(target, { status: "running" });
    // v0.26.0-beta.7: finishDeployment, toChatMessages' rows, a send, a delete.
    await sql`update deployments set status = 'success', finished_at = now()
      where id = ${id} and status = 'running'`;
    await posts.postDeployResult(id);
    const rows = await sql`select id, conversation_id, root_id, author_id, body,
        nonce, created_at, edited_at, deleted_at
      from chat_messages where conversation_id = ${channel.id}
        and root_id is null order by id desc limit 51`;
    expect(rows).toHaveLength(1);
    expect(rows[0]?.body).not.toBe("");
    await sql`insert into chat_messages
      (conversation_id, root_id, author_id, body, nonce, created_at)
      values (${channel.id}, ${rows[0]?.id}, ${dana}, 'Hi',
        ${crypto.randomUUID()}, clock_timestamp())`;
    await sql`delete from projects where id = ${channel.project}`;
    expect(await stored()).toEqual([]);
    expect(await repo.getDeployment(id)).toBeFalsy();
  });
});
