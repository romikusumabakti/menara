// Facet values for the run history filters. They travel in URLs and API
// queries, so the strings are part of the contract.

/** Facet key for runs without a recorded kind (legacy rows). */
export const KIND_OTHER = "other";

/** Facet key for runs with neither a Menara user nor a matching auto-deploy user. */
export const USER_UNKNOWN = "__unknown";
