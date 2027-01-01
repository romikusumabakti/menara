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
  asRead,
  directDetails,
  listChatPeople,
  othersInDirect,
  personColumns,
  toPerson,
} from "@/lib/chat/store";
import { parseChatSystem } from "@/lib/chat/system";
import type { ChatSearchResult } from "@/lib/chat/types";
import { type DbExecutor, db } from "@/lib/db";
import {
  chatConversations,
  chatFiles,
  chatMessages,
  lowered,
  projects,
  users,
} from "@/lib/db/schema";

export const MAX_SEARCH_LENGTH = 200;
export const MAX_SEARCH_WORDS = 10;

/**
 * A word of a search. A `long` one has three letters or digits in a row, which
 * the trigram indexes can find. They see nothing else of a text: for "x-y" or
 * "c++" every message is read.
 */
export type SearchWord = { text: string; long: boolean };

/** What pg_trgm takes for a letter or digit: marks of a script too, no "²". */
const LONG = /[\p{Alphabetic}\p{Nd}]{3}/u;
const HAN = /\p{Script=Han}/u;

/** What is between spaces; no stored text has a null character. */
const splitWords = (query: string) =>
  query.replaceAll("\0", " ").split(/\s+/).filter(Boolean);

const hasTwoCharacters = (word: string) =>
  [...new Intl.Segmenter().segment(word)].length > 1;

/**
 * The words of a search, or why it is refused. At least one of them has two
 * characters or is Chinese.
 */
export function searchWords(
  query: string
): SearchWord[] | "tooShort" | "tooLong" {
  if (query.trim().length > MAX_SEARCH_LENGTH) return "tooLong";
  const words = splitWords(query);
  if (words.length > MAX_SEARCH_WORDS) return "tooLong";
  if (!words.some((word) => HAN.test(word) || hasTwoCharacters(word))) {
    return "tooShort";
  }
  return words.map((text) => ({ text, long: LONG.test(text) }));
}

/** As much of a message as two lines can show. */
const EXCERPT_CHARS = 200;
/** What of it is before the word, in UTF-16 units. */
const LEAD = 60;

/** The part of a message's text that a search shows, as plain text. */
export function excerptOf(body: string, words: readonly SearchWord[]): string {
  const text = plainText(body);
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
  for (const { text: word } of words) {
    const literal = word.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&");
    const at = text.search(new RegExp(literal, "iu"));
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

const HITS_PER_PAGE = 30;
/** What a search without a long word covers. */
const NEWEST_COVERED = 100_000;
/**
 * What is read one by one before the index is asked. One conversation's
 * messages lie far apart and take longer to read.
 */
const NEWEST_READ = 30_000;
const NEWEST_READ_IN_ONE = 10_000;

const patternOf = ({ text }: SearchWord) =>
  lowered(sql`${`%${text.replace(/[\\%_]/g, "\\$&")}%`}::text`);

/** Whether all the words are in the text, in any case. It reads it once. */
const hasAll = (column: AnyColumn, words: readonly SearchWord[]) =>
  words.length === 0
    ? undefined
    : sql`${lowered(column)} like all (array[${sql.join(words.map(patternOf), sql`, `)}])`;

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
function hasAllIndexed(column: AnyColumn, words: readonly SearchWord[]) {
  const indexed = indexedOf(words);
  return and(
    ...indexed.map((word) => sql`${lowered(column)} like ${patternOf(word)}`),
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
 * The ids of the newest hits, a page and one more. The rule of lib/chat/access
 * is a condition on every message, in both parts. `hasFew` says how Postgres
 * shall apply it.
 */
function hitsIn(
  scope: AccessScope,
  words: readonly SearchWord[],
  { conversationId, authorId, before }: SearchFilter,
  reach: Reach,
  hasFew: boolean
): SQL {
  const limit = HITS_PER_PAGE + 1;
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
  const hasLong = words.some((word) => word.long);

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
              hasLong ? isOlder : undefined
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
      and(isInReach(chatMessages.id), isHit, has(chatMessages.body, words))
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
        has(chatFiles.name, words)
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
      select id from (select message_id as id from files order by message_id desc) f
      where (${db
        .select({ one: sql`true` })
        .from(chatMessages)
        .where(and(sql`${chatMessages.id} = f.id`, isHit))})
      limit ${limit}
    )
    select id from (select id from by_text union select id from by_file) hits
    order by id desc limit ${limit}
  )`;
}

/** The messages with these ids (hitsIn), with what a hit shows of them. */
function readHits(
  hits: SQL,
  words: readonly SearchWord[],
  on: DbExecutor = db
) {
  const file = db
    .select({ name: chatFiles.name })
    .from(chatFiles)
    .where(
      and(
        eq(chatFiles.messageId, chatMessages.id),
        hasAll(chatFiles.name, words)
      )
    )
    .orderBy(chatFiles.position)
    .limit(1)
    .as("file");
  return on
    .select({
      message: chatMessages,
      conversation: {
        id: chatConversations.id,
        kind: chatConversations.kind,
        peopleKey: chatConversations.peopleKey,
      },
      project: { id: projects.id, key: projects.key, name: projects.name },
      author: personColumns,
      fileName: file.name,
    })
    .from(chatMessages)
    .innerJoin(
      chatConversations,
      eq(chatConversations.id, chatMessages.conversationId)
    )
    .leftJoin(projects, eq(projects.id, chatConversations.projectId))
    .leftJoin(users, eq(users.id, chatMessages.authorId))
    .leftJoinLateral(file, sql`true`)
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
  const [row] = await db.select({ count: count() }).from(some);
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
async function isCommon(words: readonly SearchWord[]): Promise<boolean> {
  const newest = db
    .select({ body: chatMessages.body })
    .from(chatMessages)
    .orderBy(desc(chatMessages.id))
    .limit(SAMPLE)
    .as("newest");
  const [row] = await db
    .select({ count: count() })
    .from(newest)
    .where(hasAll(newest.body, indexedOf(words)));
  return (row?.count ?? 0) >= COMMON;
}

/** How many more Postgres may put on reading everything; its default is 2. */
const WORKERS = 4;

/**
 * The newest messages with all the words, in the text or in one file's name,
 * in the conversations the scope may open, or the one asked for.
 */
export async function searchMessages(
  scope: AccessScope,
  words: readonly SearchWord[],
  filter: SearchFilter
): Promise<ChatSearchResult> {
  const newestOnly = !words.some((word) => word.long);
  const read = (reach: Reach, hasFew = false, on?: DbExecutor) =>
    readHits(hitsIn(scope, words, filter, reach, hasFew), words, on);
  let found = await read("newest");
  if (found.length > HITS_PER_PAGE) {
    // A page, and there is more.
  } else if (newestOnly) {
    found = await read("covered", await opensFew(scope, filter.conversationId));
  } else if (await isCommon(words)) {
    found = await db.transaction(async (tx) => {
      await tx.execute(
        sql.raw(`set local max_parallel_workers_per_gather = ${WORKERS}`)
      );
      return read("everything", false, tx);
    });
  } else {
    found = await read("indexed");
  }
  const rows = found.slice(0, HITS_PER_PAGE);
  const systems = rows.map(({ message }) => parseChatSystem(message.system));
  const starters = systems.flatMap((s) => s?.startedBy?.userId ?? []);
  const [people, { runs }, others] = await Promise.all([
    listChatPeople([...new Set(starters)]),
    linksOn(
      [],
      systems.flatMap((s) => s?.runId ?? []),
      scope
    ),
    rows.some((row) => row.conversation.kind === "direct")
      ? othersInDirect(scope.userId)
      : null,
  ]);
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
          createdAt: message.createdAt.toISOString(),
          excerpt: excerptOf(message.body, words),
          fileName,
        };
      }
    ),
    next:
      found.length > HITS_PER_PAGE ? (rows.at(-1)?.message.id ?? null) : null,
    newestOnly,
  };
}
