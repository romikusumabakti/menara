import { useEffect } from "react";
import { getVapidPublicKey } from "@/web/api/notifications";
import { syncDevicePush } from "@/web/push-device";

/**
 * Re-sends this browser's push subscription once per load, so one the
 * browser renewed on its own (there is no pushsubscriptionchange handler in
 * the worker) or one made with an older VAPID key keeps receiving pushes,
 * and the server row follows the current sign-in session. Skipped in an
 * impersonation session: an admin's browser never subscribes as the user.
 */
export function DevicePushSync({
  userId,
  impersonated,
}: {
  userId: string;
  impersonated: boolean;
}) {
  useEffect(() => {
    if (impersonated) return;
    syncDevicePush(
      userId,
      async () => (await getVapidPublicKey()).publicKey
    ).catch((error: unknown) => {
      console.warn("Push subscription sync failed:", error);
    });
  }, [userId, impersonated]);
  return null;
}
