import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { MAX_CHAT_FILE_BYTES } from "@/lib/chat/file-limits";
import { uuidSchema } from "@/lib/validation";
import { badRequest } from "@/server/errors";
import { sessionRouter } from "@/server/router";
import {
  checkUpload,
  decodeFileName,
  deleteFile,
  fileTooLarge,
  readFile,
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
    // Before the limit, which reads a body of unknown length to count it.
    async (c, next) => {
      await checkUpload(c.req.valid("query").conversationId);
      await next();
    },
    bodyLimit({
      maxSize: MAX_CHAT_FILE_BYTES,
      onError: async () => {
        throw await fileTooLarge();
      },
    }),
    async (c) => {
      const { signal } = c.req.raw;
      const name = decodeFileName(c.req.header("X-File-Name"));
      const body = await c.req.arrayBuffer().catch(() => null);
      const announced = c.req.header("Content-Length");
      // The connection ended before the file did.
      if (!body || (announced && Number(announced) !== body.byteLength)) {
        badRequest("Incomplete upload");
      }
      return c.json(
        await uploadFile(
          c.req.valid("query").conversationId,
          {
            name,
            contentType: c.req.header("Content-Type") ?? "",
            bytes: Buffer.from(body),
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
