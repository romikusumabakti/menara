import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ExternalLink, Hourglass, Play } from "lucide-react";
import * as React from "react";
import { toast } from "sonner";
import { useTranslations } from "use-intl";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import {
  componentPipelinesQuery,
  startComponentBuild,
} from "@/web/api/service-catalog";

/**
 * Shown while the target is flagged `deploy_next_build`: provisioning found no
 * build of the branch, so the next one that arrives is deployed once.
 */
export function WaitingForFirstBuild({ branch }: { branch: string }) {
  const t = useTranslations("deploys");
  return (
    <p
      role="status"
      className="flex items-center gap-1.5 text-sm text-muted-foreground"
    >
      <Hourglass className="size-4 shrink-0" />
      {t("waitingForFirstBuild", { branch })}
    </p>
  );
}

/**
 * The branch's first build while none has arrived yet: the pipeline already
 * queued or running in Woodpecker (from the "In CI" list, which polls while
 * one is active), or else Start build for a caller who runs deploys. The
 * server decides who may start one: admins, and callers who run deploys
 * where a target deploys this branch.
 */
export function FirstBuild({
  componentKey,
  branch,
  canStart,
  deploysOnArrival,
}: {
  componentKey: string;
  branch: string;
  canStart: boolean;
  // Auto-deploy is on or the next build is flagged to deploy once.
  deploysOnArrival: boolean;
}) {
  const t = useTranslations("deploys");
  const tCommon = useTranslations("common");
  const queryClient = useQueryClient();
  const [starting, setStarting] = React.useState(false);
  const pipelinesQuery = componentPipelinesQuery(componentKey, branch);
  // The newest queued or running pipeline; null once there is none.
  const { data: active } = useQuery({
    ...pipelinesQuery,
    select: (data) =>
      data.pipelines.find(
        (p) => p.state === "waiting" || p.state === "building"
      ) ?? null,
  });

  // A pipeline that just ended may have delivered the build: re-read them.
  const wasActive = React.useRef(false);
  React.useEffect(() => {
    if (active) {
      wasActive.current = true;
    } else if (active === null && wasActive.current) {
      wasActive.current = false;
      queryClient.invalidateQueries({ queryKey: ["deploys"] });
    }
  }, [active, queryClient]);

  async function onStart() {
    setStarting(true);
    try {
      const { number } = await startComponentBuild(componentKey, branch);
      toast.success(t("buildStarted", { number }));
      queryClient.invalidateQueries({ queryKey: ["deploys"] });
      await queryClient.invalidateQueries({
        queryKey: pipelinesQuery.queryKey,
      });
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : tCommon("errorGeneric")
      );
    } finally {
      setStarting(false);
    }
  }

  if (active) {
    const label = t("buildRunning", { number: active.number });
    return (
      <p
        role="status"
        className="flex items-center gap-1.5 text-sm text-muted-foreground"
      >
        <Spinner className="shrink-0" aria-hidden />
        {active.url ? (
          <a
            href={active.url}
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1 hover:text-foreground"
          >
            {label}
            <ExternalLink className="size-3.5" aria-hidden />
          </a>
        ) : (
          label
        )}
      </p>
    );
  }

  if (!canStart) return null;
  return (
    <Button
      variant="outline"
      size="sm"
      disabled={starting}
      title={t(deploysOnArrival ? "startBuildHint" : "startBuildHintManual", {
        branch,
      })}
      onClick={onStart}
    >
      {starting ? (
        <Spinner data-icon="inline-start" aria-hidden />
      ) : (
        <Play data-icon="inline-start" />
      )}
      {t("startBuild")}
    </Button>
  );
}
