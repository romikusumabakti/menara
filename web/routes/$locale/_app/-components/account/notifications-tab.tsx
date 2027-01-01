import { useQuery } from "@tanstack/react-query";
import { BellOff, Smartphone } from "lucide-react";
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
import { Spinner } from "@/components/ui/spinner";
import { Switch } from "@/components/ui/switch";
import { useDevicePush } from "@/hooks/use-device-push";
import { useOptimisticPreference } from "@/hooks/use-optimistic-preference";
import type { NotificationKind } from "@/lib/db/schema";
import {
  getNotificationPreferencesQuery,
  setNotificationPush,
} from "@/web/api/notifications";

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
  { key: "chat", kinds: ["chat_direct", "chat_mention", "chat_reply"] },
  { key: "runs", kinds: ["run_failed", "run_succeeded"] },
  { key: "jira", kinds: ["jira_push_failed"] },
  { key: "servers", kinds: ["server_disk_low", "server_disk_recovered"] },
  { key: "environments", kinds: ["environment_down", "environment_recovered"] },
  { key: "approvals", kinds: ["approval_requested"] },
  { key: "assistant", kinds: ["chat_shared"] },
] as const satisfies readonly {
  key: string;
  kinds: readonly NotificationKind[];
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
      {/* First: the switches below reach this browser only once it is on. */}
      <ThisDeviceCard userId={userId} impersonated={impersonated} />
      <PushPreferencesCard />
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
  kind: NotificationKind;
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

function ThisDeviceCard({
  userId,
  impersonated,
}: {
  userId: string;
  impersonated: boolean;
}) {
  const t = useTranslations("account.notifications.device");
  const { state, busy, enable, disable, sendTest } = useDevicePush(userId);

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
                    {busy === "test" && <Spinner aria-hidden />}
                    {t("sendTest")}
                  </Button>
                  <Button
                    variant="ghost"
                    onClick={disable}
                    disabled={busy !== null}
                  >
                    {busy === "toggle" && <Spinner aria-hidden />}
                    {t("disable")}
                  </Button>
                </>
              ) : (
                <Button onClick={enable} disabled={busy !== null}>
                  {busy === "toggle" && <Spinner aria-hidden />}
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
