import { z } from "zod";
import {
  decideApproval,
  getApprovalFor,
  listPendingApprovals,
} from "@/lib/approvals/decide";
import { requireSession } from "@/lib/auth-session";
import { uuidSchema } from "@/lib/validation";
import { sessionRouter } from "@/server/router";
import { json, param } from "@/server/validation";

// The person's approvals of agent calls (lib/approvals): the pending list,
// one approval, and the decision. Session only, so an agent (an OAuth
// bearer token or the Assistant worker) can never decide one; the app's
// CSRF guard covers the POST.

const idParam = param(z.object({ id: uuidSchema }));

export const approvalsRouter = sessionRouter()
  .get("/", async (c) =>
    c.json(await listPendingApprovals(await requireSession()))
  )
  .get("/:id", idParam, async (c) =>
    c.json(
      await getApprovalFor(await requireSession(), c.req.valid("param").id)
    )
  )
  .post(
    "/:id/decide",
    idParam,
    json(z.object({ decision: z.enum(["approve", "deny"]) })),
    async (c) =>
      c.json(
        await decideApproval(
          await requireSession(),
          c.req.valid("param").id,
          c.req.valid("json").decision
        )
      )
  );
