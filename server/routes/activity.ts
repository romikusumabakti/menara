import { z } from "zod";
import { ACTIVITY_AREAS } from "@/lib/activity-areas";
import { sessionRouter } from "@/server/router";
import { listActivityPage } from "@/server/services/activity";
import { query } from "@/server/validation";

const day = z.iso.date();

export const activityRouter = sessionRouter().get(
  "/list-activity",
  // One page of the feed; `cursor` is the previous page's `nextCursor`.
  query(
    z.object({
      cursor: z.string().max(200).optional(),
      actor: z.uuid().optional(),
      area: z.enum(ACTIVITY_AREAS).optional(),
      from: day.optional(),
      to: day.optional(),
      limit: z.coerce.number().int().min(1).max(100).optional(),
    })
  ),
  async (c) => {
    const { actor, ...rest } = c.req.valid("query");
    return c.json(await listActivityPage({ ...rest, actorId: actor }));
  }
);
