import { useQuery } from "@tanstack/react-query";
import { BellOff, LoaderCircle, Smartphone } from "lucide-react";
import * as React from "react";
import { toast } from "sonner";
import { useTranslations } from "use-intl";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  Field,
  FieldContent,
  FieldGroup,
  FieldLabel,
  FieldLegend,
  FieldSet,
} from "@/components/ui/field";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { useOptimisticPreference } from "@/hooks/use-optimistic-preference";
import type { NotificationType } from "@/lib/db/schema";
import { ApiError } from "@/web/api/client";
import {
  getNotificationPreferencesQuery,
  getVapidPublicKey,
  sendTestNotification,
  setNotificationPush,
} from "@/web/api/notifications";
import {
  currentDeviceSubscription,
  type DevicePushState,
  disableDevicePush,
  enableDevicePush,
  readDevicePushState,
  unsubscribeIfOwner,
} from "@/web/push-device";

// Account → Notifications: per kind, whether it also arrives as a push (the
// inbox always gets it), and push on this browser.

const GROUPS = [
  {
    key: "issues",
    kinds: [
      "issue_assigned",
      "issue_mention",
      "issue_commented",
      "issue_status_changed",
    ],
  },
  { key: "runs", kinds: ["run_failed", "run_succeeded"] },
  { key: "jira", kinds: ["jira_push_failed"] },
  { key: "servers", kinds: ["server_disk_low", "server_disk_recovered"] },
  { key: "approvals", kinds: ["approval_requested"] },
] as const satisfies readonly {
  key: string;
  kinds: readonly NotificationType[];
}[];

/** `impersonated`: an admin acting as the user, who may not enable push. */
export function NotificationsTab({
  userId,
  impersonated,
}: {
  userId: string;
  impersonated: boolean;
}) {
  return (
    <div className="flex flex-col gap-6">
      <PushPreferencesCard />
      <ThisDeviceCard userId={userId} impersonated={impersonated} />
    </div>
  );
}

function PushPreferencesCard() {
  const t = useTranslations("account.notifications");
  const prefs = useQuery(getNotificationPreferencesQuery());

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t("title")}</CardTitle>
        <CardDescription>{t("description")}</CardDescription>
      </CardHeader>
      <CardContent>
        {prefs.data ? (
          <FieldGroup>
            {GROUPS.map((group) => (
              <FieldSet key={group.key}>
                <FieldLegend variant="label">
                  {t(`groups.${group.key}`)}
                </FieldLegend>
                <FieldGroup className="gap-3">
                  {group.kinds.map((kind) => (
                    <PushSwitch
                      key={kind}
                      kind={kind}
                      initial={prefs.data.push[kind]}
                    />
                  ))}
                </FieldGroup>
              </FieldSet>
            ))}
          </FieldGroup>
        ) : prefs.isError ? (
          <p className="text-sm text-muted-foreground">{t("loadFailed")}</p>
        ) : (
          <div className="flex flex-col gap-3">
            {["a", "b", "c", "d"].map((key) => (
              <Skeleton key={key} className="h-5 w-full" />
            ))}
          </div>
        )}
      </CardContent>
    </Card>
  );
}

function PushSwitch({
  kind,
  initial,
}: {
  kind: NotificationType;
  initial: boolean;
}) {
  const t = useTranslations("account.notifications");
  const [shown, set] = useOptimisticPreference<"on" | "off">({
    initial: initial ? "on" : "off",
    save: (value) => setNotificationPush(kind, value === "on"),
    failedMessage: t("saveFailed"),
  });
  const id = `push-${kind}`;
  return (
    <Field orientation="horizontal" data-kind={kind}>
      <FieldContent>
        <FieldLabel htmlFor={id} className="font-normal">
          {t(`kinds.${kind}`)}
        </FieldLabel>
      </FieldContent>
      <Switch
        id={id}
        checked={shown === "on"}
        onCheckedChange={(checked) => set(checked ? "on" : "off")}
      />
    </Field>
  );
}

const ERROR_CODES = new Set([
  "pushEndpointInvalid",
  "pushEndpointTaken",
  "pushImpersonation",
  "pushTestRateLimited",
  "pushSubscriptionGone",
  "pushSubscriptionNotFound",
  "pushTestFailed",
]);

function ThisDeviceCard({
  userId,
  impersonated,
}: {
  userId: string;
  impersonated: boolean;
}) {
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
  ) {
    setBusy(kind);
    try {
      const next = await action();
      if (next) setState(next);
    } catch (error) {
      failed(error);
      setState(await readDevicePushState(userId).catch(() => "off" as const));
    } finally {
      setBusy(null);
    }
  }

  const enable = () =>
    run("toggle", async () => {
      const { publicKey } = await getVapidPublicKey();
      return enableDevicePush(publicKey, userId);
    });
  const disable = () => run("toggle", () => disableDevicePush(userId));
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

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t("title")}</CardTitle>
        <CardDescription>{t("description")}</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {impersonated ? (
          <p className="text-sm text-muted-foreground">{t("impersonated")}</p>
        ) : state === "loading" ? (
          <Skeleton className="h-9 w-40" />
        ) : state === "unsupported" ? (
          <p className="text-sm text-muted-foreground">{t("unsupported")}</p>
        ) : state === "ios-install" ? (
          <Alert>
            <Smartphone />
            <AlertTitle>{t("iosInstall")}</AlertTitle>
            <AlertDescription>{t("iosInstallSteps")}</AlertDescription>
          </Alert>
        ) : state === "denied" ? (
          <Alert>
            <BellOff />
            <AlertTitle>{t("denied")}</AlertTitle>
            <AlertDescription>{t("deniedHelp")}</AlertDescription>
          </Alert>
        ) : (
          <>
            <p className="text-sm text-muted-foreground">
              {state === "on" ? t("on") : t("off")}
            </p>
            <div className="flex flex-wrap gap-2">
              {state === "on" ? (
                <>
                  <Button
                    variant="outline"
                    onClick={sendTest}
                    disabled={busy !== null}
                  >
                    {busy === "test" && (
                      <LoaderCircle className="animate-spin" />
                    )}
                    {t("sendTest")}
                  </Button>
                  <Button
                    variant="ghost"
                    onClick={disable}
                    disabled={busy !== null}
                  >
                    {busy === "toggle" && (
                      <LoaderCircle className="animate-spin" />
                    )}
                    {t("disable")}
                  </Button>
                </>
              ) : (
                <Button onClick={enable} disabled={busy !== null}>
                  {busy === "toggle" && (
                    <LoaderCircle className="animate-spin" />
                  )}
                  {t("enable")}
                </Button>
              )}
            </div>
          </>
        )}
      </CardContent>
    </Card>
  );
}
