import { useQuery } from "@tanstack/react-query";
import { X } from "lucide-react";
import * as React from "react";
import { useTranslations } from "use-intl";
import { type Person, PersonPicker } from "@/components/person-picker";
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
import { MAX_DIRECT_OTHERS } from "@/lib/chat/direct";
import type { ChatPerson } from "@/lib/chat/types";
import { liveCardStatus } from "@/lib/user-display";
import { chatCandidatesQuery } from "@/web/api/chat";
import { useStartDirect } from "./use-start-direct";

/**
 * Picks the people of a direct conversation and opens it, the one they have
 * already if there is one.
 */
export function NewMessageDialog({
  open,
  onOpenChange,
  onOpen,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onOpen: (conversationId: string) => void;
}) {
  const t = useTranslations("chat");
  // Opened once the dialog is gone: until then it holds the focus.
  const opened = React.useRef<string | null>(null);
  const pickerId = React.useId();
  const popup = React.useRef<HTMLDivElement>(null);
  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      onOpenChangeComplete={(isOpen) => {
        const id = opened.current;
        opened.current = null;
        if (!isOpen && id) onOpen(id);
      }}
    >
      <DialogContent
        ref={popup}
        // The popup, until the people are read and the picker takes over.
        initialFocus={() => document.getElementById(pickerId) ?? popup.current}
        finalFocus={() => opened.current === null}
      >
        <DialogHeader>
          <DialogTitle>{t("newMessage")}</DialogTitle>
          <DialogDescription>
            {t("newMessageHint", { count: MAX_DIRECT_OTHERS })}
          </DialogDescription>
        </DialogHeader>
        <ChoosePeople
          pickerId={pickerId}
          onStarted={(id) => {
            opened.current = id;
            onOpenChange(false);
          }}
        />
      </DialogContent>
    </Dialog>
  );
}

function ChoosePeople({
  pickerId,
  onStarted,
}: {
  pickerId: string;
  onStarted: (id: string) => void;
}) {
  const t = useTranslations("chat");
  const [chosen, setChosen] = React.useState<readonly ChatPerson[]>([]);
  const [failure, setFailure] = React.useState<string | null>(null);
  const { data, error, isFetching, refetch } = useQuery(chatCandidatesQuery());
  const start = useStartDirect({
    // Closed while it was on its way: nobody waits for it any more.
    onOpen: (id) => isShown.current && onStarted(id),
    onError: setFailure,
  });
  const isShown = React.useRef(true);
  React.useEffect(() => {
    isShown.current = true;
    return () => {
      isShown.current = false;
    };
  }, []);

  const isRead = data !== undefined;
  React.useEffect(() => {
    if (isRead && document.activeElement?.matches('[role="dialog"]')) {
      document.getElementById(pickerId)?.focus();
    }
  }, [isRead, pickerId]);

  if (!data) {
    return error ? (
      <div className="flex flex-col items-start gap-3">
        <p role="alert" className="text-destructive">
          {t("peopleLoadFailed")}
        </p>
        <Button
          variant="outline"
          size="sm"
          disabled={isFetching}
          focusableWhenDisabled
          onClick={() => void refetch()}
        >
          {t("retry")}
        </Button>
      </div>
    ) : (
      <Spinner className="mx-auto text-muted-foreground" />
    );
  }

  const isFull = chosen.length >= MAX_DIRECT_OTHERS;
  const people = data
    .filter(({ id }) => !chosen.some((person) => person.id === id))
    .map(
      ({ id, name, image, status }): Person => ({
        id,
        name,
        image,
        status: liveCardStatus(status),
        disabledReason: isFull
          ? t("peopleFull", { count: MAX_DIRECT_OTHERS })
          : undefined,
      })
    );
  const add = (id: string | null) => {
    const person = data.find((candidate) => candidate.id === id);
    if (!person || isFull) return;
    setFailure(null);
    setChosen([...chosen, person]);
  };
  const remove = (person: ChatPerson, button: HTMLElement) => {
    // The button goes with its row: the focus moves on first.
    const all = [...(button.closest("ul")?.querySelectorAll("button") ?? [])];
    const at = all.indexOf(button as HTMLButtonElement);
    const next = all[at + 1] ?? all[at - 1];
    (next ?? document.getElementById(pickerId))?.focus();
    setFailure(null);
    setChosen(chosen.filter(({ id }) => id !== person.id));
  };
  return (
    <>
      <div className="flex min-w-0 flex-col gap-4">
        <PersonPicker
          id={pickerId}
          people={people}
          actionLabel={t("addPeople")}
          // A combobox takes no name from what it shows.
          aria-label={t("addPeople")}
          searchPlaceholder={t("searchPeople")}
          className="w-full justify-between font-normal"
          onChange={add}
        />
        {chosen.length > 0 && (
          <ul aria-label={t("chosenPeople")} className="flex flex-col gap-2">
            {chosen.map((person) => {
              const label = t("removePerson", { name: person.name });
              return (
                <li key={person.id} className="flex items-center gap-3">
                  <UserAvatar user={person} size="md" />
                  {/* As wide as the name: beside the avatar whatever its
                      direction. */}
                  <span className="flex min-w-0 flex-1">
                    <bdi className="truncate">{person.name}</bdi>
                  </span>
                  <TooltipHint label={label}>
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      aria-label={label}
                      className="text-muted-foreground"
                      onClick={(event) => remove(person, event.currentTarget)}
                    >
                      <X />
                    </Button>
                  </TooltipHint>
                </li>
              );
            })}
          </ul>
        )}
        {failure && (
          <p role="alert" className="text-destructive">
            {failure}
          </p>
        )}
      </div>
      <DialogFooter>
        <Button
          disabled={chosen.length === 0 || start.isPending}
          // Keeps the focus while it is asked for.
          focusableWhenDisabled={start.isPending}
          onClick={() => start.mutate(chosen.map(({ id }) => id))}
        >
          {start.isPending && <Spinner aria-hidden />}
          {t("openConversation")}
        </Button>
      </DialogFooter>
    </>
  );
}
