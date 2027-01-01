import {
  Ban,
  CircleCheck,
  CircleX,
  Clock,
  LoaderCircle,
  type LucideIcon,
  SkipForward,
} from "lucide-react";
import { useTranslations } from "use-intl";
import { STATUS_DOT, TypeIcon } from "@/components/issues-board";
import { Link } from "@/i18n/navigation";
import type { ChatCard, ChatDeployResult } from "@/lib/chat/types";
import { cn } from "@/lib/utils";

/** Still: a channel may be full of them. */
const RESULT: Record<ChatDeployResult, { Icon: LucideIcon; color: string }> = {
  queued: { Icon: Clock, color: "text-muted-foreground" },
  running: { Icon: LoaderCircle, color: "text-muted-foreground" },
  success: { Icon: CircleCheck, color: "text-success" },
  failed: { Icon: CircleX, color: "text-destructive" },
  canceled: { Icon: Ban, color: "text-muted-foreground" },
  superseded: { Icon: SkipForward, color: "text-muted-foreground" },
};

/**
 * The issues and deploys a message links to, each a line that opens it. A card
 * is one line whatever is in it, so what the server says later moves nothing.
 */
export function MessageCards({
  cards,
}: {
  /** Missing from an older server. */
  cards: readonly ChatCard[] | undefined;
}) {
  const t = useTranslations("chat");
  if (!cards?.length) return null;
  return (
    <ul
      aria-label={t("messageCards")}
      className="my-0.5 flex min-w-0 flex-col items-start gap-1"
    >
      {cards.map((card) => (
        <li key={card.href} className="flex max-w-full">
          <Link
            href={card.href}
            className="flex h-8 min-w-0 items-center gap-2 rounded-md border bg-background px-2 text-sm outline-none hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/50"
          >
            {card.kind === "issue" && <IssueLine card={card} />}
            {card.kind === "deploy" && <DeployLine card={card} />}
          </Link>
        </li>
      ))}
    </ul>
  );
}

function IssueLine({
  card: { key, title, status, type },
}: {
  card: Extract<ChatCard, { kind: "issue" }>;
}) {
  const t = useTranslations("issues");
  return (
    <>
      <TypeIcon type={type} />
      <span className="shrink-0 font-mono text-xs text-muted-foreground">
        {key}
      </span>
      <bdi className="min-w-0 truncate font-medium" title={title}>
        {title}
      </bdi>
      <span className="flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
        <span
          aria-hidden
          className={cn("size-2 rounded-full", STATUS_DOT[status])}
        />
        {t(`status.${status}`)}
      </span>
    </>
  );
}

function DeployLine({
  card: { environment, version, component, result },
}: {
  card: Extract<ChatCard, { kind: "deploy" }>;
}) {
  const t = useTranslations("deploys.status");
  const { Icon, color } = RESULT[result];
  const components = component.join(", ");
  return (
    <>
      <Icon aria-hidden className={cn("size-4 shrink-0", color)} />
      <span
        className="min-w-0 truncate"
        title={[environment, components, version].join(" · ")}
      >
        <bdi className="font-medium">{environment}</bdi> ·{" "}
        <bdi>{components}</bdi> · <bdi>{version}</bdi>
      </span>
      <span className={cn("shrink-0 text-xs", color)}>{t(result)}</span>
    </>
  );
}
