import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  CircleCheck,
  CircleDashed,
  CircleExclamationPoint,
  CircleMinus,
  CirclePause,
  CircleStop,
  CircleX,
  ExternalLink,
  GitBranch,
  RotateCw,
} from "lucide-react";
import * as React from "react";
import { toast } from "sonner";
import { useLocale, useTranslations } from "use-intl";
import { useProjectCan } from "@/components/project-role";
import { RelativeTime } from "@/components/relative-time";
import { Button, buttonVariants } from "@/components/ui/button";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { Spinner } from "@/components/ui/spinner";
import { isRtlLocale, type Locale } from "@/i18n/locales";
import type { CiPipelineStatus } from "@/lib/ci/types";
import { cn } from "@/lib/utils";
import { ApiError } from "@/web/api/client";
import type { DeployTargetState } from "@/web/api/deploys";
import {
  type ComponentPipelineDetail,
  cancelComponentPipeline,
  componentPipelineQuery,
  componentPipelinesQuery,
  isActivePipeline,
  PIPELINE_DETAIL_POLL_MS,
  pipelineStepLogQuery,
  restartComponentPipeline,
} from "@/web/api/service-catalog";
import { AskAboutThisButton } from "@/web/components/assistant/ask-about-this";
import { useAssistantPanel } from "@/web/components/assistant/assistant-panel-provider";
import {
  type PagePlace,
  type PageSubject,
  usePageSubject,
} from "@/web/components/assistant/page-subject";
import {
  ElapsedText,
  PipelineDuration,
  PipelineHint,
  PipelineStateBadge,
  usePipelineErrorText,
} from "./ci-pipelines";
import { DurationText } from "./deployment-parts";
import { ciSearchValue, parseCiSearch } from "./deploys-search";
import { PipelineLog } from "./pipeline-log";
import { shortSha } from "./timeline-model";

type Workflow = ComponentPipelineDetail["workflows"][number];
type Step = Workflow["steps"][number];

/**
 * The CI pipeline the `ci` search param names, in a sheet at the inline
 * end: its state, commit and times with Cancel or Restart (spec D), its
 * steps grouped by workflow, and the selected step's log. While the
 * pipeline may still change, it and the log refetch every 3 s.
 */
export function PipelineSheet({
  ci,
  targets,
  place,
  onOpenPipeline,
  onClose,
}: {
  ci: string | undefined;
  targets: DeployTargetState[];
  // The targets' environment.
  place: PagePlace;
  // Shows another pipeline (a restart's new run), with its `ci` value.
  onOpenPipeline: (ci: string) => void;
  onClose: () => void;
}) {
  const locale = useLocale() as Locale;
  const opened = parseCiSearch(ci);
  // The last pipeline shown, so the sheet keeps its content while it closes.
  const [shown, setShown] = React.useState(opened);
  if (
    opened &&
    (opened.targetId !== shown?.targetId || opened.number !== shown?.number)
  ) {
    setShown(opened);
  }
  // "Ask about this" waits here until the sheet, which is modal, has closed:
  // by then the URL is without it too, and that change would have closed an
  // assistant opened before (a sheet itself on a small screen).
  const { ask } = useAssistantPanel();
  const [asking, setAsking] = React.useState<PageSubject | null>(null);
  const isOpen = opened !== null;
  // Opened again before it had closed: that question is off.
  React.useEffect(() => {
    if (isOpen) setAsking(null);
  }, [isOpen]);
  const target = shown
    ? targets.find((candidate) => candidate.id === shown.targetId)
    : undefined;

  return (
    <Sheet
      open={isOpen}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      onOpenChangeComplete={(open) => {
        if (open || !asking) return;
        setAsking(null);
        ask(asking);
      }}
    >
      <SheetContent
        side={isRtlLocale(locale) ? "left" : "right"}
        // The assistant's box takes the focus, not what had it before.
        finalFocus={asking ? false : undefined}
        className="gap-0 data-[side=left]:w-full data-[side=right]:w-full data-[side=left]:sm:max-w-2xl data-[side=right]:sm:max-w-2xl data-[side=left]:lg:max-w-5xl data-[side=right]:lg:max-w-5xl"
      >
        {shown &&
          (target ? (
            <PipelineDetail
              key={`${target.id}:${shown.number}`}
              open={isOpen}
              place={place}
              target={target}
              number={shown.number}
              onOpenPipeline={onOpenPipeline}
              onAsk={(subject) => {
                setAsking(subject);
                onClose();
              }}
            />
          ) : (
            <PipelineMissing number={shown.number} />
          ))}
      </SheetContent>
    </Sheet>
  );
}

// The header's padding leaves room for the sheet's close button, which the
// registry places at the physical right.
const HEADER_CLASS = "border-b pe-12";

function PipelineMissing({ number }: { number: number }) {
  const t = useTranslations("deploys.ci");
  const tErrors = useTranslations("actionErrors");
  return (
    <SheetHeader className={HEADER_CLASS}>
      <SheetTitle>{t("pipelineTitle", { number })}</SheetTitle>
      <SheetDescription>{tErrors("pipelineNotFound")}</SheetDescription>
    </SheetHeader>
  );
}

function PipelineDetail({
  open,
  place,
  target,
  number,
  onOpenPipeline,
  onAsk,
}: {
  // False while the sheet closes with its last content.
  open: boolean;
  place: PagePlace;
  target: DeployTargetState;
  number: number;
  onOpenPipeline: (ci: string) => void;
  // "Ask about this" was pressed.
  onAsk: (subject: PageSubject) => void;
}) {
  const t = useTranslations("deploys.ci");
  const tErrors = useTranslations("actionErrors");
  const errorText = usePipelineErrorText();
  const { componentKey, sourceBranch: branch } = target;
  const query = useQuery(componentPipelineQuery(componentKey, branch, number));
  const pipeline = query.data;
  const subject: PageSubject = {
    subject: { kind: "pipeline", targetId: target.id, number },
    label: `${componentKey} #${number}`,
    ...place,
  };
  usePageSubject(open && pipeline ? subject : null);
  const [selectedId, setSelectedId] = React.useState<number | null>(null);

  if (!pipeline) {
    const notFound =
      query.error instanceof ApiError && query.error.status === 404;
    return (
      <>
        <SheetHeader className={HEADER_CLASS}>
          <SheetTitle>{t("pipelineTitle", { number })}</SheetTitle>
          {query.isError && (
            <SheetDescription>
              {notFound ? tErrors("pipelineNotFound") : errorText(query.error)}
            </SheetDescription>
          )}
        </SheetHeader>
        {query.isPending && (
          <div className="flex flex-1 items-center justify-center">
            <Spinner className="size-6" />
          </div>
        )}
      </>
    );
  }

  const steps = pipeline.workflows.flatMap((workflow) => workflow.steps);
  const selected =
    steps.find((step) => step.id === selectedId) ?? defaultStep(steps);

  return (
    <>
      <PipelineHeader
        target={target}
        pipeline={pipeline}
        refetchError={query.isRefetchError ? query.error : null}
        onOpenPipeline={onOpenPipeline}
        askButton={
          <AskAboutThisButton subject={subject} size="sm" onAsk={onAsk} />
        }
      />
      <div className="flex min-h-0 flex-1 flex-col gap-4 p-4 lg:flex-row">
        <nav
          aria-label={t("steps")}
          className="max-h-48 shrink-0 overflow-y-auto lg:max-h-none lg:w-64"
        >
          {pipeline.workflows.length === 0 ? (
            <p className="px-2 text-sm text-muted-foreground">{t("noSteps")}</p>
          ) : (
            <div className="flex flex-col gap-3">
              {pipeline.workflows.map((workflow) => (
                <WorkflowSteps
                  key={workflow.id}
                  workflow={workflow}
                  selectedId={selected?.id ?? null}
                  onSelect={setSelectedId}
                />
              ))}
            </div>
          )}
        </nav>
        {selected && (
          <StepLog
            key={selected.id}
            target={target}
            pipeline={pipeline}
            step={selected}
          />
        )}
      </div>
    </>
  );
}

// The step a pipeline opens on: the failed one, else the running one, else
// the last.
function defaultStep(steps: Step[]): Step | undefined {
  return (
    steps.find((step) => step.state === "failure" || step.state === "error") ??
    steps.find((step) => step.state === "running") ??
    steps.at(-1)
  );
}

function PipelineHeader({
  target,
  pipeline,
  refetchError,
  onOpenPipeline,
  askButton,
}: {
  target: DeployTargetState;
  pipeline: ComponentPipelineDetail;
  // Set when the last refetch failed: the pipeline shown may be stale.
  refetchError: Error | null;
  onOpenPipeline: (ci: string) => void;
  askButton: React.ReactNode;
}) {
  const t = useTranslations("deploys.ci");
  const tDeploys = useTranslations("deploys");
  const errorText = usePipelineErrorText();
  const queryClient = useQueryClient();
  const canRun = useProjectCan({ deploy: ["run"] });
  const { componentKey, sourceBranch: branch } = target;
  const { number } = pipeline;
  const title = pipeline.message?.split("\n", 1)[0]?.trim() || null;
  const sha = shortSha(pipeline.commitSha);
  const active = isActivePipeline(pipeline.state);

  // A refusal means the sheet is behind (it finished, or was restarted
  // elsewhere): say so once and show what it is now. A success refetches
  // through the mutation itself (web/api/client.ts).
  function onActionError(error: unknown) {
    toast.error(errorText(error));
    if (error instanceof ApiError && error.status === 409) {
      void queryClient.invalidateQueries({
        queryKey: componentPipelineQuery(componentKey, branch, number).queryKey,
      });
      void queryClient.invalidateQueries({
        queryKey: componentPipelinesQuery(componentKey, branch).queryKey,
      });
    }
  }

  const cancel = useMutation({
    mutationFn: () => cancelComponentPipeline(componentKey, branch, number),
    onSuccess: () => toast.success(t("canceledToast", { number })),
    onError: onActionError,
  });
  const restart = useMutation({
    mutationFn: () => restartComponentPipeline(componentKey, branch, number),
    onSuccess: ({ number: newNumber }) => {
      toast.success(t("restartedToast", { number, newNumber }));
      onOpenPipeline(ciSearchValue(target.id, newNumber));
    },
    onError: onActionError,
  });
  const busy = cancel.isPending || restart.isPending || refetchError !== null;

  return (
    <SheetHeader
      data-slot="pipeline-sheet-header"
      className={cn(HEADER_CLASS, "gap-2")}
    >
      <div className="flex flex-wrap items-center gap-2">
        <PipelineStateBadge state={pipeline.state} />
        <span className="font-mono text-xs text-muted-foreground">
          #{number}
        </span>
      </div>
      <SheetTitle className="truncate text-base" title={title ?? undefined}>
        {title ?? t("pipelineTitle", { number })}
      </SheetTitle>
      <SheetDescription className="flex flex-wrap items-center gap-x-1.5 gap-y-1 text-xs">
        <span className="inline-flex min-w-0 items-center gap-1">
          <GitBranch className="size-3.5 shrink-0" aria-hidden="true" />
          <span className="truncate font-mono">{branch}</span>
        </span>
        {sha && (
          <>
            <span aria-hidden="true">·</span>
            <code className="font-mono" title={pipeline.commitSha}>
              {sha}
            </code>
          </>
        )}
        {pipeline.author && (
          <>
            <span aria-hidden="true">·</span>
            <span className="truncate">{pipeline.author}</span>
          </>
        )}
      </SheetDescription>
      {refetchError && (
        <p className="text-xs text-muted-foreground">
          {errorText(refetchError)}
        </p>
      )}
      <PipelineHint pipeline={pipeline} />
      <dl className="flex flex-wrap gap-x-6 gap-y-1 text-xs">
        <div className="flex gap-1.5">
          <dt className="text-muted-foreground">
            {pipeline.startedAt ? t("started") : t("queued")}
          </dt>
          <dd>
            <RelativeTime date={pipeline.startedAt ?? pipeline.createdAt} />
          </dd>
        </div>
        <div className="flex gap-1.5">
          <dt className="text-muted-foreground">{t("duration")}</dt>
          <dd className="tabular-nums">
            <PipelineDuration pipeline={pipeline} />
          </dd>
        </div>
      </dl>
      <div className="flex flex-wrap gap-2 pt-1 empty:hidden">
        {pipeline.url && (
          // A link styled as a button: Button's render prop would give it
          // role="button".
          <a
            href={pipeline.url}
            target="_blank"
            rel="noopener noreferrer"
            className={cn(buttonVariants({ variant: "outline", size: "sm" }))}
          >
            <ExternalLink data-icon="inline-start" />
            {t("openInWoodpecker")}
            <span className="sr-only"> {tDeploys("opensInNewTab")}</span>
          </a>
        )}
        {canRun &&
          (active ? (
            <Button
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={() => cancel.mutate()}
            >
              {cancel.isPending ? (
                <Spinner data-icon="inline-start" aria-hidden />
              ) : (
                <CircleStop data-icon="inline-start" />
              )}
              {t("cancel")}
            </Button>
          ) : (
            <Button
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={() => restart.mutate()}
            >
              {restart.isPending ? (
                <Spinner data-icon="inline-start" aria-hidden />
              ) : (
                <RotateCw data-icon="inline-start" />
              )}
              {t("restart")}
            </Button>
          ))}
        {askButton}
      </div>
    </SheetHeader>
  );
}

function WorkflowSteps({
  workflow,
  selectedId,
  onSelect,
}: {
  workflow: Workflow;
  selectedId: number | null;
  onSelect: (stepId: number) => void;
}) {
  const headingId = React.useId();
  return (
    <section
      data-slot="pipeline-workflow"
      aria-labelledby={headingId}
      className="flex flex-col gap-0.5"
    >
      <h3
        id={headingId}
        className="truncate px-2 text-xs font-medium text-muted-foreground"
      >
        {workflow.name}
      </h3>
      <ul
        // biome-ignore lint/a11y/noRedundantRoles: list-none drops the list role in Safari.
        role="list"
        className="flex list-none flex-col gap-0.5"
      >
        {workflow.steps.map((step) => (
          <li key={step.id}>
            <button
              type="button"
              data-slot="pipeline-step"
              data-state={step.state}
              aria-current={step.id === selectedId ? "true" : undefined}
              onClick={() => onSelect(step.id)}
              className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-start text-sm outline-none hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/50 aria-[current=true]:bg-muted aria-[current=true]:font-medium"
            >
              <StepStateIcon state={step.state} />
              <span className="min-w-0 flex-1 truncate">{step.name}</span>
              <span className="shrink-0 text-xs font-normal text-muted-foreground tabular-nums">
                <StepDuration step={step} />
              </span>
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

// A step's state as an icon; its label is for screen readers.
function StepStateIcon({ state }: { state: CiPipelineStatus }) {
  const t = useTranslations("deploys.ci.stepState");
  const icon = (() => {
    switch (state) {
      case "pending":
      case "created":
        return <CircleDashed className="text-muted-foreground" />;
      case "running":
        return <Spinner className="text-sky-500" aria-hidden />;
      case "success":
        return <CircleCheck className="text-success" />;
      case "failure":
        return <CircleX className="text-destructive" />;
      case "error":
        return <CircleExclamationPoint className="text-destructive" />;
      case "blocked":
        return <CirclePause className="text-amber-500" />;
      case "skipped":
        return <CircleMinus className="text-muted-foreground" />;
      case "killed":
      case "canceled":
      case "declined":
        return <CircleStop className="text-muted-foreground" />;
    }
  })();
  return (
    <span className="flex shrink-0 [&_svg]:size-4">
      <span aria-hidden="true" className="flex">
        {icon}
      </span>
      <span className="sr-only">{t(state)}</span>
    </span>
  );
}

function StepDuration({ step }: { step: Step }) {
  if (!step.startedAt) return null;
  if (step.state === "running") return <ElapsedText from={step.startedAt} />;
  if (!step.finishedAt) return null;
  const ran = Date.parse(step.finishedAt) - Date.parse(step.startedAt);
  return ran >= 0 ? <DurationText ms={ran} /> : null;
}

// States in which a step has no log to read (yet, or ever).
const NOT_STARTED: ReadonlySet<CiPipelineStatus> = new Set<CiPipelineStatus>([
  "pending",
  "created",
  "blocked",
]);
const STOPPED: ReadonlySet<CiPipelineStatus> = new Set<CiPipelineStatus>([
  "killed",
  "canceled",
  "declined",
]);

function StepLog({
  target,
  pipeline,
  step,
}: {
  target: DeployTargetState;
  pipeline: ComponentPipelineDetail;
  step: Step;
}) {
  const t = useTranslations("deploys.ci");
  const errorText = usePipelineErrorText();
  const notStarted = NOT_STARTED.has(step.state);
  const didNotRun =
    step.state === "skipped" || (STOPPED.has(step.state) && !step.startedAt);
  const log = useQuery({
    ...pipelineStepLogQuery(
      target.componentKey,
      target.sourceBranch,
      pipeline.number,
      step.id
    ),
    enabled: !notStarted && !didNotRun,
    refetchInterval: (query) =>
      query.state.status !== "error" && isActivePipeline(pipeline.state)
        ? PIPELINE_DETAIL_POLL_MS
        : false,
  });

  // A step that just finished may have written lines since the last poll.
  const { refetch } = log;
  const lastState = React.useRef(step.state);
  React.useEffect(() => {
    if (lastState.current === step.state) return;
    lastState.current = step.state;
    if (!NOT_STARTED.has(step.state)) void refetch();
  }, [step.state, refetch]);

  const message = notStarted
    ? t("stepNotStarted")
    : didNotRun
      ? t("stepSkipped")
      : log.isError
        ? errorText(log.error)
        : null;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {message ? (
        <p className="rounded-lg border px-3 py-2 text-sm text-muted-foreground">
          {message}
        </p>
      ) : log.data ? (
        <PipelineLog
          lines={log.data.lines}
          truncated={log.data.truncated}
          url={pipeline.url}
          label={t("logLabel", { step: step.name })}
        />
      ) : (
        <div className="flex flex-1 items-center justify-center rounded-lg border">
          <Spinner className="size-5" />
        </div>
      )}
    </div>
  );
}
