import { queryOptions } from "@tanstack/react-query";
import { parseResponse } from "hono/client";
import { api, orFailure, type PostJson } from "@/web/api/client";

const routes = api.api["issue-attachments"];
type Body<K extends keyof typeof routes> = PostJson<typeof routes, K>;

export async function listIssueAttachments(issueId: string) {
  return parseResponse(
    routes["list-issue-attachments"].$get({ query: { issueId } })
  );
}

export const listIssueAttachmentsQuery = (
  ...args: Parameters<typeof listIssueAttachments>
) =>
  queryOptions({
    queryKey: ["issue-attachments", "listIssueAttachments", args],
    queryFn: () => listIssueAttachments(...args),
  });

export async function deleteIssueAttachment(
  id: Body<"delete-issue-attachment">["id"]
) {
  return orFailure(
    () =>
      parseResponse(routes["delete-issue-attachment"].$post({ json: { id } })),
    (message) => ({ success: false, message }) as const
  );
}

/**
 * Store a file for a comment being written on the issue (a draft until the
 * comment names it in `attachmentIds`). A raw multipart upload, outside the
 * API client; rejects when the server refuses or is unreachable.
 */
export async function uploadCommentAttachment(
  issueId: string,
  file: File
): Promise<{ id: string; href: string; mime: string; filename: string }> {
  const form = new FormData();
  form.append("file", file);
  const res = await fetch(
    `/api/issues/${encodeURIComponent(issueId)}/comment-attachments`,
    { method: "POST", body: form }
  );
  if (!res.ok) throw new Error(`Upload failed (${res.status})`);
  return (await res.json()) as {
    id: string;
    href: string;
    mime: string;
    filename: string;
  };
}

export type IssueAttachmentRow = Awaited<
  ReturnType<typeof listIssueAttachments>
>[number];
