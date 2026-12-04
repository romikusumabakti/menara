import { z } from "zod";
import { one } from "@/lib/db/one";
import { serverView } from "@/lib/server-view";
import { serverInputSchema, uuidSchema } from "@/lib/validation";
import { sessionRouter } from "@/server/router";
import {
  createConnection,
  createConnectionSchema,
  deleteConnection,
  listConnections,
  previewConnection,
  previewConnectionSchema,
  syncNow,
  testConnection,
  trustCertificate,
  trustCertificateSchema,
  updateConnection,
  updateConnectionSchema,
} from "@/server/services/proxmox-connections";
import {
  adoptDefaults,
  adoptGuest,
  hideGuest,
  linkServer,
  linkSuggestions,
  listDiscovered,
  listDiscoveredSchema,
  unhideGuest,
  unlinkServer,
  updateServerAddressFromGuest,
} from "@/server/services/proxmox-discovery";
import { withProxmox } from "@/server/services/servers";
import { json, param, query } from "@/server/validation";

const idParam = param(z.object({ id: uuidSchema }));

/**
 * Proxmox connections, "Sync now", the discovered guests, adopt, and server
 * links. Each service function checks server:manage.
 */
export const proxmoxRouter = sessionRouter()
  .get("/connections", async (c) => c.json(await listConnections()))
  .post("/connections", json(createConnectionSchema), async (c) =>
    c.json(await createConnection(c.req.valid("json")))
  )
  .post("/connections/preview", json(previewConnectionSchema), async (c) =>
    c.json(await previewConnection(c.req.valid("json")))
  )
  .patch("/connections/:id", idParam, json(updateConnectionSchema), async (c) =>
    c.json(await updateConnection(c.req.valid("param").id, c.req.valid("json")))
  )
  .delete("/connections/:id", idParam, async (c) =>
    c.json(await deleteConnection(c.req.valid("param").id))
  )
  .post("/connections/:id/test", idParam, async (c) =>
    c.json(await testConnection(c.req.valid("param").id))
  )
  .post(
    "/connections/:id/trust-certificate",
    idParam,
    json(trustCertificateSchema),
    async (c) =>
      c.json(
        await trustCertificate(c.req.valid("param").id, c.req.valid("json"))
      )
  )
  .post("/sync", async (c) => c.json(await syncNow()))
  .get("/discovered", query(listDiscoveredSchema), async (c) =>
    c.json(await listDiscovered(c.req.valid("query")))
  )
  .post("/guests/:id/hide", idParam, async (c) =>
    c.json(await hideGuest(c.req.valid("param").id))
  )
  .post("/guests/:id/unhide", idParam, async (c) =>
    c.json(await unhideGuest(c.req.valid("param").id))
  )
  .get("/guests/:id/adopt-defaults", idParam, async (c) =>
    c.json(await adoptDefaults(c.req.valid("param").id))
  )
  // Like create-server: the whole row stays on the server, the browser gets
  // serverView plus `proxmox`.
  .post(
    "/guests/:id/adopt",
    idParam,
    json(z.object({ data: serverInputSchema })),
    async (c) => {
      const result = await adoptGuest(
        c.req.valid("param").id,
        c.req.valid("json").data
      );
      if (!result.success) return c.json(result);
      const data = one(await withProxmox([serverView(result.data)]), "server");
      return c.json({ ...result, data });
    }
  )
  .get(
    "/suggestions",
    query(z.object({ serverId: uuidSchema.optional() })),
    async (c) => c.json(await linkSuggestions(c.req.valid("query").serverId))
  )
  .post(
    "/servers/:id/link",
    idParam,
    json(z.object({ guestId: uuidSchema })),
    async (c) =>
      c.json(
        await linkServer(c.req.valid("param").id, c.req.valid("json").guestId)
      )
  )
  .post("/servers/:id/unlink", idParam, async (c) =>
    c.json(await unlinkServer(c.req.valid("param").id))
  )
  .post("/servers/:id/update-address", idParam, async (c) =>
    c.json(await updateServerAddressFromGuest(c.req.valid("param").id))
  );
