// Zod schemas for the four Proxmox VE API responses Menara reads, and the
// normalized guest shape the rest of the app works with. Each schema describes
// the `data` member of Proxmox's `{ data }` envelope.

import { z } from "zod";

export type GuestType = "qemu" | "lxc";
export type GuestStatus = "running" | "stopped" | "unknown";

/** One VM or container from `/cluster/resources?type=vm`, normalized. */
export type ClusterGuest = {
  node: string;
  vmid: number;
  type: GuestType;
  name: string;
  status: GuestStatus;
  template: boolean;
  tags: string[];
  maxcpu: number;
  /** Current usage as a 0–1 fraction of `maxcpu`. */
  cpu: number;
  maxmem: number;
  mem: number;
  maxdisk: number;
  uptime: number;
};

const count = z.number().optional();

/** `GET /version` */
export const versionSchema = z.object({
  version: z.string(),
  release: z.string().optional(),
  repoid: z.string().optional(),
});
export type ProxmoxVersion = z.infer<typeof versionSchema>;

const rawGuestSchema = z.object({
  node: z.string(),
  vmid: z.number().int(),
  type: z.enum(["qemu", "lxc"]),
  name: z.string().optional(),
  status: z.string().optional(),
  template: z.number().optional(),
  // `;`-separated; absent when the guest has none.
  tags: z.string().optional(),
  maxcpu: count,
  cpu: count,
  maxmem: count,
  mem: count,
  maxdisk: count,
  uptime: count,
});

function normalizeGuest(raw: z.infer<typeof rawGuestSchema>): ClusterGuest {
  return {
    node: raw.node,
    vmid: raw.vmid,
    type: raw.type,
    name: raw.name ?? "",
    // `paused`, `suspended` and friends need a per-guest status call to mean
    // anything, so they collapse to `unknown`.
    status:
      raw.status === "running" || raw.status === "stopped"
        ? raw.status
        : "unknown",
    template: raw.template === 1,
    tags: (raw.tags ?? "")
      .split(";")
      .map((tag) => tag.trim())
      .filter(Boolean),
    maxcpu: raw.maxcpu ?? 0,
    cpu: raw.cpu ?? 0,
    maxmem: raw.maxmem ?? 0,
    mem: raw.mem ?? 0,
    maxdisk: raw.maxdisk ?? 0,
    uptime: raw.uptime ?? 0,
  };
}

/** `GET /cluster/resources?type=vm` */
export const clusterGuestsSchema = z
  .array(rawGuestSchema)
  .transform((guests) => guests.map(normalizeGuest));

/** `GET /nodes/{node}/{qemu|lxc}/{vmid}/config` */
export const guestConfigSchema = z.record(
  z.string(),
  z.union([z.string(), z.number()])
);

/** `GET /access/permissions`: privilege → 1 (propagating) or 0, per ACL path. */
export const permissionsSchema = z.record(
  z.string(),
  z.record(z.string(), z.number())
);
