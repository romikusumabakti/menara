import { Bot, ShieldExclamationPoint } from "lucide-react";
import * as React from "react";
import { toast } from "sonner";
import { useNow, useTranslations } from "use-intl";
import { EnvironmentKindBadge } from "@/components/nav/environment-kind-badge";
import { RelativeTime } from "@/components/relative-time";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Link, useRouter } from "@/i18n/navigation";
import {
  SUMMARY_SECRET_CHANGED,
  SUMMARY_VALUE_REMOVED,
} from "@/lib/actions/types";
import { isStrongSignIn, STRONG_SIGN_IN_CODE } from "@/lib/sign-in-method";
import {
  type Approval,
  decideApproval,
  revokeApproval,
} from "@/web/api/approvals";
import { resetSession, useMe } from "@/web/api/session";
import { signOut } from "@/web/sign-out";

// One agent call waiting for its person (spec Goal 3): who asks, what it
// runs with which values, where, why it needs a person, and how long it
// waits. The approval page, the pending list and the Assistant's chat card
// (`compact`) all render this. Approve/Deny only while it is pending and
// unexpired; a `strong` approval on a weak session shows the strong sign-in
// guidance in place of Approve (the server refuses it anyway). A list's card
// whose sealed params (a command) it does not carry sends the person to the
// approval's page to read them before approving.
//
// A strong-read grant (kind `strongReads`) says what it allows (reads that
// need a strong sign-in, for 30 minutes, nothing else) and, once approved,
// how long it stays active, with Revoke while it is.
//
// In a batch (`selection`, ApprovalBatch) the card carries a checkbox in
// its header and no footer: the batch's toolbar decides.

const TICK_MS = 1000;

export type ApprovalCardProps = {
  approval: Approval;
  /** Called with the decided approval after Approve, Deny or Revoke succeeds. */
  onDecided?: (approval: Approval) => void;
  /** The chat's smaller card. */
  compact?: boolean;
  /** Makes the title a link (the list links to each approval's page). */
  href?: string;
  /** A batch's item: a checkbox in the header, the footer left to the batch. */
  selection?: {
    checked: boolean;
    onCheckedChange: (checked: boolean) => void;
    disabled?: boolean;
  };
};

function countdown(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = String(total % 60).padStart(2, "0");
  return `${minutes}:${seconds}`;
}

export function ApprovalCard({
  approval,
  onDecided,
  compact = false,
  href,
  selection,
}: ApprovalCardProps) {
  const t = useTranslations("approvals");
  const tRoot = useTranslations();
  const tErrors = useTranslations("actionErrors");
  const me = useMe();
  const [busy, setBusy] = React.useState(false);
  const [strongRefused, setStrongRefused] = React.useState(false);

  const pending = approval.status === "pending";
  const grant = approval.kind === "strongReads";
  // An approved grant runs until its expiry (the decision plus 30 minutes).
  const granted =
    grant && approval.status === "approved" && !approval.revokedAt;
  const now = useNow({
    updateInterval: pending || granted ? TICK_MS : undefined,
  });
  const left = new Date(approval.expiresAt).getTime() - now.getTime();
  const lapsed = (pending || granted) && left <= 0;
  const active = granted && !lapsed;
  const status = lapsed ? "expired" : approval.status;
  // A grant's row always carries its minutes (the store's grant summary).
  const minutes = Number(approval.summary.params.minutes);
  const needsStrongSignIn =
    strongRefused ||
    (approval.strong && !isStrongSignIn(me?.session.signInMethod));

  const { titleKey, params, target } = approval.summary;
  const hidden = approval.summary.hidden ?? [];
  const title = tRoot.has(titleKey as never)
    ? tRoot(titleKey as never, params as never)
    : approval.actionId;
  // A grant's only param (its minutes) is worded by its scope text.
  const entries = grant ? [] : Object.entries(params);
  // A write-only field shows only that it changes; a cleared one, removed.
  const shown = (value: string | number) =>
    value === SUMMARY_SECRET_CHANGED
      ? t("valueChanged")
      : value === SUMMARY_VALUE_REMOVED
        ? t("valueRemoved")
        : String(value);

  async function decide(decision: "approve" | "deny") {
    setBusy(true);
    try {
      const result = await decideApproval(approval.id, decision);
      if (result.success) {
        toast.success(
          decision === "deny"
            ? t("denied")
            : grant
              ? t("grant.approved", { minutes })
              : t("approved")
        );
        onDecided?.(result.approval);
        return;
      }
      if (result.code === STRONG_SIGN_IN_CODE) {
        setStrongRefused(true);
        return;
      }
      toast.error(
        result.code && tErrors.has(result.code as never)
          ? tErrors(result.code as never, result.params as never)
          : result.message || t("decideFailed")
      );
    } finally {
      setBusy(false);
    }
  }

  async function revoke() {
    setBusy(true);
    try {
      const result = await revokeApproval(approval.id);
      if (result.success) {
        toast.success(t("revoked"));
        onDecided?.(result.approval);
        return;
      }
      toast.error(
        result.code && tErrors.has(result.code as never)
          ? tErrors(result.code as never, result.params as never)
          : result.message || t("revokeFailed")
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card size={compact ? "sm" : "default"} data-status={status}>
      <CardHeader>
        <CardTitle className="flex items-start gap-2 break-words">
          {selection ? (
            <Checkbox
              className="mt-0.5"
              aria-label={title}
              checked={selection.checked}
              disabled={selection.disabled}
              onCheckedChange={(checked) => selection.onCheckedChange(checked)}
            />
          ) : null}
          {href ? (
            <Link href={href} className="hover:underline">
              {title}
            </Link>
          ) : (
            title
          )}
        </CardTitle>
        <CardDescription className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
          <Bot className="size-3.5" aria-hidden />
          <span>
            {t("requestedBy", {
              channel: approval.channel,
              client: approval.clientName ?? "",
            })}
          </span>
          <span aria-hidden>·</span>
          <RelativeTime date={approval.createdAt} />
        </CardDescription>
        <CardAction>
          {status === "pending" ? (
            <Badge variant="outline" className="tabular-nums">
              {t("expiresIn", { time: countdown(left) })}
            </Badge>
          ) : active ? (
            <Badge variant="secondary" className="tabular-nums">
              {t("grant.activeFor", { time: countdown(left) })}
            </Badge>
          ) : (
            <Badge
              variant={status === "approved" ? "secondary" : "outline"}
              className={
                status === "denied" || status === "expired"
                  ? "text-muted-foreground"
                  : undefined
              }
            >
              {t(`status.${status}`)}
            </Badge>
          )}
        </CardAction>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        {grant ? (
          <p className="text-pretty">
            {t("grant.scope", {
              minutes,
              channel: approval.channel,
              client: approval.clientName ?? "",
            })}
          </p>
        ) : null}
        <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5">
          {approval.environment ? (
            <>
              <dt className="text-muted-foreground">{t("environment")}</dt>
              <dd className="flex min-w-0 items-center gap-2">
                <span className="truncate">{approval.environment.name}</span>
                <EnvironmentKindBadge kind={approval.environment.kind} />
              </dd>
            </>
          ) : null}
          {target && !entries.some(([, value]) => value === target) ? (
            <>
              <dt className="text-muted-foreground">{t("target")}</dt>
              <dd className="min-w-0 break-words">{target}</dd>
            </>
          ) : null}
          {entries.map(([key, value]) => (
            <React.Fragment key={key}>
              <dt className="font-mono text-xs leading-5 text-muted-foreground">
                {key}
              </dt>
              {/* Multi-line values (a SQL script, a command, a file) keep their lines; a long one scrolls. */}
              <dd className="max-h-96 min-w-0 overflow-y-auto whitespace-pre-wrap break-words font-mono text-xs leading-5">
                {shown(value)}
              </dd>
            </React.Fragment>
          ))}
        </dl>
        {approval.reasons.length > 0 ? (
          <div className="flex flex-col gap-1.5">
            <span className="text-xs font-medium text-muted-foreground">
              {t("reasonsLabel")}
            </span>
            <ul className="flex flex-wrap gap-1.5">
              {approval.reasons.map((reason) => (
                <li key={reason}>
                  <Badge variant="secondary">
                    {t.has(`reasons.${reason}` as never)
                      ? t(`reasons.${reason}` as never)
                      : reason}
                  </Badge>
                </li>
              ))}
            </ul>
          </div>
        ) : null}
        {pending && !lapsed && hidden.length > 0 ? (
          <p className="text-pretty text-muted-foreground">
            {t("openToReview", { fields: hidden.join(", ") })}
          </p>
        ) : null}
        {!selection && pending && !lapsed && needsStrongSignIn ? (
          <StrongSignInGuidance redirectPath={`/approvals/${approval.id}`} />
        ) : null}
      </CardContent>
      {selection ? null : pending ? (
        <CardFooter className="justify-end gap-2">
          <Button
            variant="outline"
            size={compact ? "sm" : "default"}
            disabled={busy || lapsed}
            onClick={() => decide("deny")}
          >
            {t("deny")}
          </Button>
          {hidden.length > 0 ? (
            <Button
              size={compact ? "sm" : "default"}
              nativeButton={false}
              render={<Link href={href ?? `/approvals/${approval.id}`} />}
            >
              {t("review")}
            </Button>
          ) : needsStrongSignIn ? null : (
            <Button
              size={compact ? "sm" : "default"}
              disabled={busy || lapsed}
              onClick={() => decide("approve")}
            >
              {t("approve")}
            </Button>
          )}
        </CardFooter>
      ) : active ? (
        <CardFooter className="justify-end gap-2">
          <Button
            variant="destructive"
            size={compact ? "sm" : "default"}
            disabled={busy}
            onClick={revoke}
          >
            {t("revoke")}
          </Button>
        </CardFooter>
      ) : null}
    </Card>
  );
}

/**
 * The weak-session guidance (the same words the API client shows for a
 * `strong_sign_in_required` refusal), with the two ways out; signing in again
 * comes back to `redirectPath` (the approval's page).
 */
export function StrongSignInGuidance({
  redirectPath,
}: {
  redirectPath: string;
}) {
  const t = useTranslations("strongSignIn");
  const router = useRouter();

  async function signInAgain() {
    await signOut();
    await resetSession();
    const back = encodeURIComponent(redirectPath);
    router.push(`/sign-in?redirect=${back}`);
  }

  return (
    <Alert>
      <ShieldExclamationPoint />
      <AlertDescription className="text-foreground">
        <p>{t("refusal")}</p>
        <div className="flex flex-wrap gap-2 pt-1">
          <Button
            size="sm"
            variant="outline"
            nativeButton={false}
            render={<Link href="/account?tab=security" />}
          >
            {t("setUp")}
          </Button>
          <Button size="sm" variant="outline" onClick={signInAgain}>
            {t("signInAgain")}
          </Button>
        </div>
      </AlertDescription>
    </Alert>
  );
}
