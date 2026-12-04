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
  /**
   * The last known (never `unknown`) status admins/infra were told about,
   * kept by updateServerDisk; absent until the first known status.
   */
  notifiedStatus?: "ok" | "warning" | "critical";
};

/** A run failure with a stable code; wording lives in the i18n catalog. */
export type CodedRunError = {
  message: string;
  code: string;
  params?: Record<string, unknown>;
};
