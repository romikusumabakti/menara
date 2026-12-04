import { z } from "zod";
import { uuidSchema } from "@/lib/validation";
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
import { json, param } from "@/server/validation";

const idParam = param(z.object({ id: uuidSchema }));

/** Proxmox connections and "Sync now". Each service function checks server:manage. */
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
  .post("/sync", async (c) => c.json(await syncNow()));
