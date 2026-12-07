import { and, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { environmentServices } from "@/lib/db/schema";
import { forgetGrants } from "@/lib/db-client/grants";
import { disableDbClientLogin } from "@/lib/db-client/provision";
import { loadEnvironmentWithServers } from "@/lib/environments";
import { redactSecrets } from "@/lib/ssh";
import { HostKeyMismatchError } from "@/lib/ssh-connect";
import { StepFailed } from "@/lib/teardown/errors";
import type { TeardownStepSpec } from "@/lib/teardown/plan";

type ServiceParams = Extract<
  TeardownStepSpec,
  { kind: "drop_db_client_login" }
>["params"];

/**
 * drop_db_client_login: drops the DB client's full login (any engine) that
 * the environment's db service records, with its rights in every database,
 * while the database still runs (before the stacks stop), as
 * drop_assistant_db_login does for the read-only login. Access is turned
 * off first, so no new session starts even when the drop fails; the step
 * then fails like any server step (serverCommandFailed, redacted) and a
 * retry drops it. Ok when no login is recorded any more.
 */
export async function dropDbClientLogin(
  ctx: { environmentId: string; secrets: string[] },
  params: ServiceParams
): Promise<string> {
  const environment = await loadEnvironmentWithServers(ctx.environmentId);
  const service = environment?.services.find((s) => s.id === params.serviceId);
  if (service?.role !== "db") {
    throw new StepFailed("databaseNotRegistered");
  }
  const [row] = await db
    .update(environmentServices)
    .set({ dbClientEnabled: false })
    .where(eq(environmentServices.id, service.id))
    .returning({ login: environmentServices.dbClientLogin });
  const login = row?.login ?? null;
  if (!login) return "No DB client login to drop";
  for (const secret of [
    service.dbPassword,
    service.dbClientPassword,
    service.server.password,
  ]) {
    if (secret) ctx.secrets.push(secret);
  }
  try {
    await disableDbClientLogin(service, {
      environmentId: ctx.environmentId,
      login,
    });
  } catch (error) {
    if (error instanceof HostKeyMismatchError) throw error;
    const message = redactSecrets(
      error instanceof Error ? error.message : String(error),
      ctx.secrets
    );
    if (
      service.serviceType !== "systemd" &&
      /is not running|no such container|not found/i.test(message)
    ) {
      throw new StepFailed(
        "serverCommandFailed",
        `the database ${service.serviceName} is not running, so login ${login} could not be dropped; start it and retry: ${message}`
      );
    }
    throw new StepFailed("serverCommandFailed", message);
  }
  await db.transaction(async (tx) => {
    await forgetGrants(service.id, "full", tx);
    await tx
      .update(environmentServices)
      .set({
        dbClientEnabled: false,
        dbClientLogin: null,
        dbClientPassword: null,
        dbClientEnabledAt: null,
        dbClientEnabledBy: null,
      })
      .where(
        and(
          eq(environmentServices.id, service.id),
          eq(environmentServices.dbClientLogin, login)
        )
      );
  });
  return `DB client login ${login} dropped`;
}
