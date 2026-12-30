import { z } from "zod";
import type { runKindEnum } from "@/lib/db/schema";
import type { ServiceRole } from "@/lib/services";
import { serviceRoleSchema, uuidSchema } from "@/lib/validation";

/**
 * What a question names as on screen, so that "this" means something: an
 * identifier, never content and never a grant. Who may name an object is
 * decided in lib/assistant/subject-resolver.ts, when the question is sent,
 * when the turn runs and whenever the chat is read. Client-safe.
 */
export type QuestionSubjectInput =
  | { kind: "issue"; issueId: string }
  | { kind: "document"; documentId: string }
  | { kind: "run"; runId: string }
  // The CI pipeline's number in the repository of the deploy target.
  | { kind: "pipeline"; targetId: string; number: number }
  | { kind: "serviceLogs"; environmentId: string; role: ServiceRole };

// As in the Deploys page's `?ci=` value: up to 15 digits.
const MAX_PIPELINE_NUMBER = 999_999_999_999_999;

export const questionSubjectInputSchema: z.ZodType<
  QuestionSubjectInput,
  QuestionSubjectInput
> = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("issue"), issueId: uuidSchema }),
  z.strictObject({ kind: z.literal("document"), documentId: uuidSchema }),
  z.strictObject({ kind: z.literal("run"), runId: uuidSchema }),
  z.strictObject({
    kind: z.literal("pipeline"),
    targetId: uuidSchema,
    number: z.number().int().min(1).max(MAX_PIPELINE_NUMBER),
  }),
  z.strictObject({
    kind: z.literal("serviceLogs"),
    environmentId: uuidSchema,
    role: serviceRoleSchema,
  }),
]);

export type RunKind = (typeof runKindEnum.enumValues)[number];

/**
 * A subject as stored on its user message. `label` is the object's bare name
 * when the question was sent, written by the server: an issue's key, a
 * document's title, a deploy run's tag (empty for any other run, which the
 * client words from `runKind`), `<component> #<number>`, a service's role.
 */
export type StoredSubject = QuestionSubjectInput & {
  label: string;
  runKind?: RunKind;
};

/** A question's subject as the chat shows it. */
export type MessageSubject = {
  kind: QuestionSubjectInput["kind"];
  label: string;
  /** Runs only; null for any other kind and for a run without one. */
  runKind: RunKind | null;
  /** Its page, without a locale prefix; null when the reader cannot open it. */
  href: string | null;
  deleted: boolean;
};

/** One string per object: its kind and every identifier. */
export function subjectId(subject: QuestionSubjectInput): string {
  switch (subject.kind) {
    case "issue":
      return `issue:${subject.issueId}`;
    case "document":
      return `document:${subject.documentId}`;
    case "run":
      return `run:${subject.runId}`;
    case "pipeline":
      return `pipeline:${subject.targetId}:${subject.number}`;
    case "serviceLogs":
      return `serviceLogs:${subject.environmentId}:${subject.role}`;
  }
}

/** Whether both name the same object (or neither names one). */
export function sameSubject(
  a: QuestionSubjectInput | null,
  b: QuestionSubjectInput | null
): boolean {
  if (a === null || b === null) return a === b;
  return subjectId(a) === subjectId(b);
}
