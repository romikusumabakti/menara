import { useQuery, useQueryClient } from "@tanstack/react-query";
import { addDays, startOfToday } from "date-fns";
import { Ellipsis, Lock, LockOpen, ShieldExclamationPoint } from "lucide-react";
import * as React from "react";
import { toast } from "sonner";
import { useFormatter, useTranslations } from "use-intl";
import { DateTimePicker } from "@/components/date-time-picker";
import { useProjectRole } from "@/components/project-role";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Field,
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldLabel,
  FieldLegend,
  FieldSet,
} from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import {
  canLock,
  canUnlock,
  defaultLockExpiry,
  LOCK_REASON_MAX,
  lockBannerActions,
  lockExpirySchema,
} from "@/lib/deploy/lock";
import { canOrg } from "@/lib/permissions";
import { ApiError } from "@/web/api/client";
import {
  forceUnlockEnvironment,
  getDeployLockQuery,
  lockEnvironment,
  unlockEnvironment,
} from "@/web/api/deploy-locks";
import { meQuery } from "@/web/api/session";

/** The environment's deploy lock, refetched while the page is open. */
export function useDeployLock(environmentId: string) {
  return useQuery({
    ...getDeployLockQuery(environmentId),
    refetchInterval: 30_000,
  });
}

/** The picker works in the browser's zone, to the minute. */
function toPickerValue(date: Date): Date {
  const value = new Date(date);
  value.setSeconds(0, 0);
  return value;
}

/** Small badge for the environment dashboard; nothing while unlocked. */
export function DeployLockBadge({ environmentId }: { environmentId: string }) {
  const t = useTranslations("deploys.lock");
  const lock = useDeployLock(environmentId).data?.lock;
  if (!lock) return null;
  return (
    <Badge variant="secondary">
      <Lock data-icon="inline-start" />
      {t("badge")}
    </Badge>
  );
}

const OPEN_TINT =
  "border-emerald-600/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400";
const LOCKED_TINT =
  "border-amber-600/30 bg-amber-500/10 text-amber-700 dark:text-amber-400";

/**
 * The lock state and its controls, for the Deploys page header. Who may do
 * what mirrors the server (lib/deploy/lock, server/services/deploy-locks); the
 * API enforces it anyway.
 */
export function DeployLockControl({
  environmentId,
  ownerId = null,
}: {
  environmentId: string;
  ownerId?: string | null;
}) {
  const t = useTranslations("deploys.lock");
  const format = useFormatter();
  const queryClient = useQueryClient();
  const state = useDeployLock(environmentId).data;
  const me = useQuery(meQuery()).data;
  const role = useProjectRole();
  const [dialog, setDialog] = React.useState<"lock" | "force" | null>(null);
  const [busy, setBusy] = React.useState(false);

  if (!state) return null;
  const lock = state.lock;
  const userId = me?.user.id;
  const isOwner = ownerId !== null && ownerId === userId;
  const mayLock = canLock(role, isOwner);
  const mayUnlock =
    lock !== null && canUnlock(isOwner, lock.lockedBy?.id === userId);
  const mayForce =
    lock !== null && canOrg(me?.orgRole, { integration: ["manage"] });
  const actions = lockBannerActions({ mayLock, mayUnlock, mayForce });
  const held = state.heldCount;

  function refresh() {
    queryClient.invalidateQueries({ queryKey: ["deploy-locks"] });
    queryClient.invalidateQueries({ queryKey: ["deploys"] });
  }

  function fail(error: unknown) {
    toast.error(
      error instanceof ApiError || error instanceof Error
        ? error.message
        : t("failed")
    );
    refresh();
  }

  async function onUnlock() {
    setBusy(true);
    try {
      await unlockEnvironment(environmentId);
      toast.success(t("unlocked"));
      refresh();
    } catch (error) {
      fail(error);
    } finally {
      setBusy(false);
    }
  }

  const dialogs = (
    <>
      <LockDialog
        open={dialog === "lock"}
        onOpenChange={(open) => !open && setDialog(null)}
        environmentId={environmentId}
        initialReason={lock?.reason ?? ""}
        initialExpiry={lock?.expiresAt ?? null}
        onDone={refresh}
      />
      <ForceUnlockDialog
        open={dialog === "force"}
        onOpenChange={(open) => !open && setDialog(null)}
        environmentId={environmentId}
        onDone={refresh}
      />
    </>
  );

  if (!lock) {
    if (!mayLock && held === 0) return null;
    return (
      <div className="flex items-center gap-2">
        <Badge variant="outline" className={OPEN_TINT}>
          <LockOpen data-icon="inline-start" />
          {held > 0 ? t("openHeld", { count: held }) : t("open")}
        </Badge>
        {mayLock && (
          <Button variant="outline" onClick={() => setDialog("lock")}>
            <Lock data-icon="inline-start" />
            {t("lock")}
          </Button>
        )}
        {dialogs}
      </div>
    );
  }

  return (
    <div className="flex items-center gap-2">
      <Popover>
        <PopoverTrigger
          render={
            <Badge
              variant="outline"
              className={`cursor-pointer ${LOCKED_TINT}`}
              render={<button type="button" />}
            />
          }
        >
          <Lock data-icon="inline-start" />
          {held > 0 ? t("lockedStateHeld", { count: held }) : t("lockedState")}
        </PopoverTrigger>
        <PopoverContent align="end" className="w-80">
          <p>
            {lock.reason === null
              ? t("lockedByNoReason", {
                  name: lock.lockedBy?.name || t("holderUnknown"),
                })
              : t("lockedBy", {
                  name: lock.lockedBy?.name || t("holderUnknown"),
                  reason: lock.reason,
                })}
          </p>
          <p className="text-muted-foreground">
            {t("until", {
              expiresAt: format.dateTime(new Date(lock.expiresAt), {
                timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
                dateStyle: "medium",
                timeStyle: "short",
              }),
            })}{" "}
            {t("heldBuilds", { count: held })}
          </p>
        </PopoverContent>
      </Popover>
      {actions.unlock && (
        <Button variant="outline" disabled={busy} onClick={onUnlock}>
          <LockOpen data-icon="inline-start" />
          {t("unlock")}
        </Button>
      )}
      {(actions.edit || actions.force) && (
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <Button
                variant="outline"
                size="icon"
                aria-label={t("moreActions")}
              />
            }
          >
            <Ellipsis />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            {actions.edit && (
              <DropdownMenuItem onClick={() => setDialog("lock")}>
                {t("edit")}
              </DropdownMenuItem>
            )}
            {actions.force && (
              <DropdownMenuItem
                variant="destructive"
                onClick={() => setDialog("force")}
              >
                <ShieldExclamationPoint />
                {t("forceUnlock")}
              </DropdownMenuItem>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
      {dialogs}
    </div>
  );
}

function LockDialog({
  open,
  onOpenChange,
  environmentId,
  initialReason,
  initialExpiry,
  onDone,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  environmentId: string;
  initialReason: string;
  initialExpiry: string | null;
  onDone: () => void;
}) {
  const t = useTranslations("deploys.lock");
  const tCommon = useTranslations("common");
  const tErrors = useTranslations("actionErrors");
  const [reason, setReason] = React.useState("");
  const [expiry, setExpiry] = React.useState<Date | null>(null);
  const [errors, setErrors] = React.useState<{
    expiry?: string;
    form?: string;
  }>({});
  const [saving, setSaving] = React.useState(false);

  // Read through a ref so a parent re-render (the lock refetches every 30 s)
  // never resets what the user is typing; only opening the dialog does.
  const initial = React.useRef({
    reason: initialReason,
    expiry: initialExpiry,
  });
  initial.current = { reason: initialReason, expiry: initialExpiry };

  // Start from the current lock (or the default expiry) on every open.
  React.useEffect(() => {
    if (!open) return;
    const current = initial.current;
    setReason(current.reason);
    setExpiry(
      toPickerValue(
        current.expiry
          ? new Date(current.expiry)
          : defaultLockExpiry(new Date())
      )
    );
    setErrors({});
  }, [open]);

  async function onSubmit(event: React.FormEvent) {
    event.preventDefault();
    if (!expiry) {
      setErrors({ expiry: tCommon("required") });
      return;
    }
    // The calendar only limits the day; the same rule as the server judges
    // the day and time together.
    if (!lockExpirySchema.safeParse(expiry).success) {
      setErrors({ expiry: tErrors("deployLockExpiryInvalid") });
      return;
    }
    setErrors({});
    setSaving(true);
    try {
      await lockEnvironment(environmentId, {
        reason: reason.trim(),
        expiresAt: expiry.toISOString(),
      });
      toast.success(t("locked"));
      onOpenChange(false);
    } catch (e) {
      setErrors({ form: e instanceof Error ? e.message : t("failed") });
    } finally {
      setSaving(false);
      onDone();
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{t("dialogTitle")}</DialogTitle>
          <DialogDescription>{t("dialogDescription")}</DialogDescription>
        </DialogHeader>
        <form onSubmit={onSubmit} noValidate className="flex flex-col gap-4">
          <FieldGroup>
            <FieldSet className="gap-2" data-invalid={Boolean(errors.expiry)}>
              <FieldLegend variant="label">{t("expiry")}</FieldLegend>
              {expiry && (
                <DateTimePicker
                  idPrefix="deploy-lock-expiry"
                  date={expiry}
                  hour={expiry.getHours()}
                  minute={expiry.getMinutes()}
                  disabled={[
                    { before: startOfToday() },
                    { after: addDays(startOfToday(), 7) },
                  ]}
                  onDateChange={(day) => {
                    if (!day) return;
                    const next = new Date(day);
                    next.setHours(expiry.getHours(), expiry.getMinutes(), 0, 0);
                    setExpiry(next);
                  }}
                  onTimeChange={(hour, minute) => {
                    const next = new Date(expiry);
                    next.setHours(hour, minute, 0, 0);
                    setExpiry(next);
                  }}
                />
              )}
              <FieldDescription>{t("expiryHint")}</FieldDescription>
              <FieldError>{errors.expiry}</FieldError>
            </FieldSet>
            <Field>
              <FieldLabel htmlFor="deploy-lock-reason">
                {t("reason")}
              </FieldLabel>
              <Input
                id="deploy-lock-reason"
                value={reason}
                maxLength={LOCK_REASON_MAX}
                autoComplete="off"
                onChange={(e) => setReason(e.target.value)}
              />
              <FieldDescription>{t("reasonHint")}</FieldDescription>
            </Field>
            <FieldError>{errors.form}</FieldError>
          </FieldGroup>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => onOpenChange(false)}
            >
              {tCommon("cancel")}
            </Button>
            <Button type="submit" disabled={saving}>
              {t(initialExpiry ? "saveLock" : "lock")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function ForceUnlockDialog({
  open,
  onOpenChange,
  environmentId,
  onDone,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  environmentId: string;
  onDone: () => void;
}) {
  const t = useTranslations("deploys.lock");
  const tCommon = useTranslations("common");
  const [reason, setReason] = React.useState("");
  const [errors, setErrors] = React.useState<{
    reason?: string;
    form?: string;
  }>({});
  const [saving, setSaving] = React.useState(false);

  React.useEffect(() => {
    if (open) {
      setReason("");
      setErrors({});
    }
  }, [open]);

  async function onSubmit(event: React.FormEvent) {
    event.preventDefault();
    if (reason.trim() === "") {
      setErrors({ reason: tCommon("required") });
      return;
    }
    setErrors({});
    setSaving(true);
    try {
      await forceUnlockEnvironment(environmentId, reason.trim());
      toast.success(t("unlocked"));
      onOpenChange(false);
    } catch (e) {
      setErrors({ form: e instanceof Error ? e.message : t("failed") });
    } finally {
      setSaving(false);
      onDone();
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{t("forceTitle")}</DialogTitle>
          <DialogDescription>{t("forceDescription")}</DialogDescription>
        </DialogHeader>
        <form onSubmit={onSubmit} noValidate className="flex flex-col gap-4">
          <FieldGroup>
            <Field data-invalid={Boolean(errors.reason)}>
              <FieldLabel htmlFor="deploy-force-reason">
                {t("forceReason")}
              </FieldLabel>
              <Input
                id="deploy-force-reason"
                value={reason}
                maxLength={LOCK_REASON_MAX}
                autoComplete="off"
                required
                aria-invalid={Boolean(errors.reason)}
                onChange={(e) => setReason(e.target.value)}
              />
              <FieldDescription>{t("forceReasonHint")}</FieldDescription>
              <FieldError>{errors.reason}</FieldError>
            </Field>
            <FieldError>{errors.form}</FieldError>
          </FieldGroup>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => onOpenChange(false)}
            >
              {tCommon("cancel")}
            </Button>
            <Button type="submit" variant="destructive" disabled={saving}>
              {t("forceUnlock")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
