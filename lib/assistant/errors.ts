/**
 * Every stable code the assistant reports, from the API (a refused send) or on
 * a failed message (lib/assistant/run-turn.ts), mapped to its wording key in
 * the `assistantErrors` namespace of messages/*.json. The server words its
 * refusals with it and the chat words a failed message's `errorCode` with it.
 */
export const ASSISTANT_ERROR_MESSAGE_KEYS = {
  "assistant.not_configured": "notConfigured",
  "assistant.daily_cap_reached": "dailyCapReached",
  "assistant.busy": "busy",
  "assistant.nothing_to_retry": "nothingToRetry",
  "assistant.nothing_to_edit": "nothingToEdit",
  "assistant.temporary_chat": "temporaryChat",
  "assistant.not_ratable": "notRatable",
  "assistant.unavailable": "unavailable",
  "assistant.credit_exhausted": "creditExhausted",
  "assistant.refused": "refused",
  "assistant.too_many_steps": "tooManySteps",
  "assistant.interrupted": "interrupted",
  "assistant.stopped": "stopped",
  "assistant.failed": "failed",
  "assistant.model_no_tools": "modelNoTools",
  "assistant.model_no_drafts": "modelNoDrafts",
  "assistant.environment_gone": "environmentGone",
  "assistant.context_gone": "contextGone",
  "assistant.subject_gone": "subjectGone",
  "assistant.nothing_to_draft": "nothingToDraft",
  "assistant.invalid_draft": "invalidDraft",
  "assistant.jira_push_disabled": "jiraPushDisabled",
  "assistant.draft_project_required": "draftProjectRequired",
  "assistant.draft_changed": "draftChanged",
  "assistant.draft_project_locked": "draftProjectLocked",
  "assistant.draft_already_created": "draftAlreadyCreated",
  "assistant.jira_create_failed": "jiraCreateFailed",
  "assistant.too_many_files": "tooManyFiles",
  "assistant.file_too_large": "fileTooLarge",
  "assistant.file_type_unsupported": "fileTypeUnsupported",
  "assistant.file_too_complex": "fileTooComplex",
  "assistant.nothing_to_share": "nothingToShare",
  "assistant.share_restricted": "shareRestricted",
  "assistant.share_not_allowed": "shareNotAllowed",
} as const;

export type AssistantErrorCodeKey = keyof typeof ASSISTANT_ERROR_MESSAGE_KEYS;
