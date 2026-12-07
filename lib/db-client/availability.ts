// Whether the DB client's full-access login can be turned on for an
// environment's database (Goal 2). Pure and client-safe: the service
// enforces it, the Database settings tab shows the reason. A shared binding
// provisions nothing (full sessions use the binding's own role), so it only
// needs that role and the variable holding its password.

export type DbClientUnavailableReason =
  // The db service lacks its engine or database name (or, shared, its
  // role or password variable).
  | "incomplete"
  // sqlcmd and the MySQL client log in with the stored admin password.
  | "adminPasswordMissing"
  // The DB client does not connect to databases run by Kubernetes.
  | "kubernetes";

export function dbClientUnavailableReason(service: {
  dbKind: string | null;
  serviceType: string | null;
  dbType: string | null;
  dbName: string | null;
  dbRole: string | null;
  dbPasswordVariable: string | null;
  hasAdminPassword: boolean;
}): DbClientUnavailableReason | null {
  if (!(service.dbType && service.dbName)) return "incomplete";
  if (service.serviceType === "kubernetes") return "kubernetes";
  if (service.dbKind === "shared") {
    return service.dbRole && service.dbPasswordVariable ? null : "incomplete";
  }
  if (service.dbType !== "postgres" && !service.hasAdminPassword) {
    return "adminPasswordMissing";
  }
  return null;
}
