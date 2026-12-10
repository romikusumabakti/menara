import {
  Clock,
  RefreshCw,
  RotateCcw,
  ServerCog,
  TriangleExclamationPoint,
} from "lucide-react";
import { useLocale, useTranslations } from "use-intl";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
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
import { ClockOffset, LiveClock } from "./live-clock";

/**
 * The environment's clock: its live time and state, with Refresh and Reset to
 * real time. The API mode reports frozen/running and offers Reset only while
 * the clock is mocked or frozen; the legacy mode (server clock over SSH)
 * always offers it and warns that the whole server is affected.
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
}: {
  mode: "api" | "legacy";
  clock: ClockState | null;
  clockError: string | null;
  clockLoading: boolean;
  disabled: boolean;
  resetting: boolean;
  onRefresh: () => void;
  onReset: () => void;
}) {
  const t = useTranslations("mockTime");
  const locale = useLocale();
  const dateFnsLocale = getDateFnsLocale(locale);

  const isApi = mode === "api";
  const isMocked = clock?.mocked === true;
  const isFrozen = clock?.frozen === true;
  const showReset = !isApi || isMocked || isFrozen;

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex flex-wrap items-center gap-2">
          <Clock className="size-4 text-muted-foreground" />
          {t("clockState.title")}
          <Badge variant={isApi ? "outline" : "secondary"}>
            <ServerCog />
            {isApi ? t("modeApi") : t("modeLegacy")}
          </Badge>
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
              variant="destructive"
              size="sm"
              onClick={onReset}
              disabled={disabled}
            >
              <RotateCcw data-icon="inline-start" />
              {resetting ? t("reset.submitting") : t("reset.submit")}
            </Button>
          ) : null}
        </CardAction>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {isApi ? null : (
          <Alert>
            <TriangleExclamationPoint />
            <AlertDescription>{t("legacyWarning")}</AlertDescription>
          </Alert>
        )}
        {clockLoading && !clock ? (
          <div
            role="status"
            aria-label={t("clockState.loading")}
            className="flex flex-col gap-3"
          >
            <Skeleton className="h-8 w-64" />
            <div className="flex gap-2">
              <Skeleton className="h-5 w-16 rounded-full" />
              {isApi ? <Skeleton className="h-5 w-16 rounded-full" /> : null}
            </div>
          </div>
        ) : clockError ? (
          <p className="text-sm text-destructive">
            {t("clockState.loadError")}: {clockError}
          </p>
        ) : clock ? (
          <div className="flex flex-col gap-3">
            <p className="text-2xl font-semibold tabular-nums">
              <LiveClock
                now={clock.now}
                frozen={isApi ? clock.frozen : undefined}
              />
            </p>
            <div className="flex flex-wrap items-center gap-2">
              <Badge variant={isMocked ? "default" : "secondary"}>
                {isMocked ? t("clockState.mocked") : t("clockState.real")}
              </Badge>
              {isApi ? (
                <Badge variant={isFrozen ? "default" : "secondary"}>
                  {isFrozen ? t("clockState.frozen") : t("clockState.running")}
                </Badge>
              ) : null}
              {isMocked ? (
                <span className="text-muted-foreground tabular-nums">
                  <ClockOffset
                    now={clock.now}
                    frozen={clock.frozen}
                    dateFnsLocale={dateFnsLocale}
                  />
                </span>
              ) : null}
            </div>
          </div>
        ) : null}
      </CardContent>
    </Card>
  );
}
