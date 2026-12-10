import { useQuery } from "@tanstack/react-query";
import { ChevronDown, Clock, Info, RotateCcw } from "lucide-react";
import * as React from "react";
import { toast } from "sonner";
import { useFormatter, useTranslations } from "use-intl";
import { BrowserZoneHint, DateTimePicker } from "@/components/date-time-picker";
import { useDialog } from "@/components/dialog-provider";
import { useProjectCan } from "@/components/project-role";
import { useEnvPath, useRunToast } from "@/components/run-toasts";
import { Button } from "@/components/ui/button";
import { Separator } from "@/components/ui/separator";
import { browserTimeZone, DATE_TIME } from "@/lib/format-date";
import { cn } from "@/lib/utils";
import type { EnvironmentWithServers } from "@/web/api/environments";
import {
  advanceClockLegacy,
  getClockStateLegacyQuery,
  mockProjectTimeLegacy,
  resetClockLegacy,
} from "@/web/api/mock-time";
import { AdvanceFields } from "./advance-fields";
import { ClockStatePanel } from "./clock-state-panel";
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
  const clock = clockResult?.success ? clockResult.data : null;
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

  const [advancedOpen, setAdvancedOpen] = React.useState(false);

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
    const ok = await dialog.confirm({
      title: t("reset.title"),
      description: t("reset.confirmLegacy"),
      confirmText: t("reset.submit"),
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
      started(result.runId, t("reset.title"));
    } finally {
      setPendingAction(null);
    }
  }

  const canRunOps = useProjectCan({ clock: ["control"] });
  // Don't act on a clock whose state we haven't seen yet.
  const clockUnknown = clockLoading && !clock;
  const anyPending = pendingAction !== null || !canRunOps || clockUnknown;
  const advancing =
    pendingAction === "advance:forward"
      ? "forward"
      : pendingAction === "advance:backward"
        ? "backward"
        : null;

  return (
    <div className="flex flex-col gap-6">
      <div className="grid gap-6 lg:grid-cols-[minmax(0,20rem)_1fr] lg:items-start">
        <div className="flex flex-col gap-3 lg:sticky lg:top-0">
          <ClockStatePanel
            clock={clock}
            clockError={clockError}
            clockLoading={clockLoading}
            disabled={anyPending}
            sticky={false}
            onRefresh={() => void refreshClock()}
          >
            <Button
              variant="destructive"
              size="sm"
              className="self-start"
              onClick={onReset}
              disabled={anyPending}
            >
              <RotateCcw className="size-4" />
              {pendingAction === "reset"
                ? t("reset.submitting")
                : t("reset.submit")}
            </Button>
          </ClockStatePanel>
          <div className="flex items-start gap-2 rounded-md border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive">
            <Info className="size-4 shrink-0 mt-0.5" />
            <p>{t("legacyWarning")}</p>
          </div>
        </div>

        <div className="flex flex-col gap-6">
          <section className="flex flex-col gap-3">
            <header className="flex flex-col gap-1">
              <h3 className="text-sm font-medium">{t("travel.title")}</h3>
              <p className="text-xs text-muted-foreground">
                {t("travel.description")}
              </p>
            </header>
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
              />
              <Button onClick={onTravel} disabled={anyPending}>
                <Clock className="size-4" />
                {pendingAction === "travel"
                  ? t("travel.submitting")
                  : t("travel.submit")}
              </Button>
            </div>
            <BrowserZoneHint />
          </section>

          <Separator />

          <button
            type="button"
            onClick={() => setAdvancedOpen((v) => !v)}
            aria-expanded={advancedOpen}
            className="flex items-center gap-1 self-start text-sm text-muted-foreground hover:text-foreground"
          >
            <ChevronDown
              className={cn(
                "size-4 transition-transform",
                advancedOpen && "rotate-180"
              )}
            />
            {t("advancedOptions")}
          </button>

          {advancedOpen && (
            <section className="flex flex-col gap-3">
              <header className="flex flex-col gap-1">
                <h3 className="text-sm font-medium">{t("advance.title")}</h3>
                <p className="text-xs text-muted-foreground">
                  {t("advance.descriptionLegacy")}
                </p>
              </header>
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
            </section>
          )}
        </div>
      </div>
    </div>
  );
}
