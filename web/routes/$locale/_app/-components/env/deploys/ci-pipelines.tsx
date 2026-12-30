import { useMutation, useQuery } from "@tanstack/react-query";
import {
  CircleCheck,
  CircleExclamationPoint,
  CirclePause,
  CircleStop,
  CircleX,
  ExternalLink,
  Hourglass,
  RotateCw,
  TriangleExclamationPoint,
} from "lucide-react";
import * as React from "react";
import { toast } from "sonner";
import { useNow, useTranslations } from "use-intl";
import { RelativeTime } from "@/components/relative-time";
import { Badge } from "@/components/ui/badge";
import { type RowAction, RowActions } from "@/components/ui/row-actions";
import { RowContextMenu } from "@/components/ui/row-context-menu";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";
import { ApiError } from "@/web/api/client";
import type { DeployTargetState } from "@/web/api/deploys";
import {
  type ComponentPipelineRow,
  cancelComponentPipeline,
  componentPipelinesQuery,
  isActivePipeline,
  type PipelineState,
  restartComponentPipeline,
} from "@/web/api/service-catalog";
import { DurationText, useDurationText } from "./deployment-parts";
import { ciSearchValue } from "./deploys-search";
import { INFO_BADGE, WARNING_BADGE } from "./timeline";
import { shortSha } from "./timeline-model";

const ELAPSED_TICK_MS = 1000;

/**
 * The "In CI" group of a target card: the source branch's pipelines that
 * have not become a registered build (spec D), newest first, each with its
 * state and a ⋯ menu (Open in Woodpecker; Cancel or Restart for whoever runs
 * deploys; the server checks again). Hidden while there are none and the CI
 * server answered; a muted line when it did not. A row opens its pipeline
 * (the `ci` search param).
 */
export function CiPipelines({
  target,
  canRun,
  onOpenPipeline,
}: {
  target: DeployTargetState;
  // The caller runs deploys here: Cancel and Restart are offered.
  canRun: boolean;
  // Called with the pipeline's `ci` search value.
  onOpenPipeline?: (ci: string) => void;
}) {
  const t = useTranslations("deploys.ci");
  const tDeploys = useTranslations("deploys");
  const errorText = usePipelineErrorText();
  const headingId = React.useId();
  const { componentKey, sourceBranch: branch } = target;
  const { data } = useQuery({
    ...componentPipelinesQuery(componentKey, branch),
    // A service without a repository has no pipelines to read.
    enabled: target.repoFullName !== null,
  });

  // The service-catalog mutation refetches the list (web/api/client.ts).
  const cancel = useMutation({
    mutationFn: (number: number) =>
      cancelComponentPipeline(componentKey, branch, number),
    onSuccess: ({ number }) => toast.success(t("canceledToast", { number })),
    onError: (error) => toast.error(errorText(error)),
  });
  const restart = useMutation({
    mutationFn: (number: number) =>
      restartComponentPipeline(componentKey, branch, number).then(
        ({ number: newNumber }) => ({ number, newNumber })
      ),
    onSuccess: (numbers) => toast.success(t("restartedToast", numbers)),
    onError: (error) => toast.error(errorText(error)),
  });
  const busy = cancel.isPending || restart.isPending;

  function pipelineActions(pipeline: ComponentPipelineRow): RowAction[] {
    const items: RowAction[] = [];
    if (pipeline.url) {
      items.push({
        label: t("openInWoodpecker"),
        icon: ExternalLink,
        href: pipeline.url,
        external: true,
        ariaLabel: `${t("openInWoodpecker")} ${tDeploys("opensInNewTab")}`,
      });
    }
    if (canRun && isActivePipeline(pipeline.state)) {
      items.push({
        label: t("cancel"),
        icon: CircleStop,
        onSelect: () => cancel.mutate(pipeline.number),
      });
    } else if (canRun) {
      items.push({
        label: t("restart"),
        icon: RotateCw,
        onSelect: () => restart.mutate(pipeline.number),
      });
    }
    return items;
  }

  if (!data || (data.pipelines.length === 0 && !data.ciUnavailable)) {
    return null;
  }

  return (
    <section
      aria-labelledby={headingId}
      data-slot="ci-pipelines"
      className="flex flex-col gap-1"
    >
      <h3
        id={headingId}
        className="px-2 text-xs font-medium text-muted-foreground"
      >
        {t("title")}
      </h3>
      {data.ciUnavailable && (
        <p className="px-2 text-sm text-muted-foreground">{t("unavailable")}</p>
      )}
      {data.pipelines.length > 0 && (
        <ul
          // biome-ignore lint/a11y/noRedundantRoles: list-none drops the list role in Safari.
          role="list"
          className="flex list-none flex-col divide-y"
        >
          {data.pipelines.map((pipeline) => (
            <PipelineRow
              key={pipeline.number}
              pipeline={pipeline}
              busy={busy}
              onOpen={
                onOpenPipeline
                  ? () =>
                      onOpenPipeline(ciSearchValue(target.id, pipeline.number))
                  : undefined
              }
              actions={pipelineActions(pipeline)}
            />
          ))}
        </ul>
      )}
    </section>
  );
}

/** A pipeline call's failure in words: its `actionErrors` code, else its message. */
export function usePipelineErrorText(): (error: unknown) => string {
  const tErrors = useTranslations("actionErrors");
  const tCommon = useTranslations("common");
  return (error) => {
    if (
      error instanceof ApiError &&
      error.code &&
      tErrors.has(error.code as never)
    ) {
      return tErrors(error.code as never);
    }
    return error instanceof Error && error.message
      ? error.message
      : tCommon("errorGeneric");
  };
}

// Laid out like a timeline row (timeline.tsx), so the columns line up.
function PipelineRow({
  pipeline,
  busy,
  onOpen,
  actions,
}: {
  pipeline: ComponentPipelineRow;
  busy: boolean;
  onOpen?: () => void;
  actions: RowAction[];
}) {
  const t = useTranslations("deploys.ci");
  const title = pipeline.message?.split("\n", 1)[0]?.trim() || null;
  const sha = shortSha(pipeline.commitSha);

  return (
    <RowContextMenu
      render={
        <li
          // biome-ignore lint/a11y/noRedundantRoles: list-none drops the list role in Safari.
          role="listitem"
          data-slot="ci-pipeline-row"
          data-number={pipeline.number}
          data-state={pipeline.state}
          className="relative flex flex-col gap-2 rounded-lg px-2 py-2 hover:bg-muted/50 md:@4xl/page:flex-row md:@4xl/page:items-center md:@4xl/page:gap-3"
        />
      }
    >
      {/* The whole row opens the pipeline; the menu sits above this layer. */}
      {onOpen && (
        <button
          type="button"
          aria-label={t("openPipeline", { number: pipeline.number })}
          className="absolute inset-0 rounded-lg outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
          onClick={onOpen}
        />
      )}
      {/* On a page narrower than 56rem the dot, main text and menu share
          line 1 and the rest wraps beneath; from there every child is a cell
          of the one row, whose fixed columns need that room. */}
      <div className="flex min-w-0 items-start gap-2 md:@4xl/page:contents">
        <span
          aria-hidden="true"
          className={cn(
            "mt-1.5 size-2 shrink-0 rounded-full md:@4xl/page:mt-0",
            STATE_DOT[pipeline.state]
          )}
        />
        <div className="flex min-w-0 flex-1 flex-col">
          <span
            data-slot="ci-pipeline-title"
            className="truncate text-sm font-medium"
            title={title ?? undefined}
          >
            {title ?? `#${pipeline.number}`}
          </span>
          <span className="flex min-w-0 items-center gap-1.5 font-mono text-xs text-muted-foreground">
            <span className="shrink-0">#{pipeline.number}</span>
            {sha && (
              <>
                <span aria-hidden="true">·</span>
                <code className="shrink-0" title={pipeline.commitSha}>
                  {sha}
                </code>
              </>
            )}
            {pipeline.author && (
              <>
                <span aria-hidden="true">·</span>
                <span className="truncate font-sans">{pipeline.author}</span>
              </>
            )}
          </span>
        </div>
        <div className="relative md:@4xl/page:order-last">
          <RowActions
            label={t("actionsLabel", { number: pipeline.number })}
            items={actions}
            disabled={busy}
          />
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 ps-4 md:@4xl/page:contents">
        <div className="flex min-w-0 flex-col items-start gap-1 md:@4xl/page:w-44 md:@4xl/page:shrink-0">
          <PipelineStateBadge state={pipeline.state} />
          <PipelineHint pipeline={pipeline} />
        </div>
        <span className="text-xs text-muted-foreground md:@4xl/page:w-56 md:@4xl/page:shrink-0">
          <PipelineDuration pipeline={pipeline} />
        </span>
        <span className="text-xs text-muted-foreground md:@4xl/page:w-24 md:@4xl/page:shrink-0 md:@4xl/page:text-sm">
          <RelativeTime
            date={
              pipeline.finishedAt ?? pipeline.startedAt ?? pipeline.createdAt
            }
          />
        </span>
      </div>
    </RowContextMenu>
  );
}

const STATE_DOT: Record<PipelineState, string> = {
  waiting: "bg-muted-foreground/50",
  building: "bg-sky-500",
  approval: "bg-amber-500",
  failed: "bg-destructive",
  error: "bg-destructive",
  canceled: "bg-muted-foreground/30",
  notRegistered: "bg-amber-500",
  registered: "bg-success",
};

/** A pipeline state as a badge: icon plus label. */
export function PipelineStateBadge({ state }: { state: PipelineState }) {
  const t = useTranslations("deploys.ci.state");
  const label = t(state);
  switch (state) {
    case "waiting":
      return (
        <Badge variant="secondary">
          <Hourglass data-icon="inline-start" />
          {label}
        </Badge>
      );
    case "building":
      return (
        <Badge className={INFO_BADGE}>
          <Spinner data-icon="inline-start" aria-hidden />
          {label}
        </Badge>
      );
    case "approval":
      return (
        <Badge className={WARNING_BADGE}>
          <CirclePause data-icon="inline-start" />
          {label}
        </Badge>
      );
    case "failed":
      return (
        <Badge variant="destructive">
          <CircleX data-icon="inline-start" />
          {label}
        </Badge>
      );
    case "error":
      return (
        <Badge variant="destructive">
          <CircleExclamationPoint data-icon="inline-start" />
          {label}
        </Badge>
      );
    case "canceled":
      return (
        <Badge variant="outline">
          <CircleStop data-icon="inline-start" />
          {label}
        </Badge>
      );
    case "notRegistered":
      return (
        <Badge className={WARNING_BADGE}>
          <TriangleExclamationPoint data-icon="inline-start" />
          {label}
        </Badge>
      );
    case "registered":
      return (
        <Badge className="border-transparent bg-success/15 text-success">
          <CircleCheck data-icon="inline-start" />
          {label}
        </Badge>
      );
  }
}

/**
 * What the state needs said beside it: the running or failed step, the
 * pipeline's error, a stalled queue, or why a success is not a build.
 */
export function PipelineHint({ pipeline }: { pipeline: ComponentPipelineRow }) {
  const t = useTranslations("deploys.ci");
  const text = (() => {
    switch (pipeline.state) {
      case "building":
        return pipeline.currentStep;
      case "failed":
        return pipeline.failedStep
          ? t("failedStep", {
              step: pipeline.failedStep.name,
              exitCode: pipeline.failedStep.exitCode,
            })
          : null;
      case "error":
        return pipeline.errorMessage;
      case "waiting":
        return pipeline.stalled ? t("stalled") : null;
      case "notRegistered":
        return t("notRegisteredHint");
      default:
        return null;
    }
  })();
  if (!text) return null;
  return (
    <span
      data-slot="ci-pipeline-hint"
      className="line-clamp-2 text-xs text-muted-foreground"
    >
      {text}
    </span>
  );
}

/**
 * Active: how long it has waited (queued) or run so far, ticking.
 * Finished: how long it ran.
 */
export function PipelineDuration({
  pipeline,
}: {
  pipeline: ComponentPipelineRow;
}) {
  if (isActivePipeline(pipeline.state)) {
    return (
      <ElapsedText
        from={
          pipeline.state === "building"
            ? (pipeline.startedAt ?? pipeline.createdAt)
            : pipeline.createdAt
        }
      />
    );
  }
  if (!pipeline.startedAt || !pipeline.finishedAt) return null;
  const ran = Date.parse(pipeline.finishedAt) - Date.parse(pipeline.startedAt);
  return ran >= 0 ? <DurationText ms={ran} /> : null;
}

/** Time since `from`, ticking every second while mounted. */
export function ElapsedText({ from }: { from: string }) {
  const now = useNow({ updateInterval: ELAPSED_TICK_MS });
  const duration = useDurationText();
  return duration(Math.max(0, now.getTime() - Date.parse(from)));
}
