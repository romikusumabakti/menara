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
      { type: "server_disk_recovered", data: {} },
      "en"
    );
    expect(out.title).toBeTruthy();
    expect(out.title).not.toContain("server_disk_recovered");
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
