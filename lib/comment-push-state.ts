/**
 * When a comment's Jira push counts as stuck (`push_state = 'pending'` since
 * `push_state_at`). Shared by the server (Retry, the push sweep) and the
 * issue page (which offers Retry on a stuck push).
 */

/** Retry takes a comment `pending` this long with no live push job. */
export const COMMENT_PUSH_RETRYABLE_AFTER_MS = 5 * 60 * 1000;

/** The push sweep fails a comment `pending` this long with no live job. */
export const COMMENT_PUSH_STUCK_AFTER_MS = 15 * 60 * 1000;
