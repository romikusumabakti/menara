// The DB client's result limits (spec Goal 5), shared by the cores
// (server/services/db-client) and the SQL and Data tabs, which word them.
// Client-safe.

/** Rows per page: the first page comes with the run, then "Load more". */
export const PAGE_ROWS = 1_000;
/** Rows kept per result; past it the result is cut (`truncatedBy: "rows"`). */
export const RESULT_ROWS = 50_000;
/** A cell's text or bytes past this are cut (`truncatedCells`). */
export const CELL_LIMIT = 64 * 1024;
/**
 * An agent's bounds (batch 12a Ruling 22): rows per page and characters
 * (bytes) per cell an MCP client or the Assistant gets at once; the rest of
 * a result through fetch_more_rows, cut cells marked as for people.
 */
export const AGENT_PAGE_ROWS = 100;
export const AGENT_CELL_LIMIT = 32 * 1024;
/** An open transaction without activity is rolled back after this. */
export const TX_IDLE_MS = 5 * 60_000;
/**
 * Raw rows a statement's stream hands over at a time (the Postgres cursor
 * batch, the pager's page): each batch is cut to CELL_LIMIT per cell at
 * once, so at most this many whole rows are held before the cut.
 */
export const STREAM_BATCH_ROWS = 50;
