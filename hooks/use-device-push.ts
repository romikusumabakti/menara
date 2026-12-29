import * as React from "react";
import { toast } from "sonner";
import { useTranslations } from "use-intl";
import { ApiError } from "@/web/api/client";
import {
  getVapidPublicKey,
  sendTestNotification,
} from "@/web/api/notifications";
import {
  currentDeviceSubscription,
  type DevicePushState,
  disableDevicePush,
  enableDevicePush,
  readDevicePushState,
  setPushOfferDismissed,
  unsubscribeIfOwner,
} from "@/web/push-device";

const ERROR_CODES = new Set([
  "pushEndpointInvalid",
  "pushEndpointTaken",
  "pushImpersonation",
  "pushTestRateLimited",
  "pushSubscriptionGone",
  "pushSubscriptionNotFound",
  "pushTestFailed",
]);

/**
 * Push on this browser for `userId`: its state and the actions that change
 * it, for Account → Notifications and the bell's offer. Failures show as
 * toasts. `enable` must be called from a click and resolves with the new
 * state, or undefined when it failed.
 */
export function useDevicePush(userId: string) {
  const t = useTranslations("account.notifications.device");
  const [state, setState] = React.useState<DevicePushState | "loading">(
    "loading"
  );
  const [busy, setBusy] = React.useState<"toggle" | "test" | null>(null);

  React.useEffect(() => {
    let live = true;
    readDevicePushState(userId)
      .then((next) => {
        if (live) setState(next);
      })
      .catch(() => {
        if (live) setState("unsupported");
      });
    return () => {
      live = false;
    };
  }, [userId]);

  const failed = (error: unknown) => {
    const code = error instanceof ApiError ? error.code : undefined;
    toast.error(
      code && ERROR_CODES.has(code) ? t(`errors.${code}`) : t("errors.failed")
    );
  };

  async function run(
    kind: "toggle" | "test",
    action: () => Promise<DevicePushState | undefined>
  ): Promise<DevicePushState | undefined> {
    setBusy(kind);
    try {
      const next = await action();
      if (next) setState(next);
      return next;
    } catch (error) {
      failed(error);
      setState(await readDevicePushState(userId).catch(() => "off" as const));
      return undefined;
    } finally {
      setBusy(null);
    }
  }

  const enable = () =>
    run("toggle", async () => {
      const next = await enableDevicePush(
        async () => (await getVapidPublicKey()).publicKey,
        userId
      );
      if (next === "on") setPushOfferDismissed(false);
      return next;
    });
  // Turning push off here also answers the bell's offer.
  const disable = () =>
    run("toggle", async () => {
      const next = await disableDevicePush(userId);
      setPushOfferDismissed(true);
      return next;
    });
  const sendTest = () =>
    run("test", async () => {
      const subscription = await currentDeviceSubscription();
      if (!subscription) return "off";
      try {
        await sendTestNotification(subscription.endpoint);
      } catch (error) {
        // The server no longer has this browser: drop the browser's side
        // too, so the page offers Enable again.
        if (
          error instanceof ApiError &&
          (error.code === "pushSubscriptionGone" ||
            error.code === "pushSubscriptionNotFound")
        ) {
          await unsubscribeIfOwner(userId, subscription).catch(() => undefined);
        }
        throw error;
      }
      toast.success(t("testSent"));
      return undefined;
    });

  return { state, busy, enable, disable, sendTest };
}
