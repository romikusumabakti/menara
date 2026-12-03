/** One filesystem mount measured on a server, with the paths that live on it. */
export type ServerDiskMount = {
  mount: string;
  paths: string[];
  totalBytes: number;
  freeBytes: number;
  checkedAt: string;
};

/** Last disk check of a server (stored in `servers.disk`). */
export type ServerDisk = {
  checkedAt: string;
  status: "ok" | "warning" | "critical" | "unknown";
  mounts: ServerDiskMount[];
  error?: string;
};

/** A run failure with a stable code; wording lives in the i18n catalog. */
export type CodedRunError = {
  message: string;
  code: string;
  params?: Record<string, unknown>;
};
