import {
  type AccessScope,
  accessScopeForUser,
  accessScopeFromSession,
} from "@/lib/access-scope";
import { shortFilename } from "@/lib/assistant/upload-types";
import { auth } from "@/lib/auth";
import {
  isOwnSession,
  type OpenConversation,
  openConversation,
  openFile,
} from "@/lib/chat/access";
import { MAX_MESSAGE_FILES } from "@/lib/chat/file-limits";
import {
  chatFileKey,
  clearFiles,
  countUnsentFiles,
  discardFile,
  insertFile,
  isStillUnsent,
  toChatFile,
} from "@/lib/chat/files";
import type { ChatFile } from "@/lib/chat/types";
import { attachmentDisposition } from "@/lib/content-disposition";
import type { ChatFileRow } from "@/lib/db/schema";
import { sniffImage } from "@/lib/image-sniff";
import { imgproxyUrl } from "@/lib/imgproxy";
import { isInlineImageMime, safeMediaType } from "@/lib/inline-image";
import { consumeMinuteQuota } from "@/lib/rate-limit";
import { getObject, putObject } from "@/lib/storage";
import { isObjectMissing } from "@/lib/storage-errors";
import { getRequestHeaders } from "@/server/context";
import { badRequest, notFound, unauthorized } from "@/server/errors";
import {
  refusal,
  refuseWhenAlone,
  refuseWhileActingAs,
} from "@/server/services/chat";

// Files of team chat. One is uploaded while its message is written, belongs to
// its uploader until send-message names it, and from then on opens with the
// message (lib/chat/access#openFile). What becomes of its object is in
// lib/chat/files.

/**
 * Unsent files one person may hold: a few messages' worth, so that closed tabs
 * do not block new ones before the daily sweep.
 */
export const MAX_UNSENT_FILES = MAX_MESSAGE_FILES * 3;

const UPLOADS_PER_MINUTE = 60;

/** Files of one person in memory at once, each up to MAX_CHAT_FILE_BYTES. */
const MAX_UPLOADS_AT_ONCE = 6;
const uploadsOf = new Map<string, number>();

const tooManyFiles = () =>
  refusal("chatTooManyFiles", { max: MAX_UNSENT_FILES });

/** Who may upload into the conversation now. */
async function openForUpload(
  scope: AccessScope,
  conversationId: string
): Promise<OpenConversation> {
  const conversation = await openConversation(scope, conversationId);
  await refuseWhenAlone(scope, conversation);
  return conversation;
}

/**
 * Runs `receive`, which reads the body and answers, after every check that
 * needs no body: a refused upload is not read.
 */
export async function receiveUpload(
  conversationId: string,
  receive: () => Promise<void>
): Promise<void> {
  const scope = await accessScopeFromSession();
  await refuseWhileActingAs(() => openConversation(scope, conversationId));
  await openForUpload(scope, conversationId);
  const { userId } = scope;
  if ((await countUnsentFiles(userId)) >= MAX_UNSENT_FILES) {
    throw await tooManyFiles();
  }
  const quota = await consumeMinuteQuota(
    `chat:upload:${userId}`,
    UPLOADS_PER_MINUTE
  );
  if (!quota.ok) {
    throw await refusal("chatUploadRateLimited", {
      retryAfterSeconds: quota.retryAfterSeconds,
    });
  }
  const running = uploadsOf.get(userId) ?? 0;
  if (running >= MAX_UPLOADS_AT_ONCE) {
    throw await refusal("chatTooManyUploads", { max: MAX_UPLOADS_AT_ONCE });
  }
  uploadsOf.set(userId, running + 1);
  try {
    await receive();
  } finally {
    const left = (uploadsOf.get(userId) ?? 1) - 1;
    if (left > 0) uploadsOf.set(userId, left);
    else uploadsOf.delete(userId);
  }
}

/**
 * The caller's scope as it is now. accessScopeFromSession keeps what it read
 * when the request began, and the body may have taken minutes since.
 */
async function currentScope(): Promise<AccessScope> {
  const session = await auth.api.getSession({ headers: getRequestHeaders() });
  if (!session) unauthorized();
  return {
    ...(await accessScopeForUser(session.user.id)),
    isActingAs: Boolean(session.session.impersonatedBy),
  };
}

export const fileTooLarge = () => refusal("attachmentTooLarge");

// What ends a line or turns the writing direction, to pass a name off as
// another ("gpj.exe" read backwards). Every script and emoji stays.
const CONTROLS = /[\p{Cc}\u2028\u2029]+/gu;
const DIRECTIONS = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

/** The name as it is stored and shown. */
export function chatFileName(raw: string): string {
  const clean = (raw.toWellFormed().split(/[\\/]/).pop() ?? "")
    .replace(CONTROLS, " ")
    .replace(DIRECTIONS, "")
    .replace(/\s+/g, " ")
    .trim();
  return shortFilename(clean || "file");
}

/** An image type says so only when the bytes do: the preview relies on it. */
function contentTypeOf(bytes: Buffer, claimed: string): string {
  const image = sniffImage(bytes);
  if (image) return image.mime;
  const type = safeMediaType(claimed);
  return isInlineImageMime(type) ? "application/octet-stream" : type;
}

/** As the image is shown, turned the way its EXIF data says. */
async function imageSize(
  bytes: Buffer
): Promise<{ width: number; height: number } | null> {
  try {
    const { width, height } = await new Bun.Image(bytes).metadata();
    return { width, height };
  } catch {
    return null;
  }
}

/**
 * Stores a file for the message its uploader is writing in the conversation.
 * The row comes first, so that an upload which dies half way is still found by
 * the sweep; its id is told to nobody before the object is stored. `aborted`:
 * the browser is gone, and nobody will ever name this file.
 */
export async function uploadFile(
  conversationId: string,
  input: { name: string; contentType: string; bytes: Buffer },
  aborted: () => boolean
): Promise<ChatFile> {
  const scope = await currentScope();
  const conversation = await openForUpload(scope, conversationId);
  const { bytes } = input;
  const contentType = contentTypeOf(bytes, input.contentType);
  const size = isInlineImageMime(contentType) ? await imageSize(bytes) : null;
  const row = await insertFile(
    {
      conversationId: conversation.id,
      uploaderId: scope.userId,
      name: chatFileName(input.name),
      contentType,
      size: bytes.byteLength,
      ...size,
    },
    MAX_UNSENT_FILES
  );
  if (row === "gone") notFound();
  if (row === "tooMany") throw await tooManyFiles();
  const giveUp = async () => {
    await discardFile(row.id);
    void clearFiles([row.id]);
  };
  try {
    await putObject(chatFileKey(row.id), bytes, contentType);
  } catch (error) {
    console.error(
      "[chat] upload to storage failed:",
      error instanceof Error ? error.name : "unknown error"
    );
    await giveUp();
    throw await refusal("attachmentUploadFailed");
  }
  // The conversation may have gone meanwhile, and the sweep may have removed
  // the row before there was an object.
  if (aborted() || !(await isStillUnsent(row.id))) {
    await giveUp();
    notFound();
  }
  return toChatFile(row);
}

/** Removes one's own file that no message carries yet. */
export async function deleteFile(id: string): Promise<{ success: true }> {
  const scope = await accessScopeFromSession();
  const open = async () => {
    const opened = await openFile(scope, id);
    if (opened.file.messageId) notFound();
    return opened;
  };
  await refuseWhileActingAs(open);
  const { file } = await open();
  if (!(await discardFile(file.id))) notFound();
  void clearFiles([file.id]);
  return { success: true };
}

/** For this reader, now: the access is asked again on every request. */
const GUARDED = {
  "X-Content-Type-Options": "nosniff",
  "Content-Security-Policy": "sandbox",
  "Cache-Control": "private, no-store",
};

async function unavailable(id: string, error: unknown) {
  console.error(
    `[chat] could not read file ${id}:`,
    error instanceof Error ? error.name : error
  );
  return refusal("attachmentUnavailable");
}

/** The file as a download: whatever it holds never runs on our origin. */
async function download({ id, name, contentType }: ChatFileRow) {
  let object: Awaited<ReturnType<typeof getObject>>;
  try {
    object = await getObject(chatFileKey(id));
  } catch (error) {
    if (isObjectMissing(error)) notFound();
    throw await unavailable(id, error);
  }
  return new Response(object.body, {
    headers: {
      ...GUARDED,
      "Content-Type": contentType,
      "Content-Disposition": attachmentDisposition(name),
      ...(object.contentLength !== undefined && {
        "Content-Length": String(object.contentLength),
      }),
    },
  });
}

/** A raster image drawn anew by imgproxy, to show in place. */
async function preview({ id, contentType }: ChatFileRow, accept: string) {
  if (!isInlineImageMime(contentType)) notFound();
  let image: Response;
  try {
    image = await fetch(imgproxyUrl(chatFileKey(id)), {
      headers: { Accept: accept },
    });
  } catch (error) {
    throw await unavailable(id, error);
  }
  const type = image.headers.get("content-type") ?? "";
  if (!(image.ok && image.body && isInlineImageMime(type))) {
    await image.body?.cancel();
    throw await unavailable(id, `imgproxy answered ${image.status}`);
  }
  return new Response(image.body, {
    headers: {
      ...GUARDED,
      "Content-Type": type,
      "Content-Disposition": "inline",
    },
  });
}

export async function readFile(
  id: string,
  { asPreview, accept }: { asPreview: boolean; accept: string }
): Promise<Response> {
  const scope = await accessScopeFromSession();
  const { file } = await openFile(scope, id);
  // Not sent yet, it is not even for an administrator acting as its uploader.
  if (!(file.messageId || isOwnSession(scope))) notFound();
  return asPreview ? preview(file, accept) : download(file);
}

/** The name from its header, where it is percent-encoded. */
export function decodeFileName(header: string | undefined): string {
  try {
    return decodeURIComponent(header ?? "");
  } catch {
    badRequest("Invalid file name");
  }
}
