/** The Deploys page's search params: the service tab to open. */
export function deploysSearch(search: Record<string, unknown>): {
  service?: string;
} {
  return typeof search.service === "string" && search.service !== ""
    ? { service: search.service }
    : {};
}
