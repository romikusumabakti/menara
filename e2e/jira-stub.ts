import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * A tiny local stand-in for a Jira Cloud site, so specs reach Jira without a
 * real one: `GET /rest/api/3/user?accountId=` answers the known accounts and
 * 404 for any other id. Nothing else is served.
 */
export type JiraStub = {
  baseUrl: string;
  /** Every request as `METHOD /path?query`, for assertions. */
  calls: string[];
  close: () => Promise<void>;
};

export async function startJiraStub(
  accounts: readonly { accountId: string; displayName: string }[]
): Promise<JiraStub> {
  const calls: string[] = [];
  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://stub");
    calls.push(`${req.method} ${url.pathname}${url.search}`);
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (req.method === "GET" && url.pathname === "/rest/api/3/user") {
      const account = accounts.find(
        (a) => a.accountId === url.searchParams.get("accountId")
      );
      if (account) return json(200, { ...account, active: true });
      return json(404, { errorMessages: ["The user does not exist"] });
    }
    json(404, { errorMessages: ["Not stubbed"] });
  });
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve())
  );
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    calls,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve()))
      ),
  };
}
