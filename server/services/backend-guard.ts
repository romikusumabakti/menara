import { findService } from "@/lib/services";
import { CodedHTTPException } from "@/server/errors";
import { getServerTranslator } from "@/server/i18n";

/**
 * The environment's backend service, or a coded 409 (`noBackendService`)
 * when it has none. An environment may have no services at all, so a request
 * that needs the backend (mock time, a restore that restarts it) is refused
 * with this instead of failing on a missing service.
 */
export async function requireBackendService<S extends { role: string }>(env: {
  id: string;
  services: S[];
}): Promise<S> {
  const backend = findService(env, "backend");
  if (backend) return backend;
  const t = await getServerTranslator("actionErrors");
  throw new CodedHTTPException(409, "noBackendService", t("noBackendService"));
}
