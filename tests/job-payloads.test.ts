import { describe, expect, it } from "vitest";
import { parseJobPayload } from "@/lib/jobs/payloads";

const ENV_ID = "0197f3a0-1b2c-7def-8000-0123456789ab";
const RUN_ID = "0197f3a0-1b2c-7def-8000-0123456789ac";

describe("parseJobPayload", () => {
  it("accepts a well-formed backup payload", () => {
    expect(
      parseJobPayload("db/backup.requested", {
        environmentId: ENV_ID,
        runId: RUN_ID,
        compress: true,
        database: "menara",
      })
    ).toEqual({
      environmentId: ENV_ID,
      runId: RUN_ID,
      compress: true,
      database: "menara",
    });
  });

  it("accepts a backup note up to 2000 characters and refuses longer", () => {
    const base = { environmentId: ENV_ID, runId: RUN_ID };
    expect(
      parseJobPayload("db/backup.requested", {
        ...base,
        note: "x".repeat(2000),
      }).note
    ).toHaveLength(2000);
    expect(() =>
      parseJobPayload("db/backup.requested", {
        ...base,
        note: "x".repeat(2001),
      })
    ).toThrow(/db\/backup\.requested/);
  });

  it("refuses a backup filename longer than 255 characters", () => {
    const name = `${"a".repeat(252)}.sql`;
    expect(() =>
      parseJobPayload("db/restore.requested", {
        environmentId: ENV_ID,
        runId: RUN_ID,
        filename: name,
      })
    ).toThrow(/db\/restore\.requested/);
  });

  it("keeps a restore's expectAbsent (a restore into a new database)", () => {
    expect(
      parseJobPayload("db/restore.requested", {
        environmentId: ENV_ID,
        runId: RUN_ID,
        filename: "acme_2026-12-01T01-00-00-000Z.sql.gz",
        database: "acme_new",
        expectAbsent: true,
      })
    ).toMatchObject({ expectAbsent: true });
  });

  it("strips keys the contract doesn't declare", () => {
    const parsed = parseJobPayload("db/database.drop.requested", {
      environmentId: ENV_ID,
      runId: RUN_ID,
      database: "scratch",
      leftoverFromOldProducer: "ignored",
    });
    expect(parsed).toEqual({
      environmentId: ENV_ID,
      runId: RUN_ID,
      database: "scratch",
    });
    expect(parsed).not.toHaveProperty("leftoverFromOldProducer");
  });

  it("names the job in the error so a failed job is diagnosable", () => {
    expect(() =>
      parseJobPayload("db/backup.requested", { environmentId: ENV_ID })
    ).toThrow(/db\/backup\.requested/);
  });

  // The handlers interpolate these into `psql <`, `DROP DATABASE` and
  // `ALTER DATABASE ... MODIFY NAME`. A job can outlive the release that
  // enqueued it, so the worker must not assume the producer validated anything.
  describe("rejects values that would reach a shell or SQL identifier", () => {
    it("a database name carrying shell metacharacters", () => {
      expect(() =>
        parseJobPayload("db/database.drop.requested", {
          environmentId: ENV_ID,
          runId: RUN_ID,
          database: "app; DROP DATABASE prod",
        })
      ).toThrow();
    });

    it("a database name carrying a path separator", () => {
      expect(() =>
        parseJobPayload("db/database.create.requested", {
          environmentId: ENV_ID,
          runId: RUN_ID,
          database: "../../etc/passwd",
        })
      ).toThrow();
    });

    it("a rename target that is not a plain identifier", () => {
      expect(() =>
        parseJobPayload("db/database.rename.requested", {
          environmentId: ENV_ID,
          runId: RUN_ID,
          from: "old",
          to: "new]; DROP DATABASE [prod",
        })
      ).toThrow();
    });

    it("a backup filename that escapes the backup directory", () => {
      expect(() =>
        parseJobPayload("db/restore.requested", {
          environmentId: ENV_ID,
          runId: RUN_ID,
          filename: "../../../etc/shadow.sql",
        })
      ).toThrow();
    });

    it("a backup filename with a non-backup extension", () => {
      expect(() =>
        parseJobPayload("db/restore.requested", {
          environmentId: ENV_ID,
          runId: RUN_ID,
          filename: "payload.sh",
        })
      ).toThrow();
    });

    it("an environment id that is not a uuid", () => {
      expect(() =>
        parseJobPayload("service/control.requested", {
          environmentId: "not-a-uuid",
          runId: RUN_ID,
          role: "backend",
          action: "restart",
        })
      ).toThrow();
    });

    it("a service action outside the known set", () => {
      expect(() =>
        parseJobPayload("service/control.requested", {
          environmentId: ENV_ID,
          runId: RUN_ID,
          role: "backend",
          action: "rm -rf",
        })
      ).toThrow();
    });
  });

  it("accepts the configured database name on backup without the strict rule", () => {
    // An operator-entered dbName may predate databaseNameSchema; backup must
    // still run for those environments (see the comment in payloads.ts).
    expect(
      parseJobPayload("db/backup.requested", {
        environmentId: ENV_ID,
        runId: RUN_ID,
        database: "legacy db name",
      }).database
    ).toBe("legacy db name");
  });

  it("keeps projectId meaning the logical project for jira jobs", () => {
    expect(
      parseJobPayload("jira/sync.project", { projectId: ENV_ID, full: true })
    ).toEqual({ projectId: ENV_ID, full: true });
  });

  it("rejects an unknown push field", () => {
    expect(() =>
      parseJobPayload("jira/push.issue", {
        issueId: ENV_ID,
        fields: ["title", "reporter"],
      })
    ).toThrow();
  });

  it("requires an offset on the legacy mock-time instant", () => {
    expect(() =>
      parseJobPayload("environment/mock-time.legacy", {
        environmentId: ENV_ID,
        runId: RUN_ID,
        mockedAt: "2026-08-13 10:00:00",
      })
    ).toThrow();
    expect(
      parseJobPayload("environment/mock-time.legacy", {
        environmentId: ENV_ID,
        runId: RUN_ID,
        mockedAt: "2026-08-13T10:00:00+07:00",
      }).mockedAt
    ).toBe("2026-08-13T10:00:00+07:00");
  });

  it("carries the editor on a Jira issue push so a failure can reach them", () => {
    expect(
      parseJobPayload("jira/push.issue", {
        issueId: ENV_ID,
        fields: ["status"],
        actorId: RUN_ID,
      })
    ).toEqual({ issueId: ENV_ID, fields: ["status"], actorId: RUN_ID });
  });

  it("job payload rejects non-uuid ids", () => {
    expect(
      parseJobPayload("deploy/run.requested", {
        deploymentId: ENV_ID,
        runId: RUN_ID,
      })
    ).toEqual({ deploymentId: ENV_ID, runId: RUN_ID });
    expect(() =>
      parseJobPayload("deploy/run.requested", {
        deploymentId: "not-a-uuid",
        runId: RUN_ID,
      })
    ).toThrow(/deploy\/run\.requested/);
    expect(() =>
      parseJobPayload("deploy/run.requested", {
        deploymentId: ENV_ID,
        runId: "1; reboot",
      })
    ).toThrow();
  });

  it("deploy lock sweep payload is empty", () => {
    expect(parseJobPayload("deploy/lock-sweep", {})).toEqual({});
  });

  it("approval expiry payload is empty", () => {
    expect(parseJobPayload("approvals/expire", {})).toEqual({});
    expect(() => parseJobPayload("approvals/expire", { all: true })).toThrow();
  });

  it("assistant temporary chat prune payload is empty", () => {
    expect(parseJobPayload("assistant/temporary.prune", {})).toEqual({});
    expect(() =>
      parseJobPayload("assistant/temporary.prune", { all: true })
    ).toThrow();
  });

  it("assistant upload prune payload is empty", () => {
    expect(parseJobPayload("assistant/uploads.prune", {})).toEqual({});
    expect(() =>
      parseJobPayload("assistant/uploads.prune", { all: true })
    ).toThrow();
    expect(parseJobPayload("issues/comment-drafts.prune", {})).toEqual({});
    expect(parseJobPayload("chat/files.sweep", {})).toEqual({});
    expect(() =>
      parseJobPayload("issues/comment-drafts.prune", { all: true })
    ).toThrow();
    expect(parseJobPayload("issues/comment-push.sweep", {})).toEqual({});
    expect(() =>
      parseJobPayload("issues/comment-push.sweep", { all: true })
    ).toThrow();
  });

  it("still accepts a Jira issue push queued before actorId existed", () => {
    expect(
      parseJobPayload("jira/push.issue", { issueId: ENV_ID, fields: [] })
    ).toEqual({ issueId: ENV_ID, fields: [] });
  });

  it("accepts a retry list of up to 1000 subscriptions", () => {
    const ids = (n: number) =>
      Array.from(
        { length: n },
        (_, i) => `0197f3a0-1b2c-7def-8000-${i.toString(16).padStart(12, "0")}`
      );
    expect(
      parseJobPayload("notifications/push", {
        notificationId: ENV_ID,
        subscriptionIds: ids(1000),
      }).subscriptionIds
    ).toHaveLength(1000);
    expect(() =>
      parseJobPayload("notifications/push", {
        notificationId: ENV_ID,
        subscriptionIds: ids(1001),
      })
    ).toThrow();
  });

  it("accepts a bulk summary push and refuses a malformed one", () => {
    const summary = {
      userId: ENV_ID,
      type: "issue_status_changed",
      count: 3,
      href: "/issues?status=resolved",
    };
    expect(parseJobPayload("notifications/push.summary", summary)).toEqual(
      summary
    );
    expect(
      parseJobPayload("notifications/push.summary", {
        ...summary,
        subscriptionIds: [RUN_ID],
      }).subscriptionIds
    ).toEqual([RUN_ID]);
    for (const bad of [
      { ...summary, type: "run_failed" },
      { ...summary, count: 1 },
      { ...summary, href: "https://example.com/issues" },
      { ...summary, href: `/${"x".repeat(2000)}` },
      { ...summary, userId: "not-a-uuid" },
    ]) {
      expect(() => parseJobPayload("notifications/push.summary", bad)).toThrow(
        /notifications\/push\.summary/
      );
    }
  });
});
