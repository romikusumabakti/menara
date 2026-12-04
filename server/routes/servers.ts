import { z } from "zod";
import { one } from "@/lib/db/one";
import { serverView } from "@/lib/server-view";
import {
  serverInputSchema,
  serverUpdateSchema,
  uuidSchema,
} from "@/lib/validation";
import { sessionRouter } from "@/server/router";
import {
  getServerPreflight,
  runServerPreflight,
  suggestEntryPort,
} from "@/server/services/preflight";
import { checkServerDiskAction } from "@/server/services/server-disk";
import {
  checkKeyLoginAction,
  moveToKeyAction,
  reinstallKeyAction,
  serverAuthorizedLineAction,
  trustHostKeyAction,
} from "@/server/services/server-keys";
import {
  bulkDeleteServers,
  createServer,
  deleteServer,
  getServerById,
  getServers,
  getServerUsage,
  testServerConnection,
  updateServer,
  withProxmox,
} from "@/server/services/servers";
import { json, param, query } from "@/server/validation";

const fromSchema = z.string().trim().min(1).max(64);

// The reads return serverView (plus `proxmox`) already; create returns the
// whole row, so serverView keeps the password and the host key blobs
// on the server (edit forms send a new password or none).

// Bulk delete acts on what the servers table shows; the cap keeps a crafted
// request from naming the whole table.
const idParam = param(z.object({ id: uuidSchema }));

const serverIds = z.array(uuidSchema).max(500);

export const serversRouter = sessionRouter()
  .get("/get-servers", async (c) => c.json(await getServers()))
  .get("/get-server-by-id", query(z.object({ id: uuidSchema })), async (c) =>
    c.json((await getServerById(c.req.valid("query").id)) ?? null)
  )
  .get(
    "/get-server-usage",
    query(z.object({ serverId: uuidSchema })),
    async (c) => c.json(await getServerUsage(c.req.valid("query").serverId))
  )
  .post(
    "/create-server",
    json(z.object({ data: serverInputSchema })),
    async (c) => {
      const result = await createServer(c.req.valid("json").data);
      if (!result.success) return c.json(result);
      const data = one(await withProxmox([serverView(result.data)]), "server");
      return c.json({ ...result, data });
    }
  )
  .post(
    "/update-server",
    json(z.object({ id: uuidSchema, data: serverUpdateSchema })),
    async (c) => {
      const { id, data } = c.req.valid("json");
      return c.json(await updateServer(id, data));
    }
  )
  .post(
    "/test-server-connection",
    // Empty host/username come back as the service's translated message.
    json(
      z.object({
        input: z.object({
          host: z.string().max(255),
          username: z.string().max(255),
          password: z.string().max(1024).optional(),
          serverId: uuidSchema.optional(),
          auth: z.literal("key").optional(),
        }),
      })
    ),
    async (c) => c.json(await testServerConnection(c.req.valid("json").input))
  )
  .post("/bulk-delete-servers", json(z.object({ ids: serverIds })), async (c) =>
    c.json(await bulkDeleteServers(c.req.valid("json").ids))
  )
  .post("/delete-server", json(z.object({ id: uuidSchema })), async (c) =>
    c.json(await deleteServer(c.req.valid("json").id))
  )
  // Preflight scan and entry-port suggestion; the services check server:manage.
  .post("/:id/preflight", idParam, async (c) =>
    c.json(await runServerPreflight(c.req.valid("param").id))
  )
  .get("/:id/preflight", idParam, async (c) =>
    c.json(await getServerPreflight(c.req.valid("param").id))
  )
  .get("/:id/free-port", idParam, async (c) =>
    c.json(await suggestEntryPort(c.req.valid("param").id))
  )
  // Measure the server's disks now; the service checks server:manage or a
  // project role on an environment using the server.
  .post("/:id/check-disk", idParam, async (c) =>
    c.json(await checkServerDiskAction(c.req.valid("param").id))
  )
  // Moving to the instance SSH key; the services check server:manage. The
  // reinstall password signs in once and is never stored.
  .post("/:id/move-to-key", idParam, async (c) =>
    c.json(await moveToKeyAction(c.req.valid("param").id))
  )
  .post(
    "/:id/reinstall-key",
    idParam,
    json(z.object({ password: z.string().min(1).max(1024) })),
    async (c) =>
      c.json(
        await reinstallKeyAction(
          c.req.valid("param").id,
          c.req.valid("json").password
        )
      )
  )
  // A key installed by hand: its command, and a key-only login check that
  // records the from= its line on the host carries.
  .get(
    "/:id/authorized-line",
    idParam,
    query(z.object({ from: fromSchema })),
    async (c) =>
      c.json(
        await serverAuthorizedLineAction(
          c.req.valid("param").id,
          c.req.valid("query").from
        )
      )
  )
  .post("/:id/check-key-login", idParam, async (c) =>
    c.json(await checkKeyLoginAction(c.req.valid("param").id))
  )
  .post(
    "/:id/trust-host-key",
    idParam,
    json(z.object({ expectedFingerprint: z.string().min(1).max(100) })),
    async (c) =>
      c.json(
        await trustHostKeyAction(
          c.req.valid("param").id,
          c.req.valid("json").expectedFingerprint
        )
      )
  );
