import { McpServer } from "@modelcontextprotocol/server";
import { bootBrandName } from "@/lib/instance-branding";
import { MENARA_VERSION } from "@/lib/version";
import type { McpCaller } from "./gate";
import { registerReadTools } from "./read-tools";
import { registerRunTools } from "./tools/runs";
import { registerWriteTools } from "./write-tools";

/**
 * The MCP server for one authenticated request (createMcpHandler builds one
 * per request): only the tools the caller's role could use are registered,
 * so a tool outside it is neither listed nor callable. A call whose scope the
 * grant lacks never gets here: the route answers it with the step-up
 * challenge (lib/mcp/tool-access).
 */
export function createMenaraMcpServer(caller: McpCaller): McpServer {
  const server = new McpServer({
    name: "menara",
    // The instance name, as better-auth's appName and TOTP issuer use it.
    title: bootBrandName(),
    version: MENARA_VERSION,
  });
  registerReadTools(server, caller);
  registerRunTools(server, caller);
  registerWriteTools(server, caller);
  return server;
}
