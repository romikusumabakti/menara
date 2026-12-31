import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/instance-branding", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/instance-branding")>()),
  getBranding: async () => ({
    name: "ACME Ops",
    company: null,
    accent: "blue",
    logo: null,
    logoDark: null,
    version: "1",
  }),
}));

const { pushLocale, renderPush, renderSummaryPush } = await import(
  "@/lib/notifications/render"
);

const assigned = {
  type: "issue_assigned" as const,
  data: { key: "ACME", number: 12, title: "Report empty" },
};

describe("renderPush", () => {
  it("renders the bell's sentence in the recipient's locale", async () => {
    expect(await renderPush(assigned, "en")).toEqual({
      title: "Assigned to you: ACME-12 · Report empty",
      body: "",
    });
    expect(await renderPush(assigned, "id")).toEqual({
      title: "Ditugaskan ke Anda: ACME-12 · Report empty",
      body: "",
    });
  });

  it("titles a failed run by its kind with the description as the body", async () => {
    const failed = {
      type: "run_failed" as const,
      data: {
        environment: "ACME · Staging",
        description: "Deploy web v1 (manual)",
        kind: "deploy",
      },
    };
    expect(await renderPush(failed, "en")).toEqual({
      title: "Deploy failed · ACME · Staging",
      body: "Deploy web v1 (manual)",
    });
    expect((await renderPush(failed, "es")).title).not.toBe(
      "Deploy failed · ACME · Staging"
    );
  });

  it("keeps the one-line sentence for a failed run without a kind", async () => {
    expect(
      await renderPush(
        {
          type: "run_failed",
          data: { environment: "ACME · Staging", description: "Backup" },
        },
        "en"
      )
    ).toEqual({ title: "Backup failed in ACME · Staging", body: "" });
  });

  it("falls back to a generic title for a kind with no sentence yet", async () => {
    const out = await renderPush(
      { type: "future_kind" as never, data: {} },
      "en"
    );
    expect(out.title).toBe("Notifications");
  });

  it("has a sentence for every kind, in every locale", async () => {
    const data = {
      key: "ACME",
      number: 12,
      title: "Report empty",
      status: "resolved",
      server: "web-1",
      environment: "ACME · Staging",
      description: "Deploy web v1 (manual)",
      fields: "title",
      reason: "conflict",
      actor: "Rina",
    };
    const types = [
      "issue_assigned",
      "issue_mention",
      "issue_commented",
      "issue_status_changed",
      "run_failed",
      "run_succeeded",
      "jira_push_failed",
      "server_disk_low",
      "server_disk_recovered",
      "environment_down",
      "environment_recovered",
      "chat_shared",
    ] as const;
    for (const locale of ["en", "id", "es", "ar", "zh"]) {
      for (const type of types) {
        const out = await renderPush({ type, data }, locale);
        expect(out.title, `${type}/${locale}`).not.toBe(
          locale === "en" ? "Notifications" : undefined
        );
        expect(out.title).not.toContain(type);
      }
    }
    expect(
      (await renderPush({ type: "issue_status_changed", data }, "en")).title
    ).toBe("ACME-12 moved to Resolved · Report empty");
    expect(
      (
        await renderPush(
          { type: "server_disk_low", data: { ...data, status: "critical" } },
          "en"
        )
      ).title
    ).toBe("Disk on web-1 is critically low");
    expect(
      await renderPush(
        {
          type: "environment_down",
          data: {
            environment: "ACME · Dev",
            failing: [
              { kind: "url", ok: false, code: "timeout" },
              { kind: "service", role: "backend", state: "stopped" },
            ],
          },
        },
        "en"
      )
    ).toEqual({
      title: "ACME · Dev is down",
      body: "URL: timed out · Backend: stopped",
    });
    expect(
      await renderPush(
        { type: "environment_recovered", data: { environment: "ACME · Dev" } },
        "id"
      )
    ).toEqual({ title: "ACME · Dev sudah pulih", body: "" });
    expect(
      await renderPush(
        { type: "run_succeeded", data: { ...data, kind: "deploy" } },
        "en"
      )
    ).toEqual({
      title: "Deploy succeeded · ACME · Staging",
      body: "Deploy web v1 (manual)",
    });
  });
});

describe("renderPush of a shared chat", () => {
  const shared = (title: string) => ({
    type: "chat_shared" as const,
    data: { actor: "Rina", title },
  });

  it("says who shared it, with the chat's title as the body", async () => {
    expect(await renderPush(shared("Fees of ACME"), "en")).toEqual({
      title: "Rina shared a chat with you",
      body: "Fees of ACME",
    });
  });

  it("words the title of an untitled chat in the recipient's locale", async () => {
    expect((await renderPush(shared(""), "en")).body).toBe("New chat");
    expect((await renderPush(shared(""), "id")).body).toBe("Chat baru");
  });
});

describe("renderSummaryPush", () => {
  it("counts the issues of a bulk action in the recipient's locale", async () => {
    expect(await renderSummaryPush("issue_assigned", 3, "en")).toEqual({
      title: "3 issues assigned to you",
      body: "",
    });
    expect(
      (await renderSummaryPush("issue_status_changed", 12, "en")).title
    ).toBe("12 issues changed status");
    for (const locale of ["id", "es", "ar", "zh"]) {
      const out = await renderSummaryPush("issue_assigned", 3, locale);
      expect(out.title).toContain("3");
      expect(out.title).not.toBe("3 issues assigned to you");
    }
  });
});

describe("pushLocale", () => {
  it("uses the stored locale, else the default", () => {
    expect(pushLocale("zh")).toBe("zh");
    expect(pushLocale(null)).toBe("en");
    expect(pushLocale("fr")).toBe("en");
  });
});
