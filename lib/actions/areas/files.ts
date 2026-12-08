import type { ContentfulStatusCode } from "hono/utils/http-status";
import { z } from "zod";
import { type AccessScope, projectRoleIn } from "@/lib/access-scope";
import { defineAction } from "@/lib/actions/define";
import type { AnyActionDefinition } from "@/lib/actions/registry";
import type {
  ActionContext,
  ActionPermission,
  ActionRisk,
  PerInputPermission,
  TargetEnvironment,
} from "@/lib/actions/types";
import type { WriteVia } from "@/lib/activity";
import { AGENT_WITHHELD_MESSAGE, isAgentWithheldPath } from "@/lib/agent-files";
import { redactSecretLines } from "@/lib/assistant/secret-filter";
import type { ExplorerSource } from "@/lib/explorer";
import {
  assertExplorerTargetReachableIn,
  ENVIRONMENT_STORAGE_RIGHTS,
  type ExplorerIntent,
} from "@/lib/restricted-targets";
import type { ActionResponse } from "@/lib/types";
import {
  explorerEolSchema,
  explorerNameSchema,
  explorerPathSchema,
  explorerSourceSchema,
  explorerTextSchema,
} from "@/lib/validation";
import { CodedHTTPException } from "@/server/errors";
import {
  compressEntriesFor,
  copyEntryFor,
  createFolderFor,
  deleteEntryFor,
  folderStatsFor,
  listEntriesFor,
  moveEntryFor,
  readFileTextFor,
  renameEntryFor,
  saveFileTextFor,
} from "@/server/services/explorer";
import { definedParams, environmentKindOf, writeViaOf } from "./shared";

// A server's files and an environment's object storage as actions (batch
// 12b), on the scope-taking cores the file explorer routes call. A source is
// a server (SFTP, as its SSH user) or an environment's storage (S3), with
// the explorer's rights (lib/restricted-targets#authorizeExplorerSourceIn):
// a server takes the strong org right server:files (an infra-only one the
// org role's own), a storage its environment's rights (variable:read to
// read, environment:update to change) and a strong sign-in. Reads run under
// a strong-read grant; every change waits for its own strong approval
// (reason `files`), and a delete or a save, which replaces a file that
// exists, cannot be undone. A storage is an environment's: the agent
// environment rule applies to it (release/prod/unset only for admin and
// infra, demo behind an approval). An agent's reads meet lib/agent-files:
// .env-like paths and keys are withheld (also from a rename, move, copy or
// compress), a text read is capped at 128 KiB, and credential lines come
// back replaced.

const SERVER_FILES: ActionPermission = { org: { server: ["files"] } };
const STORAGE_RIGHTS: Record<ExplorerIntent, ActionPermission> = {
  read: { project: ENVIRONMENT_STORAGE_RIGHTS.read },
  write: { project: ENVIRONMENT_STORAGE_RIGHTS.write },
};

/** The refusals of the explorer cores, by code (each is an `actionErrors` key). */
export const REFUSALS: Record<string, ContentfulStatusCode> = {
  invalidInput: 422,
  invalidPath: 400,
  unsupportedObjectName: 400,
  sourceNotFound: 404,
  entryGone: 404,
  fileWithheld: 403,
  fileTooLarge: 413,
  fileTooLargeForAgent: 413,
  fileNotText: 415,
  treeTooLarge: 409,
  moveIntoSelf: 409,
  copyIntoSelf: 409,
  hostKeyMismatch: 409,
  explorerFailed: 502,
};

/** An explorer core's answer: its data, or its refusal, coded. */
function unwrap<T = undefined>(
  response: ActionResponse<T> | ActionResponse
): T | undefined {
  if (response.success) return (response as { data?: T }).data;
  const code =
    response.code !== undefined && response.code in REFUSALS
      ? response.code
      : "explorerFailed";
  throw new CodedHTTPException(REFUSALS[code] ?? 502, code, response.message);
}

const source = explorerSourceSchema.describe(
  'Where the files are: { "kind": "sftp", "serverId" } for a server (from list_servers), or { "kind": "s3", "environmentId" } for an environment\'s object storage (from list_environments)'
);
// A path or name an agent may not touch (lib/agent-files) is refused by the
// input check (the runner answers its code), before any grant or approval
// is asked for.
const allowed = <T extends z.ZodType<string>>(schema: T) =>
  schema.refine((value) => !isAgentWithheldPath(value), {
    message: AGENT_WITHHELD_MESSAGE,
    params: { refusal: "fileWithheld" },
  });
const path = allowed(explorerPathSchema).describe(
  "The path: on a server relative to its file root, on a storage the object key; a folder ends with /"
);
const folder = allowed(explorerPathSchema)
  .optional()
  .describe("A folder path ending with /; absent = the root");
const name = (description: string) =>
  allowed(explorerNameSchema).describe(description);

/** A folder to list or count: listing a withheld folder shows names only. */
const listedFolder = explorerPathSchema
  .optional()
  .describe("A folder path ending with /; absent = the root");

type Sourced = { source: ExplorerSource };

/** Display params naming the source, as the approval page shows them. */
const sourceParams = (input: Sourced) =>
  input.source.kind === "sftp"
    ? { serverId: input.source.serverId }
    : { environmentId: input.source.environmentId };

type FileSpec<I extends z.ZodType<Sourced>, O> = {
  id: `serverFiles.${string}`;
  mcpName: string;
  mcpTitle: string;
  description: string;
  input: I;
  intent: ExplorerIntent;
  /** For a change; a read is `read`. */
  risk: ActionRisk;
  idempotent?: boolean;
  params?: (input: z.infer<I>) => Record<string, string | number | undefined>;
  /** Params the approver reads verbatim, sealed (ActionDefinition.summarySealed). */
  sealed?: (input: z.infer<I>) => Record<string, string>;
  inputDisplay?: Readonly<Record<string, (value: string) => string>>;
  run(
    scope: AccessScope,
    input: z.infer<I>,
    via: WriteVia | undefined
  ): Promise<O>;
};

function fileAction<I extends z.ZodType<Sourced>, O>(
  spec: FileSpec<I, O>
): AnyActionDefinition {
  const permission: PerInputPermission<Sourced> = {
    variants: [SERVER_FILES, STORAGE_RIGHTS[spec.intent]],
    of: (input) =>
      input.source.kind === "sftp" ? SERVER_FILES : STORAGE_RIGHTS[spec.intent],
  };
  return defineAction({
    id: spec.id,
    area: "files",
    titleKey: `actions.${spec.id}`,
    description: spec.description,
    input: spec.input,
    permission,
    // An infra-only server or a storage in the backup destination is
    // refused before any grant or approval is asked for.
    targetCheck: (input: Sourced, scope: AccessScope) =>
      assertExplorerTargetReachableIn(scope, input.source),
    // Every file explorer call needs a strong sign-in.
    strong: true,
    // A storage is an environment's; a server is none.
    environment: (input: Sourced) =>
      input.source.kind === "s3" ? "agentRule" : "none",
    environmentOf: async (
      input: Sourced,
      scope: AccessScope
    ): Promise<TargetEnvironment | null> => {
      if (input.source.kind !== "s3") return null;
      const { environmentId } = input.source;
      // An environment the person can't see is not found.
      if (!(await projectRoleIn(scope, { environmentId }))) return null;
      return {
        id: environmentId,
        kind: await environmentKindOf(environmentId),
      };
    },
    risk: spec.risk,
    mcpName: spec.mcpName,
    mcpTitle: spec.mcpTitle,
    ...(spec.idempotent && { idempotent: true }),
    ...(spec.inputDisplay && { inputDisplay: spec.inputDisplay }),
    ...(spec.sealed && { summarySealed: spec.sealed }),
    summary: (input: z.infer<I>) => ({
      titleKey: `actions.${spec.id}`,
      params: definedParams({
        ...sourceParams(input),
        ...spec.params?.(input),
      }),
    }),
    run: (scope: AccessScope, input: z.infer<I>, ctx: ActionContext) =>
      spec.run(scope, input, writeViaOf(ctx)),
  });
}

// --- reads -----------------------------------------------------------------------

const list = fileAction({
  id: "serverFiles.list",
  mcpName: "list_server_files",
  mcpTitle: "List a server's or a storage's files",
  description:
    "List one folder of a server (over SFTP, under its file root) or of an environment's object storage: per entry its name, path, type (file or dir), size and modification time. Reads under your strong-read grant; needs server:files for a server, the environment's variable:read for a storage.",
  input: z.object({ source, path: listedFolder }),
  intent: "read",
  risk: "read",
  run: async (scope, input, via) => ({
    entries: unwrap(await listEntriesFor(scope, input.source, input.path, via)),
  }),
});

const folderStats = fileAction({
  id: "serverFiles.folderStats",
  mcpName: "get_server_folder_stats",
  mcpTitle: "Count what a folder holds",
  description:
    "Walk a folder of a server or a storage and count its files, folders and bytes (refused, treeTooLarge, past 20,000 entries). Reads under your strong-read grant.",
  input: z.object({ source, path: listedFolder }),
  intent: "read",
  risk: "read",
  run: async (scope, input, via) =>
    unwrap(await folderStatsFor(scope, input.source, input.path, via)),
});

const read = fileAction({
  id: "serverFiles.read",
  mcpName: "read_server_file",
  mcpTitle: "Read a text file on a server or a storage",
  description:
    "Read a UTF-8 text file of at most 128 KiB from a server or a storage: its content and line endings (eol). Lines holding a credential come back replaced (redacted counts them); .env files, keys, dumps and the files under secrets/ or .git/ are withheld (fileWithheld), a binary is refused (fileNotText), a larger file too (fileTooLargeForAgent). The read is recorded. Reads under your strong-read grant.",
  input: z.object({ source, path }),
  intent: "read",
  risk: "read",
  run: async (scope, input, via) => {
    const answer = await readFileTextFor(scope, input.source, input.path, via);
    if (!answer.success) return unwrap(answer);
    return {
      content: answer.content,
      eol: answer.eol,
      redacted: answer.redacted ?? 0,
    };
  },
});

// --- changes -----------------------------------------------------------------------

const save = fileAction({
  id: "serverFiles.save",
  mcpName: "save_server_file",
  mcpTitle: "Write a text file on a server or a storage",
  description:
    "Write a text file (at most 512 KiB) on a server or a storage, replacing it whole when it exists (cannot be undone). eol picks the line endings written (lf, the default, or crlf: keep what read_server_file answered). Waits for a strong approval.",
  input: z.object({
    source,
    path,
    content: explorerTextSchema.describe("The file's whole new content"),
    eol: explorerEolSchema
      .optional()
      .describe("The line endings to write: lf (default) or crlf"),
  }),
  intent: "write",
  // A save may replace a file that exists: irreversible.
  risk: "destructive",
  idempotent: true,
  params: (input) => ({
    path: input.path,
    bytes: Buffer.byteLength(input.content, "utf8"),
  }),
  // The approver reads the whole content verbatim (a crontab, a unit or a
  // script runs as written; no preview or masking may hide part of it):
  // sealed, shown on its owner's approval page only (Ruling 27).
  sealed: (input) => ({ content: input.content }),
  inputDisplay: { content: (value) => redactSecretLines(value).text },
  run: async (scope, input, via) => {
    unwrap(
      await saveFileTextFor(
        scope,
        {
          source: input.source,
          path: input.path,
          content: input.content,
          eol: input.eol ?? "lf",
        },
        via
      )
    );
    return {};
  },
});

const createFolder = fileAction({
  id: "serverFiles.createFolder",
  mcpName: "create_server_folder",
  mcpTitle: "Create a folder on a server or a storage",
  description:
    "Create a folder named name inside parentPath (the root when absent) on a server or a storage. Waits for a strong approval.",
  input: z.object({
    source,
    parentPath: folder,
    name: name("The new folder's name (no slashes)"),
  }),
  intent: "write",
  risk: "write",
  params: (input) => ({ parentPath: input.parentPath, name: input.name }),
  run: async (scope, input, via) => {
    unwrap(await createFolderFor(scope, input, via));
    return {};
  },
});

const rename = fileAction({
  id: "serverFiles.rename",
  mcpName: "rename_server_file",
  mcpTitle: "Rename a file or folder on a server or a storage",
  description:
    "Give a file or folder a new name in the same folder. Waits for a strong approval.",
  input: z.object({
    source,
    path,
    newName: name("The new name (no slashes)"),
  }),
  intent: "write",
  risk: "write",
  params: (input) => ({ path: input.path, newName: input.newName }),
  run: async (scope, input, via) => {
    unwrap(await renameEntryFor(scope, input, via));
    return {};
  },
});

const move = fileAction({
  id: "serverFiles.move",
  mcpName: "move_server_file",
  mcpTitle: "Move a file or folder on a server or a storage",
  description:
    "Move a file or folder into destDir (the root when absent), keeping its name. Waits for a strong approval.",
  input: z.object({ source, path, destDir: folder }),
  intent: "write",
  risk: "write",
  params: (input) => ({ path: input.path, destDir: input.destDir ?? "/" }),
  run: async (scope, input, via) => {
    unwrap(await moveEntryFor(scope, input, via));
    return {};
  },
});

const copy = fileAction({
  id: "serverFiles.copy",
  mcpName: "copy_server_file",
  mcpTitle: "Copy a file or folder on a server or a storage",
  description:
    "Copy a file or folder (recursively) into destDir (the root when absent); a name already taken there gets a (copy) suffix, nothing is overwritten. Waits for a strong approval.",
  input: z.object({ source, path, destDir: folder }),
  intent: "write",
  risk: "write",
  params: (input) => ({ path: input.path, destDir: input.destDir ?? "/" }),
  run: async (scope, input, via) => {
    unwrap(await copyEntryFor(scope, input, via));
    return {};
  },
});

const compress = fileAction({
  id: "serverFiles.compress",
  mcpName: "compress_server_files",
  mcpTitle: "Zip files on a server or a storage",
  description:
    "Zip up to 1000 files and folders into destDir (the root when absent) as name.zip (a taken name gets a (copy) suffix). Waits for a strong approval.",
  input: z.object({
    source,
    paths: z
      .array(allowed(explorerPathSchema))
      .min(1)
      .max(1000)
      .describe("The files and folders to zip"),
    destDir: folder,
    name: name("The archive's name (.zip is added)"),
  }),
  intent: "write",
  risk: "write",
  params: (input) => ({
    path: input.paths[0],
    count: input.paths.length,
    destDir: input.destDir ?? "/",
    name: input.name,
  }),
  run: async (scope, input, via) => {
    unwrap(await compressEntriesFor(scope, input, via));
    return {};
  },
});

const remove = fileAction({
  id: "serverFiles.delete",
  mcpName: "delete_server_file",
  mcpTitle: "Delete a file or folder on a server or a storage",
  description:
    "Delete a file, or a folder with everything in it (cannot be undone). Waits for a strong approval.",
  input: z.object({ source, path }),
  intent: "write",
  risk: "destructive",
  params: (input) => ({ path: input.path }),
  run: async (scope, input, via) => {
    unwrap(await deleteEntryFor(scope, input, via));
    return {};
  },
});

export const FILE_ACTIONS: readonly AnyActionDefinition[] = [
  list,
  folderStats,
  read,
  save,
  createFolder,
  rename,
  move,
  copy,
  compress,
  remove,
];
