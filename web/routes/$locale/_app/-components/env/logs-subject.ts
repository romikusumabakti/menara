import { findService, type ServiceRole } from "@/lib/services";
import type { PageSubject } from "@/web/components/assistant/page-subject";

/**
 * What the assistant may be told a service's log page shows, for someone who
 * may read its logs. Nothing for a shared host's database container: its log
 * holds other environments' lines, so naming it takes a strong sign-in with
 * server:manage (lib/assistant/subject-resolver.ts), and the assistant, which
 * answers without a session, could not read it even then.
 */
export function logsSubject(
  environment: {
    id: string;
    projectId: string;
    services: { role: string; dbKind: string | null }[];
  },
  role: ServiceRole
): PageSubject | null {
  const service = findService(environment, role);
  if (!service || (role === "db" && service.dbKind === "shared")) return null;
  return {
    subject: { kind: "serviceLogs", environmentId: environment.id, role },
    label: role,
    projectId: environment.projectId,
    environmentId: environment.id,
  };
}
