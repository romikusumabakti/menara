import { CircleCheck, CircleX } from "lucide-react";
import { useTranslations } from "use-intl";
import { BrandLogo } from "@/components/brand-mark";
import { Link } from "@/i18n/navigation";
import type { ChatMessage, ChatSystem } from "@/lib/chat/types";
import { runHref } from "@/lib/nav-path";
import { cn } from "@/lib/utils";

/**
 * What the message is about if Menara posted it and this tab can word it, else
 * null: then it is like any other and shows its `body`. The server may be newer
 * or older than the tab.
 */
export const systemOf = ({
  system,
}: Pick<ChatMessage, "system">): ChatSystem | null =>
  system?.type === "deploy" ? system : null;

/** Words for a message by Menara itself: its name, its parts, all of it. */
export function useSystemWords() {
  const t = useTranslations("chat");
  const tApp = useTranslations("app");
  const tPeople = useTranslations("people");
  const resultOf = ({ result, rollback }: ChatSystem) => {
    if (result === "failed") {
      return rollback ? t("rollbackFailed") : t("deployFailed");
    }
    return rollback ? t("rollbackDone") : t("deployDone");
  };
  const starterOf = ({ startedBy }: ChatSystem) =>
    startedBy
      ? t("startedBy", { name: startedBy.name ?? tPeople("deletedUser") })
      : t("startedAutomatically");
  return {
    /** In place of an author. */
    name: () => tApp("name"),
    resultOf,
    starterOf,
    textOf: (system: ChatSystem) =>
      t("deployText", {
        result: resultOf(system),
        what: [system.environment, system.component, system.version].join(
          " · "
        ),
        starter: starterOf(system),
      }),
  };
}

/** In place of the picture of an author. Still: a channel may be full of it. */
export function SystemAvatar() {
  return <BrandLogo className="mt-0.5 [&_.brand-part]:animate-none!" />;
}

/** The result, what was deployed where, who started it and the way to its run. */
export function SystemBody({ system }: { system: ChatSystem }) {
  const t = useTranslations("chat");
  const { resultOf, starterOf } = useSystemWords();
  const hasFailed = system.result === "failed";
  const Icon = hasFailed ? CircleX : CircleCheck;
  const { environment, component, version, projectKey, envSlug, runId } =
    system;
  return (
    <div className="flex min-w-0 flex-col gap-0.5 text-sm">
      <p
        className={cn(
          "flex items-center gap-1.5 font-medium",
          hasFailed ? "text-destructive" : "text-success"
        )}
      >
        <Icon aria-hidden className="size-4 shrink-0" />
        {resultOf(system)}
      </p>
      <p className="wrap-anywhere">
        <bdi>{environment}</bdi> · <bdi>{component}</bdi> · <bdi>{version}</bdi>
      </p>
      <p className="text-xs wrap-anywhere text-muted-foreground">
        {starterOf(system)} ·{" "}
        <Link
          href={runHref(`/${projectKey}/${envSlug}`, runId)}
          className="rounded-sm text-foreground underline underline-offset-4 outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
        >
          {t("viewRun")}
        </Link>
      </p>
    </div>
  );
}
