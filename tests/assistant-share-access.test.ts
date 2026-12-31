import { describe, expect, it } from "vitest";
import { type AccessScope, resolveProjectAccess } from "@/lib/access-scope";
import {
  type ShareTargets,
  shareBlocker,
  targetsSeenBy,
} from "@/lib/assistant/share-access";
import type { ShareRequirements } from "@/lib/assistant/share-types";
import type { OrgRole } from "@/lib/permissions";

// Who may read a shared chat (lib/assistant/share-access.ts), as a pure rule
// over the reader's scope and what the chat touched as it is now.

const ACME = "00000000-0000-7000-8000-00000000a001";
const BETA = "00000000-0000-7000-8000-00000000a002";
const GONE = "00000000-0000-7000-8000-00000000a009";
const DOC = "00000000-0000-7000-8000-00000000d001";

const scopeOf = (role: OrgRole, members: string[] = []): AccessScope => {
  const access = resolveProjectAccess(role, [ACME, BETA], members);
  return {
    userId: `user-${role}`,
    orgRole: role,
    projectRoles: access.roles,
    seesAllProjects: access.all,
  };
};
const needs = (values: Partial<ShareRequirements> = {}): ShareRequirements => ({
  projects: [],
  permissions: [],
  documents: [],
  allProjects: false,
  goneDocuments: false,
  mayMentionOthers: false,
  ...values,
});
const doc = (
  values: Partial<
    NonNullable<ReturnType<ShareTargets["documents"]["get"]>>
  > = {}
) => ({
  title: "Runbook",
  publishedAt: new Date(),
  createdById: null,
  collection: { visibleToRoles: [] as string[] },
  ...values,
});
const targets = (document = doc()): ShareTargets => ({
  projects: new Map([
    [ACME, "Acme"],
    [BETA, "Beta"],
  ]),
  documents: new Map([[DOC, document]]),
});

describe("shareBlocker", () => {
  it("lets a member with every right in", () => {
    expect(
      shareBlocker(
        scopeOf("qa", [ACME]),
        needs({
          projects: [ACME],
          permissions: [{ database: ["query"] }, { service: ["logs"] }],
          documents: [DOC],
          mayMentionOthers: true,
        }),
        targets()
      )
    ).toBeNull();
  });

  it("refuses someone who sees no project, whatever the chat holds", () => {
    expect(shareBlocker(scopeOf("staff", [ACME]), needs(), targets())).toEqual({
      reason: "noProject",
    });
    expect(shareBlocker(scopeOf("qa"), needs(), targets())).toEqual({
      reason: "noProject",
    });
  });

  it("names the first project the reader does not see", () => {
    expect(
      shareBlocker(
        scopeOf("engineer", [ACME]),
        needs({ projects: [ACME, BETA] }),
        targets()
      )
    ).toEqual({ reason: "project", name: "Beta" });
  });

  it("names the permission a reader lacks, on any of the projects", () => {
    expect(
      shareBlocker(
        scopeOf("observer"),
        needs({ projects: [ACME], permissions: [{ database: ["query"] }] }),
        targets()
      )
    ).toEqual({ reason: "permission", permission: "database.query" });
    expect(
      shareBlocker(
        scopeOf("qa", [ACME]),
        needs({
          projects: [ACME],
          permissions: [{ service: ["logs", "control"] }],
        }),
        targets()
      )
    ).toEqual({ reason: "permission", permission: "service.control" });
  });

  it("asks the permission too when no live project is left to ask it on", () => {
    const permissions = [{ database: ["query"] }] as const;
    const reason = { reason: "permission", permission: "database.query" };
    for (const requirements of [
      needs({ allProjects: true, permissions: [...permissions] }),
      needs({ projects: [GONE], permissions: [...permissions] }),
    ]) {
      expect(
        shareBlocker(scopeOf("observer"), requirements, targets())
      ).toEqual(reason);
      expect(
        shareBlocker(scopeOf("infra"), requirements, targets())
      ).toBeNull();
    }
  });

  it("names a document the reader may not open now", () => {
    const requirements = needs({ projects: [ACME], documents: [DOC] });
    const reader = scopeOf("qa", [ACME]);
    const blocked = { reason: "document", title: "Runbook" };
    expect(
      shareBlocker(
        reader,
        requirements,
        targets(doc({ collection: { visibleToRoles: ["infra"] } }))
      )
    ).toEqual(blocked);
    expect(
      shareBlocker(reader, requirements, targets(doc({ publishedAt: null })))
    ).toEqual(blocked);
  });

  it("leaves a chat with a gone or untold target to roles over every project", () => {
    const member = scopeOf("engineer", [ACME, BETA]);
    for (const requirements of [
      needs({ projects: [ACME, GONE] }),
      needs({ allProjects: true }),
    ]) {
      expect(shareBlocker(member, requirements, targets())).toEqual({
        reason: "allProjects",
      });
      expect(
        shareBlocker(scopeOf("admin"), requirements, targets())
      ).toBeNull();
    }
  });

  it("leaves a deleted document to who manages the knowledge base", () => {
    const reason = { reason: "permission", permission: "knowledge.manage" };
    for (const requirements of [
      // Deleted after the copy was made, and before.
      needs({ projects: [ACME], documents: [DOC, GONE] }),
      needs({ projects: [ACME], documents: [DOC], goneDocuments: true }),
    ]) {
      for (const reader of [
        scopeOf("engineer", [ACME]),
        scopeOf("infra"),
        scopeOf("observer"),
      ]) {
        expect(shareBlocker(reader, requirements, targets())).toEqual(reason);
      }
      expect(
        shareBlocker(scopeOf("admin"), requirements, targets())
      ).toBeNull();
    }
  });
});

describe("targetsSeenBy", () => {
  it("names only what the viewer can see now, and changes no decision", () => {
    const limited = targets(doc({ collection: { visibleToRoles: ["pm"] } }));
    const seen = targetsSeenBy(scopeOf("qa", [BETA]), limited);
    expect([...seen.projects]).toEqual([
      [ACME, null],
      [BETA, "Beta"],
    ]);
    expect(seen.documents.get(DOC)?.title).toBeNull();
    const reader = scopeOf("ba", [ACME]);
    const needed = needs({ projects: [ACME], documents: [DOC] });
    expect(shareBlocker(reader, needed, limited)).toEqual({
      reason: "document",
      title: "Runbook",
    });
    expect(shareBlocker(reader, needed, seen)).toEqual({
      reason: "document",
      title: null,
    });
    expect(
      targetsSeenBy(scopeOf("pm", [ACME]), limited).documents.get(DOC)?.title
    ).toBe("Runbook");
  });
});
