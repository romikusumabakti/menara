import { McpServer } from "@modelcontextprotocol/server";
import { bootBrandName } from "@/lib/instance-branding";
import { MENARA_VERSION } from "@/lib/version";
import { registerActionTools } from "./action-tools";
import type { McpCaller } from "./gate";

/**
 * The MCP server for one authenticated request (createMcpHandler builds one
 * per request): a tool per registered action the caller's role could use,
 * so an action outside it is neither listed nor callable. A call whose
 * scope the grant lacks never gets here: the route answers it with the
 * step-up challenge (lib/mcp/tool-access).
 */
export function createMenaraMcpServer(caller: McpCaller): McpServer {
  const server = new McpServer({
    name: "menara",
    // The instance name, as better-auth's appName and TOTP issuer use it.
    title: bootBrandName(),
    version: MENARA_VERSION,
  });
  registerActionTools(server, caller);
  return server;
}
