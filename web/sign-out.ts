import { authClient } from "@/lib/auth-client";
import { forgetDevicePush } from "@/web/push-device";
import { ME_QUERY_KEY, queryClient } from "@/web/query-client";

// How long sign-out waits for this browser's push subscription to be
// dropped; past that it signs out anyway (the session's deletion takes the
// server's row with it).
const FORGET_TIMEOUT_MS = 3000;

/** Whether the signed-in session (from the cached `me`) is an impersonation. */
function impersonating(): boolean {
  const me = queryClient.getQueryData<{ session?: { impersonated?: boolean } }>(
    ME_QUERY_KEY
  );
  return me?.session?.impersonated === true;
}

/**
 * Signs this browser out, everywhere the app offers it. Pushes must not reach
 * a browser after its user signed out of it, so the browser's subscription is
 * dropped first, best effort: a failure or a slow push service never holds
 * the sign-out. Not in an impersonation session: the browser's subscription
 * is then the admin's own, not the user's.
 */
export async function signOut(): Promise<void> {
  if (!impersonating()) {
    await Promise.race([
      forgetDevicePush().catch(() => undefined),
      new Promise((resolve) => setTimeout(resolve, FORGET_TIMEOUT_MS)),
    ]);
  }
  await authClient.signOut();
}
