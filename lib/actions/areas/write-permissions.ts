import type { ActionDefinition, ActionPermission } from "@/lib/actions/types";

// The UI permission each existing agent write tool runs under: a statement
// on a project (checked on the call's target) or on the org, or one per
// input. The MCP adapter lists a tool where the role holds one somewhere.

const RESTART: ActionPermission = { project: { service: ["restart"] } };
const CONTROL: ActionPermission = { project: { service: ["control"] } };

export const WRITE_PERMISSIONS = {
  create_issue: { project: { issue: ["write"] } },
  update_issue: { project: { issue: ["write"] } },
  add_issue_comment: { project: { issue: ["write"] } },
  bulk_update_issues: { project: { issue: ["write"] } },
  record_test_run: { project: { issue: ["write"] } },
  create_document: { org: { knowledge: ["write"] } },
  update_document: { org: { knowledge: ["write"] } },
  move_document: { org: { knowledge: ["write"] } },
  deploy: { project: { deploy: ["run"] } },
  rollback: { project: { deploy: ["rollback"] } },
  // Locking is for the environment's owner and engineers (canLock); every
  // engineer holds deploy:run, so that is the statement that lists it.
  lock_deploys: { project: { deploy: ["run"] } },
  unlock_deploys: { project: { deploy: ["run"] } },
  create_backup: { project: { database: ["backup"] } },
  set_backup_note: { project: { database: ["backup"] } },
  create_database: { project: { database: ["create"] } },
  // QA restarts; start and stop need service:control (engineers), checked
  // before any approval is asked for (Ruling 14).
  control_service: {
    variants: [RESTART, CONTROL],
    // Shared by every operation action's generic input: read as the
    // control_service input it is (its schema has `action`).
    of: (input: unknown) =>
      (input as { action?: unknown }).action === "restart" ? RESTART : CONTROL,
  },
  set_mock_time: { project: { clock: ["control"] } },
} as const satisfies Record<string, ActionDefinition["permission"]>;

export type WriteToolName = keyof typeof WRITE_PERMISSIONS;
