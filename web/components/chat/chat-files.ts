import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import * as React from "react";
import { MAX_CHAT_FILE_BYTES, MAX_MESSAGE_FILES } from "@/lib/chat/file-limits";
import type { ChatFile } from "@/lib/chat/types";
import { isInlineImageMime } from "@/lib/inline-image";
import {
  chatFilePreviewUrl,
  deleteChatFile,
  uploadChatFile,
} from "@/web/api/chat";
import { ApiError } from "@/web/api/client";
import { useMe } from "@/web/api/session";
import {
  currentUser,
  forgetConversation,
  isNotFound,
  learnFromRefusal,
} from "./chat-live";

// Files that no stored message carries yet. Each is in one place: the box it
// was added in, or the message it was sent with while that is on its way or
// failed. They live here and not in a component, so an upload goes on, and
// lands in its place, whatever is open. A reload forgets them, and the server
// removes what was never sent after a day.

/** Why a file was not uploaded. */
export type UploadFailure = {
  /** The server's code for the refusal; `expired`: it was, but is gone. */
  code: string | null;
  params: Record<string, string | number> | undefined;
  /** Whether uploading it again can work. */
  canRetry: boolean;
};

export type Dimensions = { width: number; height: number };

export type UnsentFile = {
  key: string;
  file: File;
  /** `waiting`: for its turn. */
  status: "waiting" | "uploading" | "ready" | "failed";
  /** 0..1 while uploading. */
  progress: number;
  /** Of an image, as soon as the browser read it; the server tells it too. */
  dimensions: Dimensions | null;
  /** As the server has it, once it is `ready`. */
  stored: ChatFile | null;
  /** Set when failed. */
  failure: UploadFailure | null;
};

type Owner = { userId: string | null; conversationId: string };
type Place = Owner & {
  files: readonly UnsentFile[];
  /** More were added than one message may carry. */
  leftOut: boolean;
};

const BOXES = "box/";
/** The box of a channel, or of a thread in it with `rootId`. */
export const boxPlace = (
  { userId, conversationId }: Owner,
  rootId: string | null
) => `${BOXES}${userId}/${conversationId}/${rootId ?? ""}`;
/** A message that is not stored yet. */
export const messagePlace = (nonce: string) => `message/${nonce}`;

/**
 * In the whole tab: the server takes six of one person, so a second tab fits
 * beside this one.
 */
const MAX_UPLOADS = 3;
/** An upload that stands still for so long has lost its connection. */
const STALLED_MS = 60_000;
/** Previews kept of one's own images; more only while they are not sent. */
const MAX_PREVIEWS = 30;

const NONE: readonly UnsentFile[] = [];
const isBusy = ({ status }: UnsentFile) =>
  status === "waiting" || status === "uploading";

/** Not one that is refused for good: it is never sent. */
const takesRoom = ({ failure }: UnsentFile) => failure?.canRetry !== false;

function failureOf(error: unknown): UploadFailure {
  if (!(error instanceof ApiError)) {
    return { code: null, params: undefined, canRetry: true };
  }
  const { status, code, params } = error;
  return {
    // A proxy refuses a large body without our code.
    code: code ?? (status === 413 ? "attachmentTooLarge" : null),
    params,
    canRetry: ![403, 404, 413].includes(status),
  };
}

/** Null for what the browser cannot show. */
async function readDimensions(file: File): Promise<Dimensions | null> {
  const url = URL.createObjectURL(file);
  try {
    // Not drawn, so only its head is decoded.
    const image = new Image();
    await new Promise((resolve, reject) => {
      image.addEventListener("load", resolve);
      image.addEventListener("error", reject);
      image.src = url;
    });
    return { width: image.naturalWidth, height: image.naturalHeight };
  } catch {
    return null;
  } finally {
    URL.revokeObjectURL(url);
  }
}

type ChatFiles = ReturnType<typeof createFiles>;
const stores = new WeakMap<QueryClient, ChatFiles>();

export function filesOf(client: QueryClient): ChatFiles {
  const known = stores.get(client);
  if (known) return known;
  const store = createFiles(client);
  stores.set(client, store);
  return store;
}

function createFiles(client: QueryClient) {
  const places = new Map<string, Place>();
  /** Files waiting for their turn, and those under way. */
  let queue: string[] = [];
  const uploads = new Map<string, AbortController>();
  /**
   * Of one's own images, by file id: the preview as it was read once, for the
   * box, the message on its way and the stored one. Each would read it again
   * and flash, as the server lets nobody keep it. Null when there is none.
   */
  const previews = new Map<string, string | null>();
  const listeners = new Set<() => void>();
  let nextKey = 0;

  const emit = () => {
    for (const listener of listeners) listener();
  };
  const isTheirs = ({ userId }: Owner) =>
    (currentUser(client)?.id ?? null) === userId;
  const find = (key: string) => {
    for (const [id, place] of places) {
      const file = place.files.find((f) => f.key === key);
      if (file) return { id, place, file };
    }
    return null;
  };

  const setFiles = (id: string, place: Place, files: readonly UnsentFile[]) => {
    if (files.length === 0 && !place.leftOut) places.delete(id);
    else places.set(id, { ...place, files });
  };
  const patch = (key: string, change: Partial<UnsentFile>) => {
    const found = find(key);
    if (!found) return;
    setFiles(
      found.id,
      found.place,
      found.place.files.map((f) => (f.key === key ? { ...f, ...change } : f))
    );
    emit();
  };

  const dropPreview = (id: string) => {
    const url = previews.get(id);
    if (url) URL.revokeObjectURL(url);
    previews.delete(id);
  };
  /** One that cannot be removed now is left to the server's daily sweep. */
  const deleteStored = (owner: Owner, { id }: ChatFile) => {
    dropPreview(id);
    if (isTheirs(owner)) deleteChatFile(id).catch(() => {});
  };
  const letGo = (owner: Owner, files: readonly UnsentFile[]) => {
    for (const { key, stored } of files) {
      queue = queue.filter((waiting) => waiting !== key);
      uploads.get(key)?.abort();
      if (stored) deleteStored(owner, stored);
    }
  };

  const readPreview = async (key: string, { id }: ChatFile) => {
    let image: Blob | null = null;
    try {
      const answer = await fetch(chatFilePreviewUrl(id), {
        headers: { Accept: "image/avif,image/webp,image/*" },
      });
      if (answer.ok) image = await answer.blob();
    } catch {
      // Shown by its address then, or as a file.
    }
    // Removed or sent meanwhile: what is shown of it has its own.
    if (find(key)?.file.stored?.id !== id) return;
    previews.set(id, image && URL.createObjectURL(image));
    // The oldest go. What shows one has it loaded, unless it is not sent yet.
    const unsent = new Set(
      [...places.values()].flatMap(({ files }) =>
        files.map(({ stored }) => stored?.id)
      )
    );
    for (const old of [...previews.keys()]) {
      if (previews.size <= MAX_PREVIEWS) break;
      if (!unsent.has(old)) dropPreview(old);
    }
    emit();
  };

  const upload = async (key: string) => {
    const found = find(key);
    if (!found) return;
    const { place, file } = found;
    // Signed out meanwhile: nothing is stored for them in another session.
    if (!isTheirs(place)) {
      return patch(key, { status: "failed", failure: failureOf(null) });
    }
    const controller = new AbortController();
    uploads.set(key, controller);
    let isStalled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const isMoving = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        isStalled = true;
        controller.abort();
      }, STALLED_MS);
    };
    isMoving();
    patch(key, { status: "uploading", progress: 0, failure: null });
    try {
      const stored = await uploadChatFile(place.conversationId, file.file, {
        signal: controller.signal,
        onProgress: (progress) => {
          isMoving();
          patch(key, { progress });
        },
      });
      // Removed just as it was stored.
      if (!find(key)) return deleteStored(place, stored);
      patch(key, { status: "ready", stored });
      if (isInlineImageMime(stored.contentType)) void readPreview(key, stored);
    } catch (error) {
      if (controller.signal.aborted && !isStalled) return;
      patch(key, { status: "failed", failure: failureOf(error) });
      learnFromRefusal(client, error);
      if (isNotFound(error)) forgetConversation(client, place.conversationId);
    } finally {
      clearTimeout(timer);
      uploads.delete(key);
      startNext();
    }
  };
  const startNext = () => {
    while (uploads.size < MAX_UPLOADS) {
      const key = queue.shift();
      if (!key) return;
      void upload(key);
    }
  };

  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    /** Whether some of them wait or upload. */
    isBusy: (id: string) => places.get(id)?.files.some(isBusy) ?? false,
    /** Whether any box holds one that can still be sent. */
    isInBox: () =>
      [...places].some(
        ([id, { files }]) => id.startsWith(BOXES) && files.some(takesRoom)
      ),
    read: (id: string): readonly UnsentFile[] => places.get(id)?.files ?? NONE,
    isOverfull: (id: string): boolean => {
      const place = places.get(id);
      return (
        !!place &&
        (place.leftOut ||
          place.files.filter(takesRoom).length > MAX_MESSAGE_FILES)
      );
    },
    /** Undefined until it is known, null when there is none. */
    preview: (id: string) => previews.get(id),

    add(id: string, owner: Owner, list: readonly File[]) {
      if (list.length === 0) return;
      const place = places.get(id) ?? { ...owner, files: NONE, leftOut: false };
      const taken = place.files.filter(takesRoom);
      const room = Math.max(0, MAX_MESSAGE_FILES - taken.length);
      const added = list.slice(0, room).map((file): UnsentFile => {
        const isTooLarge = file.size > MAX_CHAT_FILE_BYTES;
        return {
          key: `f${++nextKey}`,
          file,
          status: isTooLarge ? "failed" : "waiting",
          progress: 0,
          dimensions: null,
          stored: null,
          failure: isTooLarge
            ? {
                code: "attachmentTooLarge",
                params: undefined,
                canRetry: false,
              }
            : null,
        };
      });
      setFiles(id, { ...place, leftOut: list.length > room }, [
        ...place.files,
        ...added,
      ]);
      emit();
      for (const { key, file } of added.filter(isBusy)) {
        if (!isInlineImageMime(file.type)) continue;
        void readDimensions(file).then(
          (dimensions) => dimensions && patch(key, { dimensions })
        );
      }
      queue.push(...added.filter(isBusy).map((f) => f.key));
      startNext();
    },

    remove(id: string, key: string) {
      const place = places.get(id);
      const file = place?.files.find((f) => f.key === key);
      if (!(place && file)) return;
      setFiles(
        id,
        { ...place, leftOut: false },
        place.files.filter((f) => f !== file)
      );
      emit();
      letGo(place, [file]);
    },

    /** Uploads what failed again: this file, or all of the place. */
    retry(id: string, key?: string) {
      const keys = (places.get(id)?.files ?? NONE)
        .filter((f) => f.failure?.canRetry && (!key || f.key === key))
        .map((f) => f.key);
      for (const again of keys) {
        patch(again, { status: "waiting", progress: 0, failure: null });
      }
      queue.push(...keys);
      startNext();
    },

    /** Takes all files of a place to another one, before those it has. */
    move(from: string, to: string) {
      const place = places.get(from);
      if (!place) return;
      const there = places.get(to)?.files ?? NONE;
      places.delete(from);
      setFiles(to, { ...place, leftOut: false }, [...place.files, ...there]);
      emit();
    },

    /** Resolves once nothing of the place waits or uploads any more. */
    async settled(id: string): Promise<void> {
      const isDone = () => !this.isBusy(id);
      if (isDone()) return;
      await new Promise<void>((resolve) => {
        const look = () => {
          if (!isDone()) return;
          listeners.delete(look);
          resolve();
        };
        listeners.add(look);
      });
    },

    /**
     * The server has not got one of them any more, and does not say which:
     * all are to be uploaded again.
     */
    expire(id: string) {
      const place = places.get(id);
      if (!place) return;
      for (const { stored } of place.files) {
        if (stored) deleteStored(place, stored);
      }
      const failure = { code: "expired", params: undefined, canRetry: true };
      setFiles(
        id,
        place,
        place.files.map((f) => ({
          ...f,
          status: "failed",
          stored: null,
          failure,
        }))
      );
      emit();
    },

    /**
     * Its files are a stored message's now. Tells nobody: what showed them
     * here is on its way out, and must not go without them before.
     */
    release(id: string) {
      places.delete(id);
    },

    /** Removes the files of a place, also from the server. */
    drop(id: string) {
      const place = places.get(id);
      if (!place) return;
      places.delete(id);
      emit();
      letGo(place, place.files);
    },

    /** At sign-out, when the session to delete them with is gone. */
    forget() {
      places.clear();
      queue = [];
      // All of them, also those no place has any more.
      for (const upload of uploads.values()) upload.abort();
      for (const id of [...previews.keys()]) dropPreview(id);
      emit();
    },
  };
}

/**
 * The box of a channel, or of a thread in it with `rootId`, without what is in
 * it: whoever only adds need not render for every step of an upload.
 */
export function useFileBox(conversationId: string, rootId?: string) {
  const store = filesOf(useQueryClient());
  const userId = useMe()?.user.id ?? null;
  const place = boxPlace({ userId, conversationId }, rootId ?? null);
  return React.useMemo(
    () => ({
      store,
      place,
      add: (list: readonly File[]) =>
        store.add(place, { userId, conversationId }, list),
      isEmpty: () => store.read(place).length === 0,
    }),
    [store, place, userId, conversationId]
  );
}

/** The files in that box. */
export function useBoxFiles(conversationId: string, rootId?: string) {
  const { store, place, add } = useFileBox(conversationId, rootId);
  const files = React.useSyncExternalStore(store.subscribe, () =>
    store.read(place)
  );
  const isOverfull = React.useSyncExternalStore(store.subscribe, () =>
    store.isOverfull(place)
  );
  const remove = (key: string) => store.remove(place, key);
  const retry = (key: string) => store.retry(place, key);
  return { files, isOverfull, add, remove, retry };
}

/** The files of a message that is on its way or was not sent. */
export function useMessageFiles(nonce: string): readonly UnsentFile[] {
  const store = filesOf(useQueryClient());
  return React.useSyncExternalStore(store.subscribe, () =>
    store.read(messagePlace(nonce))
  );
}

/** The preview of one's own image, as `preview` of the store gives it. */
export function useOwnPreview(fileId: string): string | null | undefined {
  const store = filesOf(useQueryClient());
  return React.useSyncExternalStore(store.subscribe, () =>
    store.preview(fileId)
  );
}
