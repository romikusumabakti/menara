import { useQuery, useQueryClient } from "@tanstack/react-query";
import { CalendarClock, Play, Snowflake } from "lucide-react";
import * as React from "react";
import { toast } from "sonner";
import { useFormatter, useTranslations } from "use-intl";
import { BrowserZoneHint, DateTimePicker } from "@/components/date-time-picker";
import { useDialog } from "@/components/dialog-provider";
import { useProjectCan } from "@/components/project-role";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  browserTimeZone,
  DATE_TIME,
  DATE_TIME_SECONDS,
} from "@/lib/format-date";
import type { EnvironmentWithServers } from "@/web/api/environments";
import {
  advanceClock,
  type ClockState,
  freezeClock,
  getClockState,
  getClockStateQuery,
  resetClock,
  travelClock,
} from "@/web/api/mock-time";
import { AdvanceFields } from "./advance-fields";
import { ClockCard } from "./clock-card";
import {
  type AdvanceDirection,
  type AdvanceUnit,
  buildDuration,
} from "./duration";

type ClockResult = Awaited<ReturnType<typeof getClockState>>;

export function MockTimeApi({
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

  // A query, so a focused tab reads the shared clock again (someone else may
  // have moved it) and every action's result lands in one place.
  const queryClient = useQueryClient();
  const clockQueryOptions = getClockStateQuery(environment.id);
  const clockQuery = useQuery(clockQueryOptions);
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
  function setClock(data: ClockState) {
    const result: ClockResult = { success: true, data };
    queryClient.setQueryData(clockQueryOptions.queryKey, result);
  }
  const [pendingAction, setPendingAction] = React.useState<
    | null
    | "travel"
    | "freezeAt"
    | "freezeNow"
    | `advance:${AdvanceDirection}`
    | "reset"
    | "refresh"
    | "resume"
  >(null);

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

  function handleResult(
    result:
      | { success: true; data: ClockState | null }
      | {
          success: false;
          error: string;
        },
    success: { title: string; description?: string }
  ) {
    if (!result.success) {
      toast.error(t("failureTitle"), { description: result.error });
      return false;
    }
    if (result.data) setClock(result.data);
    toast.success(success.title, { description: success.description });
    return true;
  }

  async function onTravel() {
    const ok = await dialog.confirm({
      title: t("travel.title"),
      description: t("travel.confirm", { dateTime: displayLabel }),
      confirmText: t("travel.submit"),
      cancelText: tCommon("cancel"),
    });
    if (!ok) return;
    setPendingAction("travel");
    try {
      const target = combined.toISOString();
      const result = await travelClock(environment.id, target);
      handleResult(result, {
        title: t("travel.successTitle"),
        description: t("travel.successDescription", { dateTime: displayLabel }),
      });
    } finally {
      setPendingAction(null);
    }
  }

  async function onFreezeAt() {
    const ok = await dialog.confirm({
      title: t("freeze.title"),
      description: t("freeze.confirmAt", { dateTime: displayLabel }),
      confirmText: t("freeze.submitAt"),
      cancelText: tCommon("cancel"),
    });
    if (!ok) return;
    setPendingAction("freezeAt");
    try {
      const at = combined.toISOString();
      const result = await freezeClock(environment.id, at);
      handleResult(result, {
        title: t("freeze.successTitle"),
        description: t("freeze.successDescriptionAt", {
          dateTime: displayLabel,
        }),
      });
    } finally {
      setPendingAction(null);
    }
  }

  async function onFreezeNow() {
    const ok = await dialog.confirm({
      title: t("freeze.title"),
      description: t("freeze.confirmNow"),
      confirmText: t("freeze.submitNow"),
      cancelText: tCommon("cancel"),
    });
    if (!ok) return;
    setPendingAction("freezeNow");
    try {
      const result = await freezeClock(environment.id, null);
      handleResult(result, {
        title: t("freeze.successTitle"),
        description: t("freeze.successDescriptionNow"),
      });
    } finally {
      setPendingAction(null);
    }
  }

  // The API has no unfreeze: traveling to the frozen instant resumes the
  // clock from there. Read the clock first: on a shared environment someone
  // may have stepped it since, and resuming from a stale instant would undo
  // their change.
  async function onResume() {
    setPendingAction("resume");
    try {
      const fresh = await getClockState(environment.id);
      if (!fresh.success) {
        toast.error(t("failureTitle"), { description: fresh.error });
        return;
      }
      setClock(fresh.data);
      if (!fresh.data.frozen) return;
      const frozenAt = fresh.data.now;
      const ok = await dialog.confirm({
        title: t("resume.title"),
        description: t("resume.confirm", {
          dateTime: format.dateTime(new Date(frozenAt), DATE_TIME_SECONDS),
        }),
        confirmText: t("resume.submit"),
        cancelText: tCommon("cancel"),
      });
      if (!ok) return;
      const result = await travelClock(environment.id, frozenAt);
      handleResult(result, { title: t("resume.successTitle") });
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
    setPendingAction(`advance:${direction}`);
    try {
      const duration = buildDuration(amount, advanceUnit, direction);
      const result = await advanceClock(environment.id, duration);
      if (!result.success) {
        toast.error(t("failureTitle"), { description: result.error });
        return;
      }
      setClock(result.data);
      const nowLabel = format.dateTime(
        new Date(result.data.now),
        DATE_TIME_SECONDS
      );
      toast.success(t("advance.successTitle"), {
        description: t("advance.successDescription", { dateTime: nowLabel }),
      });
    } finally {
      setPendingAction(null);
    }
  }

  async function onReset() {
    const ok = await dialog.confirm({
      title: t("reset.title"),
      description: t("reset.confirm"),
      confirmText: t("reset.submit"),
      cancelText: tCommon("cancel"),
    });
    if (!ok) return;
    setPendingAction("reset");
    try {
      const result = await resetClock(environment.id);
      if (!result.success) {
        toast.error(t("failureTitle"), { description: result.error });
        return;
      }
      // DELETE /clock returns 204, so we need to refresh state explicitly.
      await refetchClock();
      toast.success(t("reset.successTitle"), {
        description: t("reset.successDescription"),
      });
    } finally {
      setPendingAction(null);
    }
  }

  const canRunOps = useProjectCan({ clock: ["control"] });
  // Don't act on a clock whose state we haven't seen yet.
  // Pending covers a first read paused offline, which isn't fetching.
  const clockUnknown = clockQuery.isPending;
  const anyPending = pendingAction !== null || !canRunOps || clockUnknown;
  const isFrozen = clock?.frozen === true;
  const advancing =
    pendingAction === "advance:forward"
      ? "forward"
      : pendingAction === "advance:backward"
        ? "backward"
        : null;

  return (
    <div className="flex flex-col gap-6">
      <ClockCard
        mode="api"
        clock={clock}
        clockError={clockError}
        clockLoading={clockLoading}
        disabled={anyPending}
        resetting={pendingAction === "reset"}
        onRefresh={() => void refreshClock()}
        onReset={onReset}
        controls={
          !clock ? undefined : isFrozen ? (
            <>
              <AdvanceFields
                idPrefix="api"
                amount={advanceAmount}
                unit={advanceUnit}
                disabled={anyPending}
                submitting={advancing}
                onAmountChange={setAdvanceAmount}
                onUnitChange={setAdvanceUnit}
                onSubmit={onAdvance}
              />
              <Button
                variant="outline"
                onClick={onResume}
                disabled={anyPending}
              >
                <Play data-icon="inline-start" />
                {pendingAction === "resume"
                  ? t("resume.submitting")
                  : t("resume.submit")}
              </Button>
            </>
          ) : (
            <Button
              variant="outline"
              onClick={onFreezeNow}
              disabled={anyPending}
            >
              <Snowflake data-icon="inline-start" />
              {pendingAction === "freezeNow"
                ? t("freeze.submitting")
                : t("freeze.submitNow")}
            </Button>
          )
        }
      />

      <Card>
        <CardHeader>
          <CardTitle>{t("target.title")}</CardTitle>
          <CardDescription>{t("target.description")}</CardDescription>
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
              idPrefix="mock-time-api"
              fit
            />
            <div className="flex gap-2">
              <Button onClick={onTravel} disabled={anyPending}>
                <CalendarClock data-icon="inline-start" />
                {pendingAction === "travel"
                  ? t("travel.submitting")
                  : t("travel.submit")}
              </Button>
              <Button
                variant="outline"
                onClick={onFreezeAt}
                disabled={anyPending}
              >
                <Snowflake data-icon="inline-start" />
                {pendingAction === "freezeAt"
                  ? t("freeze.submitting")
                  : t("freeze.submitAt")}
              </Button>
            </div>
          </div>
          <BrowserZoneHint />
        </CardContent>
      </Card>
    </div>
  );
}
