import { Clock, RefreshCw, RotateCcw } from "lucide-react";
import * as React from "react";
import { useLocale, useTranslations } from "use-intl";
import { BrowserZoneHint } from "@/components/date-time-picker";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardAction,
  CardContent,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { getDateFnsLocale } from "@/lib/date-fns-locale";
import { cn } from "@/lib/utils";
import type { ClockState } from "@/web/api/mock-time";
import { ClockOffset, LiveClockFace } from "./live-clock";

/**
 * The environment's clock: its live time and state on one line, Refresh, Reset
 * to real time, and the controls that fit the clock's state (`controls`).
 * In API mode Reset shows only while the clock is mocked or frozen. Legacy
 * mode (server clock over SSH) always offers it: only Reset turns NTP back on,
 * and "mocked" there is a drift guess that misses a small step or a run that
 * failed after turning NTP off. While the clock looks real (or can't be read)
 * it reads as a plain "Resync with NTP".
 *
 * `primary` (Set date & time, see `SetDateTime`) comes right after the
 * clock's state: Travel is what people use most, so it needs no scroll. It
 * shows while the clock loads (its buttons wait for the read) and under a read
 * error too: Travel doesn't need the read.
 *
 * `controls` show after it, and under a read error too: legacy Step
 * doesn't need the read (API mode passes none without a clock).
 */
export function ClockCard({
  mode,
  clock,
  clockError,
  clockLoading,
  disabled,
  resetting,
  onRefresh,
  onReset,
  primary,
  controls,
}: {
  mode: "api" | "legacy";
  clock: ClockState | null;
  clockError: string | null;
  clockLoading: boolean;
  disabled: boolean;
  resetting: boolean;
  onRefresh: () => void;
  onReset: () => void;
  /** The card's main action (Set date & time), under the clock's status. */
  primary?: React.ReactNode;
  /** The actions that fit the clock's current state, after `primary`. */
  controls?: React.ReactNode;
}) {
  const t = useTranslations("mockTime");
  const locale = useLocale();
  const dateFnsLocale = getDateFnsLocale(locale);

  const isApi = mode === "api";
  const isMocked = clock?.mocked === true;
  const isFrozen = clock?.frozen === true;
  const overridden = isMocked || isFrozen;
  const showReset = overridden || !isApi;
  // The first read (or a re-read after an error) has nothing to show yet.
  const reading = clockLoading && !clock;

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex flex-wrap items-center gap-2">
          <Clock className="size-4 text-muted-foreground" />
          {t("clockState.title")}
        </CardTitle>
        <CardAction className="flex flex-wrap justify-end gap-2">
          <Button
            variant="ghost"
            size="sm"
            onClick={onRefresh}
            disabled={disabled || clockLoading}
          >
            <RefreshCw
              data-icon="inline-start"
              className={cn(clockLoading && "animate-spin")}
            />
            {t("clockState.refresh")}
          </Button>
          {showReset ? (
            <Button
              variant={overridden ? "destructive" : "outline"}
              size="sm"
              onClick={onReset}
              disabled={disabled}
            >
              <RotateCcw data-icon="inline-start" />
              {resetting
                ? t("reset.submitting")
                : overridden || isApi
                  ? t("reset.submit")
                  : t("reset.resync")}
            </Button>
          ) : null}
        </CardAction>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {reading ? (
          <div
            role="status"
            aria-label={t("clockState.loading")}
            className="flex flex-col gap-3"
          >
            <Skeleton className="h-8 w-72" />
            <Skeleton className="h-5 w-48" />
          </div>
        ) : clockError ? (
          <p className="text-sm text-destructive">
            {t("clockState.loadError")}: {clockError}
          </p>
        ) : clock ? (
          <div className="flex flex-col gap-2">
            <LiveClockFace
              now={clock.now}
              frozen={isApi ? clock.frozen : undefined}
            />
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
              <p data-slot="clock-status" className="flex items-center gap-2">
                <span
                  aria-hidden
                  className={cn(
                    "size-2 shrink-0 rounded-full",
                    isMocked ? "bg-primary" : "bg-muted-foreground/50"
                  )}
                />
                <span className="tabular-nums">
                  {isMocked ? (
                    <>
                      {t("clockState.mocked")}
                      {" · "}
                      {isFrozen
                        ? t("clockState.frozen")
                        : t("clockState.running")}
                      {" · "}
                      <ClockOffset
                        now={clock.now}
                        frozen={clock.frozen}
                        dateFnsLocale={dateFnsLocale}
                      />
                    </>
                  ) : (
                    t("clockState.real")
                  )}
                </span>
              </p>
              <span className="text-xs text-muted-foreground">
                {t("via", { mode: isApi ? t("modeApi") : t("modeLegacy") })}
              </span>
            </div>
          </div>
        ) : null}
        {primary ? (
          // No divider when nothing precedes it (a first read paused offline).
          <div className="not-first:border-t not-first:pt-4">{primary}</div>
        ) : null}
        {controls && !reading && (clock || clockError) ? (
          <div className="flex flex-wrap items-end gap-2 border-t pt-4">
            {controls}
          </div>
        ) : null}
      </CardContent>
    </Card>
  );
}

/**
 * The Clock card's main action: pick a date and time, then the buttons that
 * act on it (`children`, the picker included), with the browser's zone below.
 */
export function SetDateTime({
  description,
  children,
}: {
  description: string;
  children: React.ReactNode;
}) {
  const t = useTranslations("mockTime");
  const headingId = React.useId();
  return (
    <section aria-labelledby={headingId} className="flex flex-col gap-3">
      <div className="flex flex-col gap-1">
        <h3 id={headingId} className="text-sm font-medium">
          {t("target.title")}
        </h3>
        <p className="text-sm text-muted-foreground">{description}</p>
      </div>
      <div className="flex flex-row flex-wrap items-end gap-2">{children}</div>
      <BrowserZoneHint />
    </section>
  );
}
