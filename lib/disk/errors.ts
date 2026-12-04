import { GiB } from "@/lib/disk/status";

export type DiskFullParams = {
  server: string;
  host: string;
  path?: string;
  freeBytes?: number;
  neededBytes?: number;
  /**
   * Size of the database's previous copy (a restore keeps one), when the
   * check that failed is on the disk it lives on: deleting it makes room.
   */
  previousCopyBytes?: number;
};

const PATTERNS: RegExp[] = [
  // OS / generic
  /no space left on device/i,
  /\bENOSPC\b/,
  // SQL Server, sqlcmd form "Msg 1105, Level 17, State 2, ...": 1101/1105
  // filegroup full, 9002 log full; plus the OS message
  /\bMsg\s+(?:1101|1105|9002),\s*Level\b/,
  /there is not enough space on the disk/i,
  // MySQL / MariaDB
  /\berrno:?\s*28\b/i,
  /\bgot error 28\b/i,
  /\bthe table (?:'[^']*' )?is full\b/i,
  /^\s*Disk full \([^)]*\);/im,
];

/** True when remote output looks like a full disk (OS, Postgres, SQL Server, MySQL). */
export function isDiskFullOutput(text: string): boolean {
  return PATTERNS.some((p) => p.test(text));
}

const gib = (bytes: number) => `${(bytes / GiB).toFixed(1)} GiB`;

export class DiskFullError extends Error {
  readonly code = "diskFull";
  readonly params: DiskFullParams;

  constructor(params: DiskFullParams) {
    super(DiskFullError.describe(params));
    this.name = "DiskFullError";
    this.params = params;
  }

  private static describe(p: DiskFullParams): string {
    let msg = `The disk on ${p.server} (${p.host}) is full`;
    if (p.freeBytes !== undefined) {
      msg += `: ${gib(p.freeBytes)} left${p.path ? ` in ${p.path}` : ""}`;
      if (p.neededBytes !== undefined)
        msg += `; this needs about ${gib(p.neededBytes)}`;
    } else if (p.path) {
      msg += `: ${p.path}`;
    }
    return `${msg}.`;
  }
}
