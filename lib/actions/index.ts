import { ADMIN_ACTIONS } from "./areas/admin";
import { ASSISTANT_ACTIONS } from "./areas/assistant";
import { CHAT_ACTIONS } from "./areas/chat";
import { CLOCK_ACTIONS } from "./areas/clock";
import { COMMAND_ACTIONS } from "./areas/commands";
import { DATABASE_ACTIONS } from "./areas/databases";
import {
  DB_CLIENT_AGENT_ACTIONS,
  DB_CLIENT_EDITOR_ACTIONS,
} from "./areas/db-client";
import { DEPLOY_ACTIONS } from "./areas/deploys";
import { ENVIRONMENT_ACTIONS } from "./areas/environments";
import { FILE_ACTIONS } from "./areas/files";
import { ISSUE_ACTIONS } from "./areas/issues";
import { KNOWLEDGE_ACTIONS } from "./areas/knowledge";
import { MAIL_ACTIONS } from "./areas/mail";
import { PEOPLE_ACTIONS } from "./areas/people";
import { PROFILE_ACTIONS } from "./areas/profile";
import { PROJECT_ACTIONS } from "./areas/projects";
import { PROXMOX_ACTIONS } from "./areas/proxmox";
import { READ_ACTIONS } from "./areas/read";
import { RUN_ACTIONS } from "./areas/runs";
import { SERVER_ACTIONS } from "./areas/servers";
import { SERVICE_ACTIONS } from "./areas/services";
import { SERVICE_CATALOG_ACTIONS } from "./areas/services-catalog";
import { SETUP_ACTIONS } from "./areas/setup";
import { TUNNEL_ACTIONS } from "./areas/tunnels";
import { VARIABLE_ACTIONS } from "./areas/variables";
import { type AnyActionDefinition, registerActions } from "./registry";

// Every action, registered once on import: the agent adapters import this
// module before they list or run an action.

export const AGENT_ACTIONS: readonly AnyActionDefinition[] = [
  ...READ_ACTIONS,
  ...ASSISTANT_ACTIONS,
  ...ISSUE_ACTIONS,
  ...KNOWLEDGE_ACTIONS,
  ...DEPLOY_ACTIONS,
  ...DATABASE_ACTIONS,
  ...DB_CLIENT_AGENT_ACTIONS,
  ...DB_CLIENT_EDITOR_ACTIONS,
  ...ENVIRONMENT_ACTIONS,
  ...SERVICE_ACTIONS,
  ...CLOCK_ACTIONS,
  ...RUN_ACTIONS,
  ...VARIABLE_ACTIONS,
  ...PROFILE_ACTIONS,
  ...CHAT_ACTIONS,
  ...MAIL_ACTIONS,
  ...PEOPLE_ACTIONS,
  ...PROJECT_ACTIONS,
  ...PROXMOX_ACTIONS,
  ...SERVER_ACTIONS,
  ...TUNNEL_ACTIONS,
  ...FILE_ACTIONS,
  ...COMMAND_ACTIONS,
  ...SETUP_ACTIONS,
  ...SERVICE_CATALOG_ACTIONS,
  ...ADMIN_ACTIONS,
];

registerActions([...AGENT_ACTIONS]);
