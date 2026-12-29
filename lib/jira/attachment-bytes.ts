import { getObjectBytes } from "@/lib/storage";
import { ISSUE_ATTACHMENT_MAX_BYTES } from "@/lib/validation";
import { JiraClient } from "./client";
import { resolveLink } from "./sync";

/** A mirrored file with no copy in storage and no enabled link to Jira. */
export class JiraAttachmentUnavailable extends Error {
  constructor(message: string) {
    super(message);
    this.name = "JiraAttachmentUnavailable";
  }
}

/**
 * A mirrored attachment's bytes: Menara's copy when there is one (made by
 * attachment-copy.ts), whatever the state of the Jira link, else a download
 * through the project's link. A copy that cannot be read is an error, never a
 * reason to ask Jira. The caller checks first that the issue may be read.
 */
export async function mirroredAttachmentBytes(
  row: {
    jiraAttachmentId: string;
    storageKey: string | null;
    projectId: string;
  },
  options: { maxBytes?: number } = {}
): Promise<Uint8Array> {
  const maxBytes = options.maxBytes ?? ISSUE_ATTACHMENT_MAX_BYTES;
  if (row.storageKey) return getObjectBytes(row.storageKey, maxBytes);
  const resolved = await resolveLink(row.projectId);
  if (!resolved) {
    throw new JiraAttachmentUnavailable(
      "this issue's project has no Jira link"
    );
  }
  if (!resolved.link.enabled) {
    throw new JiraAttachmentUnavailable(
      "Jira sync is disabled for this project"
    );
  }
  const { bytes } = await new JiraClient(
    resolved.credentials
  ).downloadAttachment(row.jiraAttachmentId, { maxBytes });
  return bytes;
}
