import {
  type QueryKey,
  useMutation,
  useMutationState,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { FileText, ImageIcon, X } from "lucide-react";
import * as React from "react";
import { toast } from "sonner";
import { useLocale, useTranslations } from "use-intl";
import { type Person, PersonPicker } from "@/components/person-picker";
import { RelativeTime } from "@/components/relative-time";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Spinner } from "@/components/ui/spinner";
import { TooltipHint } from "@/components/ui/tooltip";
import { UserAvatar } from "@/components/user/user-avatar";
import { formatBytes } from "@/lib/utils";
import { listConversationsQuery } from "@/web/api/assistant";
import {
  getShareQuery,
  removeShareRecipient,
  SHARED_CHATS_KEY,
  type SharePerson,
  type ShareState,
  shareConversation,
  stopSharing,
  updateShare,
} from "@/web/api/assistant-shares";
import { ApiError } from "@/web/api/client";
import { useAssistantErrorText } from "./error-text";
import { useShareBlockerText } from "./share-blocker";

export type ShareDialogProps = {
  conversationId: string;
  /** The chat's title, "" while it has none. */
  title: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
};

/** One dialog for every place a chat can be shared from. */
export function ShareDialog({
  conversationId,
  title,
  open,
  onOpenChange,
}: ShareDialogProps) {
  const t = useTranslations("assistant");
  const tShare = useTranslations("assistantShare");
  const popup = React.useRef<HTMLDivElement>(null);
  const name = title || t("untitled");
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {/* The popup takes the focus: its controls come once it has read. */}
      <DialogContent ref={popup} initialFocus={popup}>
        <DialogHeader className="min-w-0">
          <DialogTitle>{tShare("title")}</DialogTitle>
          {/* Picking a person shares at once: say which chat. */}
          <bdi className="max-w-full self-start truncate" title={name}>
            {name}
          </bdi>
          <DialogDescription>{tShare("description")}</DialogDescription>
        </DialogHeader>
        <ShareSettings conversationId={conversationId} title={name} />
      </DialogContent>
    </Dialog>
  );
}

/** A person being added or removed. */
type Change = { person: Pick<SharePerson, "id" | "name">; added: boolean };

function ShareSettings({
  conversationId,
  title,
}: {
  conversationId: string;
  title: string;
}) {
  const tShare = useTranslations("assistantShare");
  const tCommon = useTranslations("common");
  const locale = useLocale();
  const queryClient = useQueryClient();
  const { codeText, shareErrorText } = useAssistantErrorText();
  const id = React.useId();
  const pickerId = `${id}-add`;
  const copyId = `${id}-copy`;
  const [said, setSaid] = React.useState("");
  const [confirming, setConfirming] = React.useState(false);

  const { queryKey } = getShareQuery(conversationId);
  const {
    data: state,
    error,
    isFetching,
    isFetchedAfterMount,
    refetch,
  } = useQuery({
    ...getShareQuery(conversationId),
    // The chat, the people and what they may open change elsewhere.
    refetchOnMount: "always",
    // Offline it says so instead of waiting, and reads again once online.
    networkMode: "always",
    refetchOnReconnect: true,
  });

  const onError = (failure: unknown) => {
    // Its usual wording is about a question; here the chat moved on, or was
    // changed while it was copied.
    toast.error(
      failure instanceof ApiError && failure.code === "assistant.busy"
        ? tShare("changed")
        : shareErrorText(failure)
    );
  };
  // Waited for, so that what a change shows stays until it is read.
  const onSettled = () => {
    void queryClient.invalidateQueries({
      queryKey: listConversationsQuery().queryKey,
    });
    return queryClient.invalidateQueries({ queryKey });
  };
  // The owner may have the copy itself open.
  const copyChanged = () =>
    void queryClient.invalidateQueries({ queryKey: SHARED_CHATS_KEY });
  const mode = {
    // One after the other: the first person makes the copy, the next join it.
    scope: { id: queryKey.join("/") },
    // Offline a change fails: it must not be sent later, unseen.
    networkMode: "always",
  } as const;

  const changeKey = ["assistant", "changeSharePeople", conversationId];
  const change = useMutation({
    ...mode,
    mutationKey: changeKey,
    mutationFn: async ({ person: { id: userId }, added }: Change) => {
      if (added) await shareConversation({ conversationId, userIds: [userId] });
      else if ((await removeShareRecipient({ conversationId, userId })).stopped)
        copyChanged();
    },
    onSuccess: (_, { person: { name }, added }) =>
      setSaid(tShare(added ? "added" : "removed", { name })),
    onError,
    onSettled,
  });
  const update = useMutation({
    ...mode,
    mutationFn: () => updateShare(conversationId),
    onSuccess: () => {
      copyChanged();
      toast.success(tShare("updated"));
    },
    onError,
    onSettled,
  });
  const stop = useMutation({
    ...mode,
    mutationFn: () => stopSharing(conversationId),
    onSuccess: () => {
      copyChanged();
      toast.success(tShare("stopped"));
    },
    onError,
    onSettled: async () => {
      await onSettled();
      setConfirming(false);
    },
  });
  const pending = usePendingPeople(changeKey);

  const failure = error && (
    <ReadFailed
      text={shareErrorText(error)}
      reading={isFetching}
      onRetry={() => void refetch()}
    />
  );
  // What an earlier opening read may be old: nobody is added on the strength
  // of files and warnings that were not shown.
  if (!state || !isFetchedAfterMount) {
    return (
      (isFetchedAfterMount && failure) || (
        <Spinner className="mx-auto text-muted-foreground" />
      )
    );
  }

  const { share, refusal } = state;
  // Updating, like adding and removing, waits for a read that succeeds.
  const next = failure ? null : state.next;
  const listed = state.people.filter((p) => p.added || pending.includes(p.id));

  const setAdded = ({ id, name }: SharePerson, added: boolean) => {
    // Asked of the cache: two clicks can precede a render.
    const underWay = queryClient
      .getMutationCache()
      .findAll({ mutationKey: changeKey, status: "pending" });
    if (underWay.some((m) => changedPerson(m.state.variables) === id)) return;
    setSaid("");
    change.mutate({ person: { id, name }, added });
  };
  const remove = (person: SharePerson, button: HTMLElement) => {
    // One being added may still be refused: they do not count.
    const others = state.people.some(
      (p) => p.added && p.id !== person.id && !pending.includes(p.id)
    );
    if (!others) {
      // Without people the share ends.
      setConfirming(true);
      return;
    }
    // The button goes while its row waits: the focus moves on first.
    const all = [...(button.closest("ul")?.querySelectorAll("button") ?? [])];
    const at = all.indexOf(button as HTMLButtonElement);
    (all[at + 1] ?? all[at - 1])?.focus();
    setAdded(person, false);
  };
  const updateCopy = (button: HTMLElement) =>
    update.mutate(undefined, {
      onSettled: () => {
        // The button goes with what it offered: the focus moves on, unless
        // it is on another control by now.
        const { data, error } = queryClient.getQueryState(queryKey) ?? {};
        if (data?.next && !error) return;
        const at = document.activeElement;
        if (at === button || !at?.matches("button, input")) {
          document.getElementById(copyId)?.focus();
        }
      },
    });
  const copyLink = async (shareId: string) => {
    try {
      await navigator.clipboard.writeText(
        `${window.location.origin}/${locale}/assistant/shared/${shareId}`
      );
      toast.success(tCommon("linkCopied"));
    } catch {
      toast.error(tCommon("copyFailed"));
    }
  };

  return (
    <>
      <div className="flex min-w-0 flex-col gap-5">
        {failure ||
          (refusal ? (
            <p>
              {refusal === "assistant.busy"
                ? tShare("busy")
                : codeText(refusal)}
            </p>
          ) : (
            <AddPeople
              id={pickerId}
              people={state.people.filter((p) => !listed.includes(p))}
              onAdd={(person) => setAdded(person, true)}
            />
          ))}
        {listed.length > 0 && (
          <PeopleWithAccess
            people={listed}
            pending={pending}
            // Who is off already may still be listed: the last one left
            // would not be known as such, and go without being asked about.
            onRemove={failure ? undefined : remove}
          />
        )}
        {/* The list leaves out deactivated people. */}
        {share && listed.length === 0 && (
          <p className="text-muted-foreground">{tShare("nobodyActive")}</p>
        )}
        <Files
          heading={tShare("files", { count: state.files.length })}
          files={state.files}
        />
        {state.mayMentionOthers && <OthersWarning />}
        {share && (
          <section className="flex flex-col items-start gap-3">
            <p className="text-muted-foreground">
              {tShare.rich("copied", {
                date: () => <RelativeTime date={share.copiedAt} />,
              })}
            </p>
            {share.outdated && <p>{tShare("outdated")}</p>}
            {next && (
              <>
                <Files
                  heading={tShare("filesNext", { count: next.files.length })}
                  files={next.files}
                  // None now, but some before: they go.
                  showEmpty={state.files.length > 0}
                />
                {next.mayMentionOthers && <OthersWarning />}
                <Button
                  variant="outline"
                  size="sm"
                  disabled={update.isPending}
                  focusableWhenDisabled
                  onClick={(event) => updateCopy(event.currentTarget)}
                >
                  {tShare("update")}
                </Button>
              </>
            )}
          </section>
        )}
        <p role="status" className="sr-only">
          {said}
        </p>
      </div>
      {share && (
        <DialogFooter>
          <Button
            variant="outline"
            className="sm:me-auto"
            onClick={() => setConfirming(true)}
          >
            {tShare("stop")}
          </Button>
          <Button id={copyId} onClick={() => void copyLink(share.id)}>
            {tCommon("copyLink")}
          </Button>
        </DialogFooter>
      )}
      <AlertDialog
        open={confirming}
        onOpenChange={(open) => {
          if (!open && !stop.isPending) setConfirming(false);
        }}
      >
        {/* The button that opened it is gone once sharing has stopped. */}
        <AlertDialogContent
          finalFocus={() =>
            (!share && document.getElementById(pickerId)) || true
          }
        >
          <AlertDialogHeader>
            <AlertDialogTitle>{tShare("stopConfirm")}</AlertDialogTitle>
            <AlertDialogDescription>
              {tShare.rich("stopDescription", {
                title,
                chat: (chunks) => <bdi>{chunks}</bdi>,
              })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={stop.isPending}>
              {tCommon("cancel")}
            </AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={stop.isPending}
              onClick={() => stop.mutate()}
            >
              {tShare("stop")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

/** In place of the controls, whose focus the popup takes, as on opening. */
function ReadFailed({
  text,
  reading,
  onRetry,
}: {
  text: string;
  reading: boolean;
  onRetry: () => void;
}) {
  const tCommon = useTranslations("common");
  const ref = React.useRef<HTMLDivElement>(null);
  const focusPopup = () =>
    ref.current?.closest<HTMLElement>('[role="dialog"]')?.focus();
  // biome-ignore lint/correctness/useExhaustiveDependencies: once, as it appears
  React.useEffect(() => {
    // Later than the picker's list, which may close along with it and would
    // give the focus to the page behind.
    queueMicrotask(() => {
      const at = document.activeElement;
      // Not from the confirmation: it gives the focus back itself.
      if (!at?.closest('[data-slot="dialog-content"], [role="alertdialog"]')) {
        focusPopup();
      }
    });
  }, []);
  return (
    <div ref={ref} className="flex flex-col items-start gap-3">
      <p role="alert" className="text-destructive">
        {text}
      </p>
      <Button
        variant="outline"
        size="sm"
        disabled={reading}
        onClick={() => {
          focusPopup();
          onRetry();
        }}
      >
        {tCommon("tryAgain")}
      </Button>
    </div>
  );
}

const changedPerson = (variables: unknown) =>
  (variables as Change | undefined)?.person.id;

/** Who is being added or removed now, also since before a reopening. */
const usePendingPeople = (mutationKey: QueryKey) =>
  useMutationState({
    filters: { mutationKey, status: "pending" },
    select: (mutation) => changedPerson(mutation.state.variables),
  });

/** Picking a person shares at once; who cannot open the chat comes last. */
function AddPeople({
  id,
  people,
  onAdd,
}: {
  id: string;
  people: SharePerson[];
  onAdd: (person: SharePerson) => void;
}) {
  const tShare = useTranslations("assistantShare");
  const blockerText = useShareBlockerText();
  const options: Person[] = [
    ...people.filter((person) => !person.blocker),
    ...people.filter((person) => person.blocker),
  ].map(({ id, name, image, email, blocker }) => ({
    id,
    name,
    image,
    email,
    disabledReason: blocker ? blockerText(blocker) : undefined,
  }));
  return (
    <PersonPicker
      id={id}
      people={options}
      actionLabel={tShare("add")}
      // A combobox takes no name from what it shows.
      aria-label={tShare("add")}
      className="w-full justify-between font-normal"
      onChange={(userId) => {
        const person = people.find((p) => p.id === userId);
        if (person && !person.blocker) onAdd(person);
      }}
    />
  );
}

function PeopleWithAccess({
  people,
  pending,
  onRemove,
}: {
  people: SharePerson[];
  /** Those the server has yet to answer for, by id. */
  pending: (string | undefined)[];
  /** Without it nobody can be removed now. */
  onRemove?: (person: SharePerson, button: HTMLElement) => void;
}) {
  const tShare = useTranslations("assistantShare");
  const blockerText = useShareBlockerText();
  const heading = React.useId();
  return (
    <section className="flex flex-col gap-2">
      <h3 id={heading} className="font-medium">
        {tShare("people")}
      </h3>
      <ul aria-labelledby={heading} className="flex flex-col gap-2">
        {people.map((person) => (
          <li key={person.id} className="flex items-center gap-3">
            <UserAvatar user={person} size="md" />
            {/* As wide as their text: Chrome aligns a wider name by its own
                direction, away from the avatar in a right-to-left page. */}
            <div className="flex min-w-0 flex-1 flex-col items-start">
              <bdi className="max-w-full truncate">{person.name}</bdi>
              {person.blocker ? (
                <span className="text-xs text-destructive">
                  {blockerText(person.blocker)}
                </span>
              ) : (
                <bdi className="max-w-full truncate text-xs text-muted-foreground">
                  {person.email}
                </bdi>
              )}
            </div>
            {pending.includes(person.id) ? (
              // In the middle of the button's place.
              <Spinner className="mx-2 text-muted-foreground" />
            ) : onRemove ? (
              <TooltipHint label={tShare("remove", { name: person.name })}>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label={tShare("remove", { name: person.name })}
                  className="text-muted-foreground"
                  onClick={(event) => onRemove(person, event.currentTarget)}
                >
                  <X />
                </Button>
              </TooltipHint>
            ) : null}
          </li>
        ))}
      </ul>
    </section>
  );
}

function Files({
  heading,
  files,
  showEmpty = false,
}: {
  heading: string;
  files: ShareState["files"];
  /** The heading alone when there are none. */
  showEmpty?: boolean;
}) {
  const id = React.useId();
  if (files.length === 0 && !showEmpty) return null;
  return (
    <div className="flex w-full min-w-0 flex-col gap-2">
      <h3 id={id} className="font-medium">
        {heading}
      </h3>
      {files.length > 0 && (
        <ul aria-labelledby={id} className="flex flex-col gap-1.5">
          {files.map((file, index) => {
            const Icon = file.mediaType.startsWith("image/")
              ? ImageIcon
              : FileText;
            return (
              <li key={index} className="flex items-center gap-2">
                <Icon
                  className="size-4 shrink-0 text-muted-foreground"
                  aria-hidden
                />
                <bdi className="truncate" title={file.filename}>
                  {file.filename}
                </bdi>
                <bdi className="shrink-0 text-xs text-muted-foreground">
                  {formatBytes(file.size)}
                </bdi>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

function OthersWarning() {
  const tShare = useTranslations("assistantShare");
  return (
    <p className="text-amber-600 dark:text-amber-500">
      {tShare("mayMentionOthers")}
    </p>
  );
}
