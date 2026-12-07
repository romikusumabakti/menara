import type { AnyActionDefinition } from "@/lib/actions/registry";
import {
  createBackupCore,
  createBackupSpec,
  createDatabaseCore,
  createDatabaseSpec,
  setBackupNoteCore,
  setBackupNoteSpec,
} from "@/lib/mcp/tools/operations";
import { byProjectAndSlug, operationAction } from "./operation";

// Backups and new databases as actions. Nothing here removes or overwrites
// data (a backup adds a file, create adds an empty database), so they run
// without an approval on dev/qa/sandbox.

const where = (input: { project: string; environment: string }) => ({
  project: input.project,
  environment: input.environment,
});

export const DATABASE_ACTIONS: AnyActionDefinition[] = [
  operationAction({
    id: "backup.create",
    area: "databases",
    spec: createBackupSpec,
    resolve: byProjectAndSlug,
    core: createBackupCore,
    where,
    params: (input) => ({ database: input.database }),
  }),
  operationAction({
    id: "backupNote.set",
    area: "databases",
    spec: setBackupNoteSpec,
    resolve: byProjectAndSlug,
    core: setBackupNoteCore,
    where,
    params: (input) => ({ backup: input.backup }),
  }),
  operationAction({
    id: "database.create",
    area: "databases",
    spec: createDatabaseSpec,
    resolve: byProjectAndSlug,
    core: createDatabaseCore,
    where,
    params: (input) => ({ database: input.database }),
  }),
];
