import type { ActionResponse } from "@/lib/types";
import { getServerTranslator } from "@/server/i18n";

// What the scope-taking cores of the people services answer: a refusal names
// its reason by code, and the caller words it. The UI routes word it with the
// session's translator (`respondPeople`); an agent's action answers the code
// as a coded refusal (lib/actions/areas/people). Keeping the wording out of
// the cores is what lets one core serve both.

/** Why a people core refused; each is an `actionErrors` key (and the agent code). */
export type PeopleRefusal =
  | "invalidInput"
  | "nameAndEmailRequired"
  | "domainNotAllowed"
  | "emailAlreadyRegistered"
  | "emailSendFailed"
  | "cannotChangeOwnRole"
  | "cannotRemoveLastAdmin"
  | "cannotDeleteSelf"
  | "invitationInvalid"
  | "nameRequired"
  | "nameTooLong"
  | "nameTaken"
  | "errorGeneric"
  // Offboarding.
  | "unknownUser"
  | "cannotOffboardSelf"
  | "cannotOffboardLastAdmin"
  // Linking a person to a Jira account.
  | "jiraNotConnected"
  | "jiraAccountUnknown"
  | "jiraAccountCheckFailed";

export type PeopleRefused = {
  ok: false;
  error: PeopleRefusal;
  params?: Record<string, string | number>;
};

/** A core's answer: its result on success, else the refusal. */
export type PeopleOutcome<T extends object = object> =
  ({ ok: true } & T) | PeopleRefused;

export const refusedPeople = (
  error: PeopleRefusal,
  params?: Record<string, string | number>
): PeopleRefused => ({ ok: false, error, ...(params && { params }) });

/** How the UI words a refusal. */
export async function refusalMessage(refused: PeopleRefused): Promise<string> {
  const t = await getServerTranslator("actionErrors");
  return t(refused.error, refused.params);
}

/**
 * How the UI words an outcome: the refusal's message, else the success one
 * of `successNamespace` (`actionErrors`, or `access` for offboarding).
 */
export async function respondPeople(
  outcome: PeopleOutcome,
  success: string,
  successNamespace: "actionErrors" | "access" = "actionErrors"
): Promise<ActionResponse> {
  if (!outcome.ok) {
    return { success: false, message: await refusalMessage(outcome) };
  }
  const t = await getServerTranslator(successNamespace);
  return { success: true, message: t(success) };
}
