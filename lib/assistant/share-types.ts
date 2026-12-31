import type { ProjectPermissions } from "@/lib/permissions";
import type { MessageContext } from "./context";
import type { ToolCallMeta } from "./conversation-store";
import type { AssistantSource } from "./sources";
import type { StoredSubject } from "./subject";
import type { AssistantPart } from "./turn-parts";

/** What a person must hold to read a shared chat; all of it, on every read. */
export type ShareRequirements = {
  /** Project ids, unique. */
  projects: string[];
  /** Each held on every project above. */
  permissions: ProjectPermissions[];
  /** Knowledge document ids. */
  documents: string[];
  /** Only roles that cover every project. */
  allProjects: boolean;
  /**
   * It read a document that was gone when the copy was made: only who
   * manages the knowledge base, as it may have been limited to some roles.
   */
  goneDocuments: boolean;
  /** The warning flag, never a check. */
  mayMentionOthers: boolean;
};

/** A message of the copy: only what the reader needs. */
export type SharedMessage = {
  id: string;
  role: "user" | "assistant";
  content: string;
  status: "done" | "failed";
  stopped: boolean;
  parts: AssistantPart[] | null;
  sources: AssistantSource[] | null;
  toolCalls: ToolCallMeta[];
  attachmentCount: number;
  context: MessageContext | null;
  subject: StoredSubject | null;
  createdAt: string;
};

export type ShareContent = { messages: SharedMessage[] };
