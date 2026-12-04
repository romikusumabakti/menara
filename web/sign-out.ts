import { authClient } from "@/lib/auth-client";
import { forgetDevicePush } from "@/web/push-device";

// How long sign-out waits for this browser's push subscription to be
// dropped; past that it signs out anyway (the session's deletion takes the
// server's row with it).
const FORGET_TIMEOUT_MS = 3000;

/**
 * Signs this browser out, everywhere the app offers it. Pushes must not reach
 * a browser after its user signed out of it, so the browser's subscription is
 * dropped first, best effort: a failure or a slow push service never holds
 * the sign-out.
 */
export async function signOut(): Promise<void> {
  await Promise.race([
    forgetDevicePush().catch(() => undefined),
    new Promise((resolve) => setTimeout(resolve, FORGET_TIMEOUT_MS)),
  ]);
  await authClient.signOut();
}
