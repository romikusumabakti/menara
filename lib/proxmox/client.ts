// Read-only Proxmox VE API client. Menara only ever issues GET, with an API
// token that needs no more than the PVEAuditor role, and never calls
// guest-agent endpoints.
//
// Proxmox nodes serve a certificate from their own cluster CA, so instead of
// CA verification every connection is pinned to the SHA-256 fingerprint the
// admin confirmed on first save (like SSH host keys).
//
// Transport: node:https, not fetch. Bun's fetch (1.4) never calls
// `tls.checkServerIdentity` when `rejectUnauthorized` is false, does not
// expose the peer certificate, and ignores `createConnection`, so it cannot
// pin a certificate that no trusted CA signed. node:https in Bun hands out the
// real TLS socket: the request is created without the token and not ended, the
// pin is checked on `secureConnect`, and only then is the Authorization header
// set and the request sent. A mismatch destroys the socket with nothing sent.
// `agent: false` gives every call a fresh connection, so `secureConnect`
// always fires (a reused keep-alive socket would skip it).

import type { IncomingMessage } from "node:http";
import { request } from "node:https";
import { isIP } from "node:net";
import { connect, type TLSSocket } from "node:tls";
import { z } from "zod";
import {
  type ClusterGuest,
  clusterGuestsSchema,
  type GuestType,
  guestConfigSchema,
  type ProxmoxVersion,
  permissionsSchema,
  versionSchema,
} from "@/lib/proxmox/types";

export type { ClusterGuest, GuestType, ProxmoxVersion };

export type ProxmoxCreds = {
  /** `https://<host>:8006` */
  apiUrl: string;
  /** `user@realm!tokenname` */
  tokenId: string;
  tokenSecret: string;
  /** Pinned SHA-256 certificate fingerprint, `AA:BB:…`. */
  fingerprint: string;
};

export type ProxmoxErrorCode =
  | "proxmoxCertificateChanged"
  | "proxmoxUnauthorized"
  | "proxmoxForbidden"
  | "proxmoxUnreachable"
  | "proxmoxBadResponse"
  | "proxmoxInvalidUrl";

/**
 * A failed Proxmox call. `params` carries only what the UI needs to word it
 * (status, fingerprints, a failure reason); never the token secret.
 */
export class ProxmoxError extends Error {
  constructor(
    readonly code: ProxmoxErrorCode,
    readonly params?: Record<string, string | number>
  ) {
    super(params ? `${code} ${JSON.stringify(params)}` : code);
    this.name = "ProxmoxError";
  }
}

const REQUEST_TIMEOUT_MS = 15_000;
// /cluster/resources for a few hundred guests is well under 1 MiB.
const MAX_BODY_BYTES = 16 * 1024 * 1024;

type Endpoint = { host: string; port: number; servername?: string };

/** Throws ProxmoxInvalidUrl; callers are async so it surfaces as a rejection. */
function endpoint(apiUrl: string): Endpoint & { basePath: string } {
  let url: URL;
  try {
    url = new URL(apiUrl);
  } catch {
    throw new ProxmoxError("proxmoxInvalidUrl", { reason: "unparsable" });
  }
  if (url.protocol !== "https:") {
    throw new ProxmoxError("proxmoxInvalidUrl", { reason: "notHttps" });
  }
  const host = url.hostname.replace(/^\[|\]$/g, "");
  return {
    host,
    port: url.port ? Number(url.port) : 443,
    // SNI must be a DNS name; sending an IP literal is an error in Node.
    servername: isIP(host) ? undefined : host,
    basePath: url.pathname.replace(/\/+$/, ""),
  };
}

function normalizeFingerprint(fingerprint: string): string {
  return fingerprint.replace(/\s+/g, "").toUpperCase();
}

/** A network failure, by its error code only (messages are not ours to show). */
function unreachable(error: unknown): ProxmoxError {
  const code = (error as { code?: unknown } | null)?.code;
  return new ProxmoxError("proxmoxUnreachable", {
    reason: typeof code === "string" ? code : "network",
  });
}

/**
 * The SHA-256 fingerprint of the certificate `apiUrl` presents, for the admin
 * to confirm before it is pinned. Connects without CA verification and sends
 * nothing: the handshake alone yields the certificate.
 */
export async function fetchCertificateFingerprint(
  apiUrl: string,
  options: { timeoutMs?: number } = {}
): Promise<string> {
  const { host, port, servername } = endpoint(apiUrl);
  return new Promise((resolve, reject) => {
    const socket = connect({
      host,
      port,
      servername,
      rejectUnauthorized: false,
    });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new ProxmoxError("proxmoxUnreachable", { reason: "timeout" }));
    }, options.timeoutMs ?? REQUEST_TIMEOUT_MS);
    socket.once("secureConnect", () => {
      clearTimeout(timer);
      const fingerprint = socket.getPeerCertificate().fingerprint256;
      socket.destroy();
      if (fingerprint) resolve(normalizeFingerprint(fingerprint));
      else
        reject(
          new ProxmoxError("proxmoxBadResponse", { reason: "noCertificate" })
        );
    });
    socket.once("error", (error) => {
      clearTimeout(timer);
      socket.destroy();
      reject(unreachable(error));
    });
  });
}

/**
 * GET `/api2/json{path}` on a pinned connection and parse `{ data }` with
 * `schema`. `timeoutMs` covers connect, response and body (default 15 s).
 */
export async function proxmoxGet<T>(
  creds: ProxmoxCreds,
  path: string,
  schema: z.ZodType<T>,
  options: { timeoutMs?: number } = {}
): Promise<T> {
  const { host, port, servername, basePath } = endpoint(creds.apiUrl);
  const pinned = normalizeFingerprint(creds.fingerprint);

  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const finish = (error: ProxmoxError | null, value?: T) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) {
        req.destroy();
        reject(error);
      } else resolve(value as T);
    };

    // No Authorization header yet: it is set only once the pin has matched.
    const req = request({
      host,
      port,
      servername,
      path: `${basePath}/api2/json${path}`,
      method: "GET",
      headers: { Accept: "application/json" },
      rejectUnauthorized: false,
      agent: false,
    });

    const timer = setTimeout(
      () =>
        finish(new ProxmoxError("proxmoxUnreachable", { reason: "timeout" })),
      options.timeoutMs ?? REQUEST_TIMEOUT_MS
    );

    req.once("socket", (socket) => {
      const tlsSocket = socket as TLSSocket;
      const verify = () => {
        if (settled) return;
        try {
          const actual = normalizeFingerprint(
            tlsSocket.getPeerCertificate().fingerprint256 ?? ""
          );
          // Both must be present: an empty pin never matches an empty peer.
          if (!pinned || !actual || actual !== pinned) {
            finish(
              new ProxmoxError("proxmoxCertificateChanged", {
                expected: pinned,
                actual,
              })
            );
            return;
          }
          req.setHeader(
            "Authorization",
            `PVEAPIToken=${creds.tokenId}=${creds.tokenSecret}`
          );
          req.end();
        } catch (error) {
          // A throw in a socket listener would otherwise be uncaught.
          finish(unreachable(error));
        }
      };
      if (tlsSocket.getPeerCertificate?.().fingerprint256) verify();
      else tlsSocket.once("secureConnect", verify);
    });

    req.once("response", (res: IncomingMessage) => {
      const status = res.statusCode ?? 0;
      if (status === 401 || status === 403 || status < 200 || status >= 300) {
        res.resume();
        finish(
          new ProxmoxError(
            status === 401
              ? "proxmoxUnauthorized"
              : status === 403
                ? "proxmoxForbidden"
                : "proxmoxBadResponse",
            { status }
          )
        );
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      res.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_BODY_BYTES) {
          finish(
            new ProxmoxError("proxmoxBadResponse", { reason: "tooLarge" })
          );
          return;
        }
        chunks.push(chunk);
      });
      res.once("error", (error) => finish(unreachable(error)));
      res.once("end", () => {
        let body: unknown;
        try {
          body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        } catch {
          finish(new ProxmoxError("proxmoxBadResponse", { reason: "json" }));
          return;
        }
        const parsed = z.object({ data: schema }).safeParse(body);
        if (!parsed.success) {
          finish(new ProxmoxError("proxmoxBadResponse", { reason: "schema" }));
          return;
        }
        finish(null, parsed.data.data);
      });
    });

    req.once("error", (error) => finish(unreachable(error)));
  });
}

export function getVersion(creds: ProxmoxCreds): Promise<ProxmoxVersion> {
  return proxmoxGet(creds, "/version", versionSchema);
}

/** Every VM and container in the cluster (or on the standalone node). */
export function listGuests(creds: ProxmoxCreds): Promise<ClusterGuest[]> {
  return proxmoxGet(creds, "/cluster/resources?type=vm", clusterGuestsSchema);
}

export function getGuestConfig(
  creds: ProxmoxCreds,
  node: string,
  type: GuestType,
  vmid: number
): Promise<Record<string, string | number>> {
  return proxmoxGet(
    creds,
    `/nodes/${encodeURIComponent(node)}/${type}/${vmid}/config`,
    guestConfigSchema
  );
}

/** The token's privileges per ACL path (`{ "/": { "VM.Audit": 1 } }`). */
export function getPermissions(
  creds: ProxmoxCreds
): Promise<Record<string, Record<string, number>>> {
  return proxmoxGet(creds, "/access/permissions", permissionsSchema);
}
