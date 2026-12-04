// Address candidates for a Proxmox guest without exec rights: static IPs from
// its config, then a guess from the name. Pure functions.

import type { GuestType } from "./types";

export type AddressSource = "config" | "name";
export type AddressCandidate = { address: string; source: AddressSource };

const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const MAX_NICS = 10;

function isIpv4(value: string): boolean {
  const m = IPV4.exec(value);
  return m !== null && m.slice(1).every((octet) => Number(octet) <= 255);
}

/**
 * Static IPv4 addresses from `ipconfig0..9` (qemu cloud-init) or `net0..9`
 * (lxc), CIDR suffix stripped. `dhcp`, IPv6 and malformed values are ignored.
 */
export function configAddresses(
  type: GuestType,
  config: Record<string, string | number>
): string[] {
  const prefix = type === "qemu" ? "ipconfig" : "net";
  const found: string[] = [];
  for (let i = 0; i < MAX_NICS; i++) {
    const raw = config[`${prefix}${i}`];
    if (typeof raw !== "string") continue;
    for (const part of raw.split(",")) {
      const [key, value] = [
        part.slice(0, part.indexOf("=")),
        part.slice(part.indexOf("=") + 1),
      ];
      if (key !== "ip") continue;
      const address = value.split("/")[0] ?? "";
      if (isIpv4(address) && !found.includes(address)) found.push(address);
    }
  }
  return found;
}

/**
 * The last run of digits in the name (1–254, at most three digits) placed in
 * the /24 of the API host, when that host is an IPv4 literal; otherwise null.
 */
export function nameGuess(name: string, apiUrl: string): string | null {
  let host: string;
  try {
    host = new URL(apiUrl).hostname;
  } catch {
    return null;
  }
  const m = IPV4.exec(host);
  if (!m || !isIpv4(host)) return null;
  const runs = name.match(/\d+/g);
  const last = runs?.[runs.length - 1];
  if (!last || last.length > 3) return null;
  const n = Number(last);
  if (n < 1 || n > 254) return null;
  return `${m[1]}.${m[2]}.${m[3]}.${n}`;
}

/** Config addresses first, then the name guess unless already present. */
export function addressCandidates(
  guest: { name: string; type: GuestType },
  config: Record<string, string | number> | null,
  apiUrl: string
): AddressCandidate[] {
  const out: AddressCandidate[] = config
    ? configAddresses(guest.type, config).map((address) => ({
        address,
        source: "config" as const,
      }))
    : [];
  const guess = nameGuess(guest.name, apiUrl);
  if (guess && !out.some((c) => c.address === guess))
    out.push({ address: guess, source: "name" });
  return out;
}
