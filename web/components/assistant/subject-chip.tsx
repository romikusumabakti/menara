import {
  AppWindow,
  FileText,
  type LucideIcon,
  RotateCcwClock,
  ScrollText,
  Ticket,
  Workflow,
  X,
} from "lucide-react";
import { useTranslations } from "use-intl";
import { Badge } from "@/components/ui/badge";
import { Link } from "@/i18n/navigation";
import type { QuestionSubjectInput, RunKind } from "@/lib/assistant/subject";
import type { MessageSubject } from "@/web/api/assistant";
import type { PageSubject } from "./page-subject";

type Kind = QuestionSubjectInput["kind"];

const ICONS: Record<Kind, LucideIcon> = {
  issue: Ticket,
  document: FileText,
  run: RotateCcwClock,
  pipeline: Workflow,
  serviceLogs: ScrollText,
};
/** A stored question's kind can be one of a later version, rolled back since. */
const isKnown = (kind: Kind) => Object.hasOwn(ICONS, kind);

/**
 * What to call an object on screen: its own name, worded where that is only
 * a tag or a service's role, else its kind ("" for one this version does not
 * know).
 */
export function useSubjectName() {
  const tSubject = useTranslations("assistant.subject");
  return (
    kind: Kind,
    { label, runKind }: { label: string; runKind?: RunKind | null }
  ): string => {
    if (kind === "run") {
      return label
        ? tSubject("deploy", { tag: label })
        : tSubject("run", { kind: runKind ?? "other" });
    }
    if (kind === "serviceLogs") return tSubject("logs", { role: label });
    return label || (isKnown(kind) ? tSubject(kind) : "");
  };
}

/** The question box's label: what is on screen, with a button to remove it. */
export function SubjectChip({
  subject,
  onRemove,
}: {
  subject: PageSubject;
  onRemove: () => void;
}) {
  const tSubject = useTranslations("assistant.subject");
  const { kind } = subject.subject;
  const name = useSubjectName()(kind, subject);
  const Icon = ICONS[kind];
  return (
    <Badge variant="secondary" data-subject-chip className="max-w-full">
      <Icon data-icon="inline-start" aria-hidden />
      <bdi className="truncate" title={name}>
        {name}
      </bdi>
      <button
        type="button"
        onClick={onRemove}
        aria-label={tSubject("remove", { name })}
        className="rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
      >
        <X className="size-3" />
      </button>
    </Badge>
  );
}

/**
 * What was on screen for a sent question: a link to it, or its name alone
 * when it is deleted (marked) or no longer open to the reader.
 */
export function SubjectLabel({ subject }: { subject: MessageSubject }) {
  const t = useTranslations("assistant");
  const { kind, href, deleted } = subject;
  const name = useSubjectName()(kind, subject);
  const Icon = isKnown(kind) ? ICONS[kind] : AppWindow;
  if (!name) return null;
  return (
    <span
      data-question-subject
      className="flex min-w-0 max-w-full items-center gap-1"
    >
      <Icon className="size-3 shrink-0" aria-hidden />
      {href ? (
        <Link
          href={href}
          title={name}
          className="truncate rounded-sm underline-offset-4 outline-none hover:text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring/50"
        >
          <bdi>{name}</bdi>
        </Link>
      ) : (
        <span className="truncate" title={name}>
          <bdi>{name}</bdi>
        </span>
      )}
      {/* Beside the name, so a long one is cut and the mark is not. */}
      {!href && deleted && (
        <span className="shrink-0">{` ${t("contextDeleted")}`}</span>
      )}
    </span>
  );
}
