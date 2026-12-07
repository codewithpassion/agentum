/**
 * The full-text index of message text, the FTS5 table `message_search` from
 * migration 0063. A trigger on `events` indexes inline message payloads; this
 * module indexes offloaded ones, turns a person's query into safe FTS syntax
 * and cuts the snippets search returns.
 */
import type { Database } from "@repo/db";
import { sql } from "drizzle-orm";

export const MESSAGE_SEARCH = sql.raw("message_search");

/** D1 caps a string at 2 MB, so the indexed text of one message stays well under it. */
export const INDEXED_TEXT_MAX = 500_000;

/** Characters a passage keeps around its first hit. */
export const PASSAGE_WINDOW = 160;

/** Marks the hit inside an FTS snippet, so the passage can be cut around it. */
export const HIT_OPEN = "\u0002";
export const HIT_CLOSE = "\u0003";

/** Tokens the default tokenizer keeps: anything with a letter or digit. */
const WORD = /[\p{L}\p{N}]/u;
const WHITESPACE = /\s+/u;
/** NUL and lone surrogates break an FTS5 string even inside quotes; other control characters are word breaks anyway. */
const UNQUOTABLE = /[\p{Cc}\p{Cs}]/gu;

/**
 * The FTS5 query for a person's text: each whitespace-separated token becomes
 * a quoted phrase, all of them required. Quoting turns FTS operators (AND, OR,
 * NEAR, `*`, `:`, `^`, parentheses) into plain words, and control characters
 * and lone surrogates become spaces, so no input is an FTS syntax error. Null
 * when no token has a letter or digit, which matches nothing.
 */
export const ftsQuery = (text: string): string | null => {
  const phrases = text
    .replace(UNQUOTABLE, " ")
    .split(WHITESPACE)
    .filter((token) => WORD.test(token))
    .map((token) => `"${token.replaceAll('"', '""')}"`);
  return phrases.length === 0 ? null : phrases.join(" ");
};

/**
 * A passage from an FTS snippet marked with `HIT_OPEN` and `HIT_CLOSE`: the
 * markers removed, and cut to `PASSAGE_WINDOW` characters around the first hit
 * with "..." at a cut end. A snippet is whole tokens, so one long token could
 * otherwise make it any length.
 */
export const passageFromSnippet = (snippet: string): string => {
  const hit = Math.max(0, snippet.indexOf(HIT_OPEN));
  const plain = snippet.replaceAll(HIT_OPEN, "").replaceAll(HIT_CLOSE, "");
  if (plain.length <= PASSAGE_WINDOW) {
    return plain;
  }
  const start = Math.min(
    Math.max(0, hit - Math.floor(PASSAGE_WINDOW / 2)),
    plain.length - PASSAGE_WINDOW
  );
  const end = start + PASSAGE_WINDOW;
  return `${start > 0 ? "..." : ""}${plain.slice(start, end)}${end < plain.length ? "..." : ""}`;
};

/**
 * Indexes the text of a message event whose payload went to blob storage. The
 * row in `events` holds `{}` then, so the trigger has nothing to index; the
 * writer still has the text. Other events and payloads without a string
 * `text` are left out, as the trigger leaves them out.
 */
export const indexOffloadedMessage = async (
  db: Database,
  event: { id: string; payload: Record<string, unknown>; type: string }
): Promise<void> => {
  const { text } = event.payload;
  if (!event.type.startsWith("message.") || typeof text !== "string") {
    return;
  }
  await db.run(
    sql`insert into ${MESSAGE_SEARCH} (text, event_id) values (${text.slice(0, INDEXED_TEXT_MAX)}, ${event.id})`
  );
};
