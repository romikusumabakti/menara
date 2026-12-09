export type DatabasesTab = "backup" | "restore" | "data" | "sql" | "manage";

// Tab order, left to right. The page's default tab is the first one the role
// may see, so this one list drives both the tab strip and the default.
export function databasesTabOrder({
  canBackup,
  canRestore,
  canQuery,
}: {
  canBackup: boolean;
  canRestore: boolean;
  canQuery: boolean;
}): DatabasesTab[] {
  return [
    ...(canBackup || canRestore ? (["backup"] as const) : []),
    ...(canRestore ? (["restore"] as const) : []),
    ...(canQuery ? (["data", "sql"] as const) : []),
    "manage",
  ];
}
