import type * as React from "react";
import { useTranslations } from "use-intl";
import type { SharePerson } from "@/web/api/assistant-shares";

/**
 * What a permission a chat can need is called, by `resource.action`. A test
 * holds it against the actions the Assistant offers.
 */
export const PERMISSION_WORDING = {
  "service.logs": "logs",
  "database.query": "databases",
  "database.backup": "backups",
  "database.restore": "backups",
  "mail.read": "mail",
  "mail.delete": "mail",
  "variable.read": "variables",
  "variable.write": "variables",
  "deploy.run": "deploys",
  "deploy.configure": "deploys",
  "environment.create": "environments",
  "environment.update": "environments",
  "release.create": "releases",
  "release.download": "releases",
  "member.manage": "members",
  // Asked for a document that no longer resolves (lib/assistant/share-access).
  "knowledge.manage": "documentGone",
} as const;

const hasWording = (
  permission: string
): permission is keyof typeof PERMISSION_WORDING =>
  Object.hasOwn(PERMISSION_WORDING, permission);

/** Words why a person cannot open a shared chat. */
export function useShareBlockerText() {
  const tBlocked = useTranslations("assistantShare.blocked");
  const name = (chunks: React.ReactNode) => <bdi>{chunks}</bdi>;
  return (blocker: NonNullable<SharePerson["blocker"]>): React.ReactNode => {
    switch (blocker.reason) {
      case "project":
        return blocker.name
          ? tBlocked.rich("project", { project: blocker.name, name })
          : tBlocked("projectUnnamed");
      case "document":
        return blocker.title
          ? tBlocked.rich("document", { document: blocker.title, name })
          : tBlocked("documentUnnamed");
      case "permission":
        return tBlocked(
          hasWording(blocker.permission)
            ? PERMISSION_WORDING[blocker.permission]
            : "permission"
        );
      default:
        return tBlocked(blocker.reason);
    }
  };
}
