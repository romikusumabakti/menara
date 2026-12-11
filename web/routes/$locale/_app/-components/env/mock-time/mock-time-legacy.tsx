import { useQuery } from "@tanstack/react-query";
import { CalendarClock, TriangleExclamationPoint } from "lucide-react";
import * as React from "react";
import { toast } from "sonner";
import { useFormatter, useTranslations } from "use-intl";
import { BrowserZoneHint, DateTimePicker } from "@/components/date-time-picker";
import { useDialog } from "@/components/dialog-provider";
import { useProjectCan } from "@/components/project-role";
import { useEnvPath, useRunToast } from "@/components/run-toasts";
import {
  Alert,
  AlertAction,
  AlertDescription,
  AlertTitle,
} from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Link } from "@/i18n/navigation";
import { browserTimeZone, DATE_TIME } from "@/lib/format-date";
import type { EnvironmentWithServers } from "@/web/api/environments";
import {
  advanceClockLegacy,
  getClockStateLegacyQuery,
  mockProjectTimeLegacy,
  resetClockLegacy,
} from "@/web/api/mock-time";
import { AdvanceFields } from "./advance-fields";
import { ClockCard } from "./clock-card";
import {
  type AdvanceDirection,
  type AdvanceUnit,
  buildDuration,
} from "./duration";

export function MockTimeLegacy({
  environment,
}: {
  environment: EnvironmentWithServers;
}) {
  const t = useTranslations("mockTime");
  const tCommon = useTranslations("common");
  const format = useFormatter();
  const dialog = useDialog();

  const [date, setDate] = React.useState<Date | undefined>(() => new Date());
  const [hour, setHour] = React.useState<number>(() => new Date().getHours());
  const [minute, setMinute] = React.useState<number>(() =>
    new Date().getMinutes()
  );

  // A query, so a finished run's toast refetches it wherever the user is.
  const clockQuery = useQuery(getClockStateLegacyQuery(environment.id));
  const clockResult = clockQuery.data;
  // A read that throws keeps the last good data; don't offer controls for it.
  const clock =
    clockResult?.success && !clockQuery.isError ? clockResult.data : null;
  const clockError =
    clockResult && !clockResult.success
      ? clockResult.error
      : clockQuery.error
        ? clockQuery.error.message || tCommon("errorGeneric")
        : null;
  const clockLoading = clockQuery.isFetching;

  const [pendingAction, setPendingAction] = React.useState<
    null | "travel" | `advance:${AdvanceDirection}` | "reset" | "refresh"
  >(null);
  const runToast = useRunToast();
  const envPath = useEnvPath();
  // The run's toast; when it ends the clock is read again (it may have
  // changed).
  function started(runId: string, label: string) {
    runToast({
      id: runId,
      title: `${t("title")} · ${label}`,
      envPath,
      invalidate: [getClockStateLegacyQuery(environment.id).queryKey],
    });
  }

  const [advanceAmount, setAdvanceAmount] = React.useState<string>("1");
  const [advanceUnit, setAdvanceUnit] = React.useState<AdvanceUnit>("hours");

  const combined = React.useMemo(() => {
    const next = new Date(date ?? new Date());
    next.setHours(hour, minute, 0, 0);
    return next;
  }, [date, hour, minute]);

  const displayLabel = format.dateTime(combined, {
    ...DATE_TIME,
    timeZone: browserTimeZone(),
  });

  const { refetch: refetchClock } = clockQuery;
  async function refreshClock() {
    setPendingAction("refresh");
    try {
      await refetchClock();
    } finally {
      setPendingAction(null);
    }
  }

  async function onTravel() {
    const ok = await dialog.confirm({
      title: t("travel.title"),
      description: t("travel.confirmLegacy", { dateTime: displayLabel }),
      confirmText: t("travel.submit"),
      cancelText: tCommon("cancel"),
    });
    if (!ok) return;
    setPendingAction("travel");
    try {
      const result = await mockProjectTimeLegacy(
        environment.id,
        combined.toISOString()
      );
      if (!result.success) {
        toast.error(t("failureTitle"), { description: result.error });
        return;
      }
      started(result.runId, displayLabel);
    } finally {
      setPendingAction(null);
    }
  }

  async function onAdvance(direction: AdvanceDirection) {
    const amount = Number(advanceAmount);
    if (!Number.isFinite(amount) || amount <= 0) {
      toast.error(t("failureTitle"), {
        description: t("advance.amountInvalid"),
      });
      return;
    }
    const duration = buildDuration(amount, advanceUnit, direction);
    const ok = await dialog.confirm({
      title: t("advance.title"),
      description: t("advance.confirmLegacy", { duration }),
      confirmText: t("advance.submit"),
      cancelText: tCommon("cancel"),
    });
    if (!ok) return;
    setPendingAction(`advance:${direction}`);
    try {
      const result = await advanceClockLegacy(environment.id, duration);
      if (!result.success) {
        toast.error(t("failureTitle"), { description: result.error });
        return;
      }
      started(result.runId, duration);
    } finally {
      setPendingAction(null);
    }
  }

  async function onReset() {
    // Worded like the button: a clock that reads real time (or can't be
    // read) gets "Resync with NTP", not "Reset".
    const label =
      clock?.mocked || clock?.frozen ? t("reset.title") : t("reset.resync");
    const ok = await dialog.confirm({
      title: label,
      description: t("reset.confirmLegacy"),
      confirmText: clock?.mocked || clock?.frozen ? t("reset.submit") : label,
      cancelText: tCommon("cancel"),
    });
    if (!ok) return;
    setPendingAction("reset");
    try {
      const result = await resetClockLegacy(environment.id);
      if (!result.success) {
        toast.error(t("failureTitle"), { description: result.error });
        return;
      }
      started(result.runId, label);
    } finally {
      setPendingAction(null);
    }
  }

  const canRunOps = useProjectCan({ clock: ["control"] });
  const canEditEnvironment = useProjectCan({ environment: ["update"] });
  // Don't act on a clock whose state we haven't seen yet.
  // Pending covers a first read paused offline, which isn't fetching.
  const clockUnknown = clockQuery.isPending;
  const anyPending = pendingAction !== null || !canRunOps || clockUnknown;
  const advancing =
    pendingAction === "advance:forward"
      ? "forward"
      : pendingAction === "advance:backward"
        ? "backward"
        : null;

  return (
    <div className="flex flex-col gap-6">
      {/* Step and Travel both change the server clock and restart the backend. */}
      <Alert>
        <TriangleExclamationPoint />
        <AlertTitle>{t("legacyTitle")}</AlertTitle>
        <AlertDescription>{t("legacyWarning")}</AlertDescription>
        {canEditEnvironment ? (
          // The way out of legacy mode: set the clock URL in settings.
          <AlertAction>
            <Button
              render={<Link href={`${envPath}/settings?tab=mail`} />}
              nativeButton={false}
              variant="outline"
              size="sm"
            >
              {t("setUpApi")}
            </Button>
          </AlertAction>
        ) : null}
      </Alert>
      <ClockCard
        mode="legacy"
        clock={clock}
        clockError={clockError}
        clockLoading={clockLoading}
        disabled={anyPending}
        resetting={pendingAction === "reset"}
        onRefresh={() => void refreshClock()}
        onReset={onReset}
        controls={
          <AdvanceFields
            idPrefix="legacy"
            amount={advanceAmount}
            unit={advanceUnit}
            disabled={anyPending}
            submitting={advancing}
            onAmountChange={setAdvanceAmount}
            onUnitChange={setAdvanceUnit}
            onSubmit={onAdvance}
          />
        }
      />

      <Card>
        <CardHeader>
          <CardTitle>{t("target.title")}</CardTitle>
          <CardDescription>{t("target.descriptionLegacy")}</CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-3">
          <div className="flex flex-row items-end gap-2 flex-wrap">
            <DateTimePicker
              date={date}
              hour={hour}
              minute={minute}
              onDateChange={setDate}
              onTimeChange={(h, m) => {
                setHour(h);
                setMinute(m);
              }}
              idPrefix="mock-time-legacy"
              fit
            />
            <Button onClick={onTravel} disabled={anyPending}>
              <CalendarClock data-icon="inline-start" />
              {pendingAction === "travel"
                ? t("travel.submitting")
                : t("travel.submit")}
            </Button>
          </div>
          <BrowserZoneHint />
        </CardContent>
      </Card>
    </div>
  );
}
