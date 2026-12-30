import * as React from "react";
import type { QuestionContextInput } from "@/lib/assistant/context";
import {
  claimedKind,
  MAX_UPLOADS_PER_QUESTION,
  MiB,
  uploadLimit,
} from "@/lib/assistant/upload-types";
import { deleteUpload, uploadFile } from "@/web/api/assistant";
import { useMe } from "@/web/api/session";
import type { PickedAttachment } from "./attachment-picker";
import { contextOfPlace, type PageSubject } from "./page-subject";

/**
 * Unsent question boxes, one draft per chat (or "new"), kept in memory for
 * the tab's session and for one signed-in user at a time. Uploads live here
 * rather than in a component so one started for a chat still lands in that
 * chat's draft after the open chat changes.
 */

export type PendingFile = {
  key: string;
  name: string;
  size: number;
  image: boolean;
  status: "uploading" | "ready" | "failed";
  /** 0..1 while uploading. */
  progress: number;
  /** The upload's id once stored. */
  id?: string;
  error?: string;
};

export type ComposerDraft = {
  text: string;
  attachments: PickedAttachment[];
  files: PendingFile[];
  notice: string | null;
  /** null: not chosen yet (useAssistantChat seeds it). */
  context: QuestionContextInput | null;
  /**
   * `context` was chosen for this question (chip, `@`, a suggestion, a link),
   * so it stays when the label or the page beside the box says otherwise.
   */
  contextPicked: boolean;
  /**
   * What was on screen, carried from beside a page to the full view of the
   * chat ("Open full page"), for one question. A page's own label is never
   * kept here: Home shows New chat's draft too.
   */
  subject: PageSubject | null;
  /**
   * It is being sent. Here, not in a box: any box that shows the draft waits
   * for it, also one opened after the box it was sent from is gone.
   */
  sending: boolean;
  /** Why the last send was refused, until the next one. */
  error: string | null;
  /** New chat's: the chat made for a first question whose send then failed. */
  created: { id: string; temporary: boolean } | null;
};

export const EMPTY_DRAFT: ComposerDraft = {
  text: "",
  attachments: [],
  files: [],
  notice: null,
  context: null,
  contextPicked: false,
  subject: null,
  sending: false,
  error: null,
  created: null,
};

/** The chip a draft asks for by itself: a pick, its label's place, its chip. */
export function draftContext(
  draft: ComposerDraft
): QuestionContextInput | null {
  if (draft.contextPicked && draft.context) return draft.context;
  return contextOfPlace(draft.subject) ?? draft.context;
}

/** A conversation id or NEW_CHAT. */
export type DraftKey = string;
export const NEW_CHAT = "new";

/** Translated words the store cannot get itself (it calls no hooks). */
export type UploadMessages = {
  tooMany: string;
  unsupported: string;
  tooLarge: (limitMb: number) => string;
  failed: (error: unknown) => string;
};

type Listener = () => void;

function createDrafts() {
  let userId: string | null = null;
  let session = {};
  let drafts = new Map<DraftKey, ComposerDraft>();
  /** In-flight uploads: file key -> its controller. */
  const controllers = new Map<string, AbortController>();
  const listeners = new Set<Listener>();
  let nextFileKey = 0;

  const emit = () => {
    for (const listener of listeners) listener();
  };

  const get = (key: DraftKey): ComposerDraft => drafts.get(key) ?? EMPTY_DRAFT;

  const update = (
    key: DraftKey,
    change: (draft: ComposerDraft) => ComposerDraft
  ) => {
    const prev = get(key);
    const next = change(prev);
    if (next === prev) return;
    drafts = new Map(drafts).set(key, next);
    emit();
  };

  /** Patches a file only while its draft still holds it. */
  const patchFile = (
    key: DraftKey,
    fileKey: string,
    change: Partial<PendingFile>
  ) => {
    if (!get(key).files.some((f) => f.key === fileKey)) return;
    update(key, (d) => ({
      ...d,
      files: d.files.map((f) => (f.key === fileKey ? { ...f, ...change } : f)),
    }));
  };

  const abortFiles = (files: readonly PendingFile[]) => {
    for (const f of files) {
      controllers.get(f.key)?.abort();
      controllers.delete(f.key);
    }
  };

  const start = (
    key: DraftKey,
    fileKey: string,
    file: File,
    messages: UploadMessages
  ) => {
    const controller = new AbortController();
    controllers.set(fileKey, controller);
    uploadFile(file, {
      signal: controller.signal,
      onProgress: (progress) => patchFile(key, fileKey, { progress }),
    })
      .then((uploaded) => {
        if (controller.signal.aborted) return;
        patchFile(key, fileKey, {
          status: "ready",
          progress: 1,
          id: uploaded.id,
        });
      })
      .catch((error: unknown) => {
        if ((error as Error)?.name === "AbortError") return;
        patchFile(key, fileKey, {
          status: "failed",
          error: messages.failed(error),
        });
      })
      .finally(() => {
        if (controllers.get(fileKey) === controller) {
          controllers.delete(fileKey);
        }
      });
  };

  const startSession = () => {
    for (const draft of drafts.values()) abortFiles(draft.files);
    session = {};
    drafts = new Map();
    emit();
  };

  return {
    /**
     * Drops every draft (aborting uploads) when another user signs in. Called
     * from an effect (`useDraftUser`), never during render.
     */
    forUser(id: string) {
      if (userId === id) return;
      userId = id;
      startSession();
    },
    /** Drops every draft at sign-out, also if the same user signs in next. */
    signedOut: startSession,
    /**
     * Changes when the drafts were dropped for a sign-out or another user:
     * what a request sent before that brings is not for this store any more.
     */
    session(): object {
      return session;
    },
    /** `id` is no longer the chat to send New chat's question into. */
    forgetCreated(id: string) {
      update(NEW_CHAT, (d) =>
        d.created?.id === id ? { ...d, created: null } : d
      );
    },
    /** The draft as `id` may see it: empty unless `id` is the store's user. */
    read(id: string, key: DraftKey): ComposerDraft {
      return userId === id ? get(key) : EMPTY_DRAFT;
    },
    get,
    update,
    /**
     * After a send: resets the WHOLE draft (text, chip, files) without
     * deleting uploads, which now belong to the question. Not the same as
     * `useFileUploads().clear`, which empties only the files and notice.
     */
    clear(key: DraftKey) {
      if (!drafts.has(key)) return;
      update(key, () => EMPTY_DRAFT);
    },
    /** In every draft, a chip picked by hand gives way to the page again. */
    releasePicks() {
      const picked = [...drafts].filter(([, d]) => d.contextPicked);
      if (picked.length === 0) return;
      drafts = new Map(drafts);
      for (const [key, d] of picked) {
        drafts.set(key, { ...d, contextPicked: false });
      }
      emit();
    },
    /** The chat is gone: abort its uploads, delete the stored ones. */
    drop(key: DraftKey) {
      const draft = drafts.get(key);
      if (!draft) return;
      abortFiles(draft.files);
      for (const f of draft.files) {
        if (f.id) deleteUpload(f.id).catch(() => {});
      }
      drafts = new Map(drafts);
      drafts.delete(key);
      emit();
    },
    addFiles(key: DraftKey, list: readonly File[], messages: UploadMessages) {
      if (list.length === 0) return;
      const room =
        MAX_UPLOADS_PER_QUESTION -
        get(key).files.filter((f) => f.status !== "failed").length;
      const taken = list.slice(0, Math.max(0, room));
      const added: PendingFile[] = [];
      const uploads: Array<[string, File]> = [];
      for (const file of taken) {
        const fileKey = `f${++nextFileKey}`;
        const kind = claimedKind(file.name);
        const base = {
          key: fileKey,
          name: file.name,
          size: file.size,
          image: kind === "image",
          progress: 0,
        };
        // The server's checks, done here first so a refused file is not
        // sent at all; the server decides by the bytes.
        if (!kind) {
          added.push({
            ...base,
            status: "failed",
            error: messages.unsupported,
          });
        } else if (file.size > uploadLimit(kind)) {
          added.push({
            ...base,
            status: "failed",
            error: messages.tooLarge(Math.round(uploadLimit(kind) / MiB)),
          });
        } else {
          added.push({ ...base, status: "uploading" });
          uploads.push([fileKey, file]);
        }
      }
      update(key, (d) => ({
        ...d,
        notice: taken.length < list.length ? messages.tooMany : null,
        files: [...d.files, ...added],
      }));
      // After the chips exist, so their first progress has one to update.
      for (const [fileKey, file] of uploads)
        start(key, fileKey, file, messages);
    },
    removeFile(key: DraftKey, fileKey: string) {
      const file = get(key).files.find((f) => f.key === fileKey);
      if (!file) return;
      abortFiles([file]);
      // Unsent, so the server removes it; one that cannot be removed now is
      // left to the daily prune.
      if (file.id) deleteUpload(file.id).catch(() => {});
      update(key, (d) => ({
        ...d,
        notice: null,
        files: d.files.filter((f) => f.key !== fileKey),
      }));
    },
    subscribe(listener: Listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    resetForTests() {
      abortFiles([...drafts.values()].flatMap((d) => d.files));
      for (const c of controllers.values()) c.abort();
      controllers.clear();
      drafts = new Map();
      userId = null;
      nextFileKey = 0;
      listeners.clear();
    },
  };
}

export const composerDrafts = createDrafts();

/**
 * The signed-in user's id (null until the session is cached) and the one
 * effect that makes them the store's owner, dropping the previous user's
 * drafts. Reads for any other id stay empty until it has run, so render
 * stays pure. Inside the app shell the session is cached, so it never suspends.
 */
export function useDraftUser(): string | null {
  const id = useMe()?.user.id ?? null;
  React.useEffect(() => {
    if (id) composerDrafts.forUser(id);
  }, [id]);
  return id;
}

export function useComposerDraft(
  userId: string | null,
  key: DraftKey
): [ComposerDraft, (change: (draft: ComposerDraft) => ComposerDraft) => void] {
  const draft = React.useSyncExternalStore(
    composerDrafts.subscribe,
    () => (userId ? composerDrafts.read(userId, key) : EMPTY_DRAFT),
    () => EMPTY_DRAFT
  );
  const change = React.useCallback(
    (fn: (draft: ComposerDraft) => ComposerDraft) => {
      if (userId) composerDrafts.update(key, fn);
    },
    [userId, key]
  );
  return [draft, change];
}
