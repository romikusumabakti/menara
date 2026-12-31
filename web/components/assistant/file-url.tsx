import * as React from "react";

/** Where a stored file of the caller's own chats is read; only they can. */
export const fileUrl = (id: string) => `/api/assistant/files/${id}`;

const FileUrlContext = React.createContext(fileUrl);

/**
 * Where the files of the messages below are read, for a host whose files have
 * their own address (a shared chat's copy).
 */
export function FileUrlProvider({
  urlOf,
  children,
}: {
  urlOf: (id: string) => string;
  children: React.ReactNode;
}) {
  return <FileUrlContext value={urlOf}>{children}</FileUrlContext>;
}

/** The address of a message's file by its id. */
export function useFileUrl(): (id: string) => string {
  return React.use(FileUrlContext);
}
