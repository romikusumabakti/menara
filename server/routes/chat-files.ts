import { z } from "zod";
import { uuidSchema } from "@/lib/validation";
import { sessionRouter } from "@/server/router";
import {
  decodeFileName,
  deleteFile,
  readFile,
  readUpload,
  receiveUpload,
  uploadFile,
} from "@/server/services/chat-files";
import { query } from "@/server/validation";

/** Files of team chat; the messages that carry them are in chat.ts. */
export const chatFilesRouter = sessionRouter()
  /**
   * One file, as the raw body, for a message being written. Its type is the
   * Content-Type, its name the percent-encoded header `X-File-Name`: not in
   * the address, which proxies write into their logs.
   */
  .post(
    "/",
    query(z.object({ conversationId: uuidSchema })),
    (c, next) => receiveUpload(c.req.valid("query").conversationId, next),
    async (c) => {
      const { signal } = c.req.raw;
      const name = decodeFileName(c.req.header("X-File-Name"));
      const bytes = await readUpload(c.req.raw);
      return c.json(
        await uploadFile(
          c.req.valid("query").conversationId,
          {
            name,
            contentType: c.req.header("Content-Type") ?? "",
            bytes,
          },
          () => signal.aborted
        )
      );
    }
  )
  /** The file as a download, or with `preview=1` its image to show in place. */
  .get("/:id", query(z.object({ preview: z.literal("1").optional() })), (c) =>
    readFile(c.req.param("id"), {
      asPreview: c.req.valid("query").preview === "1",
      accept: c.req.header("Accept") ?? "image/*",
    })
  )
  .delete("/:id", async (c) => c.json(await deleteFile(c.req.param("id"))));
