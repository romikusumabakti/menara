export type ServiceRowInput = {
  role: string;
  serverId: string;
  serviceName: string;
};

export type TargetInput = {
  kind: "compose" | "jar" | "static";
  serverId: string;
  services: readonly string[];
};

const ROLE_BY_KIND = { jar: "backend", static: "frontend" } as const;

function soleCandidate<R extends { service: ServiceRowInput }>(
  rows: R[],
  serverId: string,
  role: string
): R[] {
  const found = rows.filter(
    (r) => r.service.serverId === serverId && r.service.role === role
  );
  return found.length === 1 ? found : [];
}

/**
 * Pairs deploy targets with the environment's service rows. A compose target
 * attaches to every row on its server named in its `services[]`; a jar (static)
 * target attaches to the backend (frontend) row on its server only when that is
 * the single candidate. Every target lands on at least one row or, failing
 * that, in `unmatched` so the caller can give it a row of its own.
 */
export function matchServicesToTargets<
  S extends ServiceRowInput,
  T extends TargetInput,
>(
  services: readonly S[],
  targets: readonly T[]
): { rows: Array<{ service: S; targets: T[] }>; unmatched: T[] } {
  const rows = services.map((service) => ({ service, targets: [] as T[] }));
  const unmatched: T[] = [];
  for (const target of targets) {
    const candidates =
      target.kind === "compose"
        ? rows.filter(
            (r) =>
              r.service.serverId === target.serverId &&
              target.services.includes(r.service.serviceName)
          )
        : soleCandidate(rows, target.serverId, ROLE_BY_KIND[target.kind]);
    if (candidates.length === 0) {
      unmatched.push(target);
      continue;
    }
    for (const r of candidates) {
      r.targets.push(target);
    }
  }
  return { rows, unmatched };
}
