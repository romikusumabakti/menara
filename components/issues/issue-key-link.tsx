import { Component, type ReactNode, Suspense, use, useState } from "react";
import { useTranslations } from "use-intl";
import {
  type IssueType,
  type Priority,
  STATUS_DOT,
  type Status,
  TypeIcon,
} from "@/components/issues-board";
import { PriorityIcon } from "@/components/priority-icon";
import {
  PreviewCard,
  PreviewCardContent,
  PreviewCardTrigger,
} from "@/components/ui/preview-card";
import { Skeleton } from "@/components/ui/skeleton";
import { UserAvatar } from "@/components/user/user-avatar";
import { Link } from "@/i18n/navigation";
import type { IssueCard } from "@/lib/types";
import { cn } from "@/lib/utils";

// One in-flight or settled request per key, reused for 60 s, like the user
// card. Failures are evicted so the next hover retries.
const TTL_MS = 60_000;
const cache = new Map<string, { at: number; promise: Promise<IssueCard> }>();

function loadIssueCard(key: string): Promise<IssueCard> {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.promise;
  const promise = fetch(
    `/api/issues/get-issue-card?key=${encodeURIComponent(key)}`
  ).then((res) => {
    if (!res.ok) throw new Error(`issue card ${res.status}`);
    return res.json() as Promise<IssueCard>;
  });
  promise.catch(() => cache.delete(key));
  cache.set(key, { at: Date.now(), promise });
  return promise;
}

class CardBoundary extends Component<
  { resetKey: unknown; fallback: ReactNode; children: ReactNode },
  { failed: boolean }
> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  componentDidUpdate(prev: { resetKey: unknown }) {
    if (this.state.failed && prev.resetKey !== this.props.resetKey)
      this.setState({ failed: false });
  }
  render() {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}

/** The card's body: key, title, project, status, type, priority, assignee. */
export function IssueCardBody({ promise }: { promise: Promise<IssueCard> }) {
  const t = useTranslations("issues");
  const card = use(promise);
  const status = card.status as Status;
  const priority = card.priority as Priority;
  return (
    <div className="flex w-72 flex-col gap-2 text-sm">
      <div className="flex items-center gap-2 text-xs text-muted-foreground">
        <TypeIcon type={card.type as IssueType} className="size-3.5" />
        <span className="font-mono">{card.key}</span>
        <span aria-hidden>·</span>
        <span className="truncate">{card.projectName}</span>
      </div>
      <p className="font-medium line-clamp-3">{card.title}</p>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
        <span className="flex items-center gap-1.5">
          <span className={cn("size-2 rounded-full", STATUS_DOT[status])} />
          {t(`status.${status}`)}
        </span>
        <span className="flex items-center gap-1.5">
          <PriorityIcon priority={priority} decorative />
          {t(`priority.${priority}`)}
        </span>
        <span className="flex min-w-0 items-center gap-1.5">
          {card.assignee ? (
            <>
              <UserAvatar user={card.assignee} size="xs" />
              <span className="truncate">{card.assignee.name}</span>
            </>
          ) : (
            <span className="text-muted-foreground">{t("unassigned")}</span>
          )}
        </span>
      </div>
    </div>
  );
}

function IssueCardSkeleton() {
  return (
    <div className="flex w-72 flex-col gap-2">
      <Skeleton className="h-3 w-24" />
      <Skeleton className="h-4 w-full" />
      <Skeleton className="h-3 w-40" />
    </div>
  );
}

/**
 * The card's content for a fetch in flight: the body once it loads; if it
 * fails (missing, or not visible to the viewer: the server answers 404 for
 * both) a link to open the issue instead of an empty popup.
 */
export function IssueCardContent({
  issueKey,
  promise,
}: {
  issueKey: string;
  promise: Promise<IssueCard>;
}) {
  const t = useTranslations("issues");
  return (
    <CardBoundary
      resetKey={promise}
      fallback={
        <Link
          href={`/issues/key/${issueKey}`}
          className="font-medium hover:underline"
        >
          {issueKey} · {t("openIssue")}
        </Link>
      }
    >
      <Suspense fallback={<IssueCardSkeleton />}>
        <IssueCardBody promise={promise} />
      </Suspense>
    </CardBoundary>
  );
}

/**
 * An issue key as a link to the issue, with a hover/focus card fetched on
 * intent (the counterpart of UserName for people). On touch a tap navigates.
 */
export function IssueKeyLink({
  issueKey,
  children,
  className,
}: {
  issueKey: string;
  children: ReactNode;
  className?: string;
}) {
  const [promise, setPromise] = useState<Promise<IssueCard> | null>(null);
  const prefetch = () => setPromise(loadIssueCard(issueKey));
  return (
    <PreviewCard onOpenChange={(open) => open && prefetch()}>
      <PreviewCardTrigger
        render={<Link href={`/issues/key/${issueKey}`} />}
        onPointerEnter={prefetch}
        onFocus={prefetch}
        className={className}
      >
        {children}
      </PreviewCardTrigger>
      <PreviewCardContent>
        {promise && <IssueCardContent issueKey={issueKey} promise={promise} />}
      </PreviewCardContent>
    </PreviewCard>
  );
}
