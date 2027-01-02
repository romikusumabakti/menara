import {
  type AnyColumn,
  and,
  count,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  lt,
  type SQL,
  sql,
} from "drizzle-orm";
import type { AccessScope } from "@/lib/access-scope";
import { openConversationsFilter } from "@/lib/chat/access";
import { linksOn } from "@/lib/chat/cards";
import { NOTHING_READ } from "@/lib/chat/marker";
import { plainText, shorten } from "@/lib/chat/plain-text";
import {
  lower,
  NEWEST_COVERED,
  type SearchWord,
} from "@/lib/chat/search-words";
import {
  asRead,
  directDetails,
  listChatPeople,
  othersInDirect,
  personColumns,
  toPerson,
} from "@/lib/chat/store";
import { parseChatSystem } from "@/lib/chat/system";
import type { ChatSearchResult } from "@/lib/chat/types";
import { parseChatVia } from "@/lib/chat/via";
import { type DbExecutor, type DbTransaction, db } from "@/lib/db";
import {
  chatConversations,
  chatFiles,
  chatMessageColumns,
  chatMessages,
  lowered,
  projects,
  users,
} from "@/lib/db/schema";
import { pgErrorCode } from "@/lib/domains/errors";
import { mentionLinkPattern, unescapeMentionLabel } from "@/lib/mentions";

/** As much of a message as two lines can show. */
const EXCERPT_CHARS = 200;
/** What of it is before the word, in UTF-16 units. */
const LEAD = 60;

/** What else a search may be told. */
export type SearchOptions = {
  /** All the time it may take, in milliseconds. */
  maxTime?: number;
  hiding?: Hiding;
};

/**
 * What may not show of the texts and file names. A message is found only by
 * what is left of them: whoever searches could guess the rest letter by letter.
 */
export type Hiding = {
  /** The text with `mark` for every part that is hidden. */
  hide: (text: string) => string;
  mark: string;
};

/** The part of a message's text that a search shows, as plain text. */
export function excerptOf(body: string, words: readonly SearchWord[]): string {
  const text = plainText(body).normalize("NFC");
  if (text.length <= EXCERPT_CHARS) return text;
  const at = firstWordIn(text, words);
  if (at <= LEAD) return shorten(text, EXCERPT_CHARS);
  // From the beginning of a letter, or better of a word that is near.
  let start =
    new Intl.Segmenter().segment(text).containing(at - LEAD)?.index ?? at;
  const space = text.indexOf(" ", start - 1);
  if (space !== -1 && space < Math.min(at, start + 20)) start = space + 1;
  return `…${shorten(text.slice(start), EXCERPT_CHARS)}`;
}

/** Where the first of the words that is there at all begins, or 0. */
function firstWordIn(text: string, words: readonly SearchWord[]): number {
  const readable = lower(text);
  for (const word of words) {
    const at = readable.indexOf(lower(word.text));
    if (at !== -1) return at;
  }
  return 0;
}

/** `before` is a message's id, as a place in the order. */
export type SearchFilter = {
  conversationId?: string;
  authorId?: string;
  before?: string;
};

const hasLong = (words: readonly SearchWord[]) =>
  words.some((word) => word.long);

export const HITS_PER_PAGE = 30;
/** What is read at once after a page that some hits were hidden from. */
const MORE_HITS = 100;
/**
 * What is read one by one before the index is asked. One conversation's
 * messages lie far apart and take longer to read.
 */
const NEWEST_READ = 30_000;
const NEWEST_READ_IN_ONE = 10_000;

/** In the collation of the columns, without which their indexes are not used. */
const patternOf = ({ text }: SearchWord) =>
  sql`${lowered(sql`${`%${text.replace(/[\\%_]/g, "\\$&")}%`}::text`)} collate "default"`;

/** Whether all the words are in a text made for the search. */
const hasAll = (column: AnyColumn, words: readonly SearchWord[]) =>
  words.length === 0
    ? undefined
    : sql`${column} like all (array[${sql.join(words.map(patternOf), sql`, `)}])`;

/**
 * The words that are looked up in an index, the longest: with many, reading
 * the lists of all their trigrams takes longer than checking what these leave.
 */
const indexedOf = (words: readonly SearchWord[]) =>
  words
    .filter((word) => word.long)
    .sort((a, b) => b.text.length - a.text.length)
    .slice(0, 3);

/** hasAll by the trigram index of the column, which knows no `like all`. */
export function hasAllIndexed(column: AnyColumn, words: readonly SearchWord[]) {
  const indexed = indexedOf(words);
  return and(
    ...indexed.map((word) => sql`${column} like ${patternOf(word)}`),
    hasAll(
      column,
      words.filter((word) => !indexed.includes(word))
    )
  );
}

/** Where to look: all conversations that the scope may open, or one of them. */
const placesOf = (scope: AccessScope, conversationId?: string) =>
  db
    .select({ id: chatConversations.id })
    .from(chatConversations)
    .where(
      and(
        conversationId ? eq(chatConversations.id, conversationId) : undefined,
        openConversationsFilter(scope)
      )
    );

/**
 * Where a search looks.
 *  - `newest`: in the last messages, whosever they are. Enough for most words.
 *  - `covered`: in all that a search without a long word covers.
 *  - `indexed`: everywhere, by the index.
 *  - `everything`: everywhere, message by message.
 */
type Reach = "newest" | "covered" | "indexed" | "everything";

/**
 * The ids of the newest hits, at most `limit`. The rule of lib/chat/access
 * is a condition on every message, in both parts. `hasFew` says how Postgres
 * shall apply it.
 */
function hitsIn(
  scope: AccessScope,
  words: readonly SearchWord[],
  { conversationId, authorId, before }: SearchFilter,
  limit: number,
  reach: Reach,
  hasFew: boolean
): SQL {
  // For an `in` Postgres expects few conversations and then compares each
  // message with every one of them. Under `is true` it is a hash table.
  const isInPlace = (column: AnyColumn) =>
    hasFew
      ? sql`${column} = any(array(${placesOf(scope, conversationId)}))`
      : and(
          conversationId ? eq(column, conversationId) : undefined,
          sql`(${inArray(column, placesOf(scope, conversationId))}) is true`
        );
  const isOlder = before ? lt(chatMessages.id, before) : undefined;
  const isHit = and(
    isNull(chatMessages.deletedAt),
    authorId ? eq(chatMessages.authorId, authorId) : undefined,
    isInPlace(chatMessages.conversationId),
    isOlder
  );
  // How far back it looks: the id of the last message that counts.
  const end =
    reach === "covered"
      ? { count: NEWEST_COVERED, of: isInPlace(chatMessages.conversationId) }
      : reach === "newest"
        ? {
            count: conversationId ? NEWEST_READ_IN_ONE : NEWEST_READ,
            of: and(
              conversationId
                ? eq(chatMessages.conversationId, conversationId)
                : undefined,
              // What is covered does not move with the page.
              hasLong(words) ? isOlder : undefined
            ),
          }
        : null;
  const bound = end
    ? db
        .select({ id: chatMessages.id })
        .from(chatMessages)
        .where(end.of)
        .orderBy(desc(chatMessages.id))
        .offset(end.count - 1)
        .limit(1)
    : sql`select ${NOTHING_READ}::uuid as id`;
  const isInReach = (column: AnyColumn) =>
    end
      ? sql`${column} >= coalesce((select id from bound), ${NOTHING_READ}::uuid)`
      : undefined;

  const has = reach === "indexed" ? hasAllIndexed : hasAll;
  const byText = db
    .select({ id: chatMessages.id })
    .from(chatMessages)
    .where(
      and(
        isInReach(chatMessages.id),
        isHit,
        has(chatMessages.searchText, words)
      )
    );
  // A file's conversation and uploader are its message's. Asking for them only
  // saves looking at messages; `isHit` decides.
  const files = db
    .selectDistinct({ id: chatFiles.messageId })
    .from(chatFiles)
    .where(
      and(
        isNotNull(chatFiles.messageId),
        isInReach(chatFiles.messageId),
        conversationId
          ? eq(chatFiles.conversationId, conversationId)
          : undefined,
        authorId ? eq(chatFiles.uploaderId, authorId) : undefined,
        has(chatFiles.searchName, words)
      )
    );
  return sql`(
    with bound as materialized (${bound}),
    by_text as materialized (${
      // Only with an end: for an `order by` with a `limit` Postgres walks
      // from the newest, through all messages for a word it wrongly takes for
      // common. With few it would walk past everybody else's.
      end && !hasFew
        ? byText.orderBy(desc(chatMessages.id)).limit(limit)
        : byText
    }),
    files as materialized (${files}),
    by_file as materialized (
      select id from (select message_id as id from files order by id desc) f
      where (${db
        .select({ one: sql`true` })
        .from(chatMessages)
        .where(and(sql`${chatMessages.id} = f.id`, isHit))})
      order by id desc limit ${limit}
    )
    select id from (select id from by_text union select id from by_file) hits
    order by id desc limit ${limit}
  )`;
}

/** The messages with these ids (hitsIn), with what a hit shows of them. */
function readHits(hits: SQL, words: readonly SearchWord[], on: DbExecutor) {
  const files = db
    .select({
      names: sql<
        string[] | null
      >`array_agg(${chatFiles.name} order by ${chatFiles.position})`.as(
        "names"
      ),
    })
    .from(chatFiles)
    .where(
      and(
        eq(chatFiles.messageId, chatMessages.id),
        hasAll(chatFiles.searchName, words)
      )
    )
    .as("files");
  return on
    .select({
      message: chatMessageColumns,
      conversation: {
        id: chatConversations.id,
        kind: chatConversations.kind,
        peopleKey: chatConversations.peopleKey,
      },
      project: { id: projects.id, key: projects.key, name: projects.name },
      author: personColumns,
      /** Whether the words are in the text. */
      inText: sql<boolean>`${hasAll(chatMessages.searchText, words)}`,
      /** The files that have them in their name. */
      fileNames: files.names,
    })
    .from(chatMessages)
    .innerJoin(
      chatConversations,
      eq(chatConversations.id, chatMessages.conversationId)
    )
    .leftJoin(projects, eq(projects.id, chatConversations.projectId))
    .leftJoin(users, eq(users.id, chatMessages.authorId))
    .leftJoinLateral(files, sql`true`)
    .where(inArray(chatMessages.id, hits))
    .orderBy(desc(chatMessages.id));
}

// What follows only chooses how Postgres looks, never what it finds.

const FEW_MESSAGES = 300_000;

/**
 * Whether the conversations to look in have few messages. It is quicker then
 * to go through those than through everybody's.
 */
async function opensFew(
  on: DbExecutor,
  scope: AccessScope,
  conversationId?: string
): Promise<boolean> {
  const some = db
    .select({ one: sql`1`.as("one") })
    .from(chatMessages)
    .where(
      sql`${chatMessages.conversationId} = any(array(${placesOf(scope, conversationId)}))`
    )
    .limit(FEW_MESSAGES)
    .as("some");
  const [row] = await on.select({ count: count() }).from(some);
  return (row?.count ?? 0) < FEW_MESSAGES;
}

const SAMPLE = 10_000;
/** In the sample: from about 1 in 200 on the index saves nothing. */
const COMMON = 50;

/**
 * Whether the index would find these words in so many messages that reading
 * all of them is quicker. That is so for a common word beside a rare short one,
 * or beside no other in conversations that hardly use it.
 */
async function isCommon(
  on: DbExecutor,
  words: readonly SearchWord[]
): Promise<boolean> {
  const newest = db
    .select({ text: chatMessages.searchText })
    .from(chatMessages)
    .orderBy(desc(chatMessages.id))
    .limit(SAMPLE)
    .as("newest");
  const [row] = await on
    .select({ count: count() })
    .from(newest)
    .where(hasAll(newest.text, indexedOf(words)));
  return (row?.count ?? 0) >= COMMON;
}

/** How many more Postgres may put on reading everything; its default is 2. */
const WORKERS = 4;

/** All that the database may take for one search, in milliseconds. */
const MAX_TIME = 3000;

/** The search took longer than it may. */
export class SearchTimeoutError extends Error {}

/**
 * Runs the steps of `search` one after the other on one connection, and stops
 * in the middle of the one that is over `maxTime` for all of them. The
 * connection is kept, which `transaction_timeout` would end.
 */
async function inTime<T>(
  maxTime: number,
  search: (
    step: <R>(run: (tx: DbTransaction) => Promise<R>) => Promise<R>
  ) => Promise<T>
): Promise<T> {
  try {
    return await db.transaction(async (tx) => {
      const end = performance.now() + maxTime;
      return await search(async (run) => {
        const left = Math.ceil(end - performance.now());
        if (left <= 0) throw new SearchTimeoutError();
        await tx.execute(sql.raw(`set local statement_timeout = ${left}`));
        return run(tx);
      });
    });
  } catch (error) {
    // What an administrator cancels has the same code.
    if (pgErrorCode(error) === "57014") throw new SearchTimeoutError();
    throw error;
  }
}

/** The newest hits, at most `limit`. */
function findHits(
  scope: AccessScope,
  words: readonly SearchWord[],
  filter: SearchFilter,
  maxTime: number,
  limit: number
) {
  return inTime(maxTime, async (step) => {
    const read = (reach: Reach, hasFew = false) =>
      step((tx) =>
        readHits(hitsIn(scope, words, filter, limit, reach, hasFew), words, tx)
      );
    const found = await read("newest");
    if (found.length >= limit) return found;
    if (!hasLong(words)) {
      const { conversationId } = filter;
      const hasFew = await step((tx) => opensFew(tx, scope, conversationId));
      return read("covered", hasFew);
    }
    if (!(await step((tx) => isCommon(tx, words)))) return read("indexed");
    await step((tx) =>
      tx.execute(
        sql.raw(`set local max_parallel_workers_per_gather = ${WORKERS}`)
      )
    );
    return read("everything");
  });
}

/** A text as the search reads it (`searchText` of lib/db/schema). */
const searched = (text: string) =>
  lower(
    text
      .normalize("NFC")
      .replace(
        mentionLinkPattern(),
        (_link, label: string) => `@${unescapeMentionLabel(label)}`
      )
  );

/** What is left of a text that has all the words; null without one of them. */
function leftOf(
  text: string,
  words: readonly SearchWord[],
  { hide, mark }: Hiding
): string | null {
  const shown = hide(text);
  if (shown === text) return text;
  // The mark's own words are not the text's. No word goes over a line.
  const left = searched(shown.replaceAll(mark, "\n"));
  return words.every((word) => left.includes(lower(word.text))) ? shown : null;
}

/** The newest hits, a page and one more, of those that `hiding` leaves. */
async function findShown(
  scope: AccessScope,
  words: readonly SearchWord[],
  filter: SearchFilter,
  { maxTime = MAX_TIME, hiding }: SearchOptions
) {
  const end = performance.now() + maxTime;
  const shown: (Omit<
    Awaited<ReturnType<typeof findHits>>[number],
    "inText" | "fileNames"
  > & { fileName: string | null })[] = [];
  let { before } = filter;
  let limit = HITS_PER_PAGE + 1;
  while (true) {
    const found = await findHits(
      scope,
      words,
      { ...filter, before },
      end - performance.now(),
      limit
    );
    for (const { inText, fileNames, message, ...hit } of found) {
      const names = fileNames ?? [];
      const fileName =
        (hiding
          ? names.find((name) => leftOf(name, words, hiding) !== null)
          : names[0]) ?? null;
      const isLeft =
        inText && (!hiding || leftOf(message.body, words, hiding) !== null);
      if (!(isLeft || fileName !== null)) continue;
      const body = hiding ? hiding.hide(message.body) : message.body;
      shown.push({ ...hit, message: { ...message, body }, fileName });
    }
    // As many as there are, or enough to tell that there is another page.
    if (shown.length > HITS_PER_PAGE || found.length < limit) return shown;
    before = found.at(-1)?.message.id;
    limit = MORE_HITS;
  }
}

/**
 * The newest messages with all the words, in the text or in one file's name,
 * in the conversations the scope may open, or the one asked for. Never more
 * than one connection at a time. Throws SearchTimeoutError.
 */
export async function searchMessages(
  scope: AccessScope,
  words: readonly SearchWord[],
  filter: SearchFilter,
  options: SearchOptions = {}
): Promise<ChatSearchResult> {
  const found = await findShown(scope, words, filter, options);
  const rows = found.slice(0, HITS_PER_PAGE);
  const systems = rows.map(({ message }) => parseChatSystem(message.system));
  const starters = systems.flatMap((s) => s?.startedBy?.userId ?? []);
  const people = await listChatPeople([...new Set(starters)]);
  const { runs } = await linksOn(
    [],
    systems.flatMap((s) => s?.runId ?? []),
    scope
  );
  const others = rows.some((row) => row.conversation.kind === "direct")
    ? await othersInDirect(scope.userId)
    : null;
  const personById = new Map(people.map((person) => [person.id, person]));
  return {
    items: rows.map(
      ({ message, conversation, project, author, fileName }, i) => {
        const { id, kind, peopleKey } = conversation;
        const { people, deletedCount } = directDetails(
          peopleKey,
          others?.get(id)
        );
        const system = systems[i];
        return {
          messageId: message.id,
          rootId: message.rootId,
          conversation: { id, kind, project, people, deletedCount },
          author: author && toPerson(author),
          isSystem: message.deploymentId !== null,
          system: system ? asRead(system, personById, runs) : null,
          via: parseChatVia(message.via),
          createdAt: message.createdAt.toISOString(),
          editedAt: message.editedAt?.toISOString() ?? null,
          excerpt: excerptOf(message.body, words),
          fileName,
        };
      }
    ),
    next:
      found.length > HITS_PER_PAGE ? (rows.at(-1)?.message.id ?? null) : null,
    newestOnly: !hasLong(words),
  };
}
