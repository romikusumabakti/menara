// Team chat types shared by the server and the browser.

/**
 * `general` is everybody's, one per instance; a `project` conversation is its
 * project's channel; `direct` is between a few people.
 */
export type ChatConversationKind = "general" | "project" | "direct";
