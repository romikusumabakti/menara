import { z } from "zod";
import {
  decideApproval,
  decideApprovals,
  getApprovalFor,
  listPendingApprovals,
  listRelatedApprovals,
  revokeApproval,
} from "@/lib/approvals/decide";
import { requireSession } from "@/lib/auth-session";
import { uuidSchema } from "@/lib/validation";
import { sessionRouter } from "@/server/router";
import { json, param } from "@/server/validation";

// The person's approvals of agent calls (lib/approvals): the pending list,
// one approval with its agent context's other pending calls, the decision
// (of one, or of several calls of one agent context at once), and revoking
// an active strong-read grant. Session only, so an agent (an OAuth
// bearer token or the Assistant worker) can never decide one; the app's
// CSRF guard covers the POST.

const idParam = param(z.object({ id: uuidSchema }));

const MAX_BATCH = 50;

const decisionSchema = z.enum(["approve", "deny"]);

const batchDecision = z.object({
  ids: z
    .array(uuidSchema)
    .min(1)
    .max(MAX_BATCH)
    .refine((ids) => new Set(ids).size === ids.length, {
      message: "Duplicate ids",
    }),
  decision: decisionSchema,
});

export const approvalsRouter = sessionRouter()
  .get("/", async (c) =>
    c.json(await listPendingApprovals(await requireSession()))
  )
  // Before the `/:id` routes, so `decide` is never read as an id.
  .post("/decide", json(batchDecision), async (c) => {
    const { ids, decision } = c.req.valid("json");
    return c.json(await decideApprovals(await requireSession(), ids, decision));
  })
  .get("/:id", idParam, async (c) =>
    c.json(
      await getApprovalFor(await requireSession(), c.req.valid("param").id)
    )
  )
  .get("/:id/related", idParam, async (c) =>
    c.json(
      await listRelatedApprovals(
        await requireSession(),
        c.req.valid("param").id
      )
    )
  )
  .post(
    "/:id/decide",
    idParam,
    json(z.object({ decision: decisionSchema })),
    async (c) =>
      c.json(
        await decideApproval(
          await requireSession(),
          c.req.valid("param").id,
          c.req.valid("json").decision
        )
      )
  )
  .post("/:id/revoke", idParam, async (c) =>
    c.json(
      await revokeApproval(await requireSession(), c.req.valid("param").id)
    )
  );
