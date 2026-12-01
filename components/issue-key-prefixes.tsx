import { useQuery } from "@tanstack/react-query";
import { createContext, type ReactNode, useMemo } from "react";
import { issueKeyPrefixesQuery } from "@/web/api/issues";

/**
 * The project keys whose issue keys ("ACME-12") link in rendered markdown.
 * Empty outside the app shell (and while loading): nothing links, so a token
 * like "UTF-8" never becomes a link to a missing issue.
 */
export const IssueKeyPrefixesContext = createContext<ReadonlySet<string>>(
  new Set()
);

export function IssueKeyPrefixesProvider({
  children,
}: {
  children: ReactNode;
}) {
  const data = useQuery(issueKeyPrefixesQuery()).data;
  const prefixes = useMemo(() => new Set(data ?? []), [data]);
  return (
    <IssueKeyPrefixesContext value={prefixes}>
      {children}
    </IssueKeyPrefixesContext>
  );
}
