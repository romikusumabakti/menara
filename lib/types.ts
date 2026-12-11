import type { IssuePriority, IssueStatus, IssueType } from "@/lib/db/schema";

export interface Backup {
  name: string;
  /** Bytes. */
  size: number;
  /** ISO 8601 modification time. */
  modifiedAt: string;
}

export type BackupSource = "user" | "pre-deploy" | "external" | "unknown";

/** A backup file with what Menara stores about it. */
export interface BackupEntry extends Backup {
  note: string | null;
  createdBy: UserRef | null;
  /** False for files without a stored row (made outside Menara). */
  recorded: boolean;
  /** The database the file holds; null when it cannot be told. */
  database: string | null;
  source: BackupSource;
}

/** The minimum needed to render a user as an avatar and a linked name. */
export type UserRef = { id: string; name: string; image: string | null };

/** An issue's hover card: what a key link shows on hover. */
export type IssueCard = {
  key: string;
  title: string;
  status: IssueStatus;
  type: IssueType;
  priority: IssuePriority;
  projectName: string;
  assignee: UserRef | null;
};

/** Profile fields shown on the hover card. Carries no project data. */
export type UserCardData = UserRef & {
  email: string;
  title: string | null;
  bio: string | null;
  role: string;
  timeZone: string;
  workingHours: { days: number[]; start: string; end: string } | null;
  status: {
    emoji: string | null;
    text: string | null;
    expiresAt: string | null;
  } | null;
  jiraUrl: string | null;
  deactivated: boolean;
};

/**
 * The result every mutating server action returns.
 *
 * A discriminated union, not `{ success: boolean; message?: string }` — the
 * union makes `message` non-optional on the failure branch, so a caller that
 * checks `success` gets a `string` to show the user instead of
 * `string | undefined` it has to coalesce.
 *
 * `T` is the payload a successful action hands back. Left off (the `never`
 * default) the success branch carries no `data` at all; supplied, `data` is
 * REQUIRED on success, so `res.data` needs no second null check after
 * narrowing. Actions that only sometimes return a payload should say so:
 * `ActionResponse<Issue | undefined>`.
 */
export type ActionResponse<T = never> =
  | ([T] extends [never]
      ? { success: true; message?: string }
      : { success: true; message?: string; data: T })
  // `code`: a coded refusal the caller handles itself (the client wrappers
  // copy it from the ApiError, e.g. updateIssue's 409 `issueChanged`).
  | {
      success: false;
      message: string;
      code?: string;
      /** Values that word the refusal (`{ hostname }`), with its code. */
      params?: Record<string, string | number>;
    };
