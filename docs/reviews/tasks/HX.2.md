# HX.2 review

Round 1 at 94f97d89: must-fix. A NUL character or a lone surrogate in the query made FTS5 `MATCH` throw ("unterminated string"), so `search_sessions` and `search_history` answered with an internal error. Fixed in 0f6eaeef: `ftsQuery` turns control characters and lone surrogates into spaces before quoting.

Round 2 at 0f6eaeef: clean. The reviewer fuzzed `ftsQuery` against a bun:sqlite FTS5 table with the same tokenizer: every BMP code unit, astral code points, quote and backslash combinations, and 100,000 random strings. There were no failures (the old version failed 6,051 of them).

Check, test and build pass at both rounds, and `grep -rl drizzle apps/web/dist/client` finds nothing.

## What was built

- **Spike.** FTS5 with `porter unicode61 remove_diacritics 2` works in bun:sqlite (SQLite 3.51) and in local D1. That covers a trigger on `events` that inserts into the virtual table, `bm25()`, `snippet()` and window functions over a CTE. One D1 limit turned up: `bm25()` inside a window function's `ORDER BY` fails with "unable to use function bm25 in the requested context". It works when the CTE computes bm25 and the window runs on the CTE's result. The final search SQL ran on local D1 for both a user reader and a run reader, the latter with its recursive subagent CTE.
- **Index.** `packages/db/migrations/0063_message_search.sql` creates the virtual table `message_search(text, event_id UNINDEXED)` and the trigger `events_message_search`, and backfills the index. The migration was made with `drizzle-kit generate --custom`, so the journal and snapshot know about it. The trigger indexes `$.text` of every inserted `message.%` event whose payload is valid JSON with a string `text`. It indexes plain text, never the payload JSON. `events` is not recreated, and its two immutability triggers are untouched.
- **Offloaded payloads.** The row of a payload over 64 KB holds `{}`, so the trigger cannot see the text. `events.append` has the redacted text at write time and inserts it into the index itself, capped at 500,000 characters because D1 caps a string at 2 MB. This insert comes after the event insert and is not inside `atomic`, because the events service has no `atomic` and has 114 call sites. If it fails, the error is logged and the stored event stands, and that message is then missing from search. `insertStatement` refuses payloads over 64 KB, so `append` is the only writer of offloaded payloads.
- **Search.** `sessions.search`, used by both `search_sessions` and `search_history`, runs `MATCH` in a CTE with bm25. The CTE joins `events` and `sessions` and applies `visibleTo(reader)`, the dry-run filter, the workspace and the agent in the same `WHERE`. A window keeps the best three hits of each session, and `dense_rank` keeps 20 sessions, ordered by best hit. Only those rows get a `snippet()`, in a second query that selects them by FTS rowid. Hidden sessions never reach the ranking. The title `LIKE` fallback and the "a run asks about another agent gets nothing" rule are unchanged.
- **Anchors.** `passages` changed from `string[]` to `{ eventId, snippet }[]`. Both MCP tools print `  <eventId> <snippet>` under each session.
- **Query sanitising.** Each whitespace-separated token becomes a quoted FTS phrase, with `"` doubled. All tokens are required. Tokens without a letter or digit are dropped. FTS operators therefore match as plain words, and no input raises a syntax error.

## Asked for by the task

- **Backfill** is in the migration: one `INSERT ... SELECT` over inline `message.%` events.
- **R2-only events from before this change are not indexed.** Their text is in R2, and a migration cannot read R2. Indexing them would take a one-time script that lists `events` rows with `payload_ref` and a `message.%` type, reads each blob and inserts its `text`. I left that out because offloaded messages are rare (over 64 KB). Dom can ask for it as a follow-up.
- **Automation sessions rank lower.** Sessions with origin `trigger` or `routine` come after every conversation with people, whatever their bm25 score. This is a strict tier, like Hermes's cron demotion. When automation is the only match, it still shows.
- **Backups.** The `packages/db/README.md` note covers them. A full `wrangler d1 export` fails once the database has a virtual table, which I confirmed on local D1. `--table` exports of the real tables work, also confirmed on local D1. Time Travel works for rollbacks.

## Behaviour changes to know

- Search now matches whole words and their stems, not substrings. "deploying" finds "deployed", but "brow" no longer finds "brown". CJK text is split per character by `unicode61`, so CJK phrase search is weaker than the old `LIKE`. Hermes adds a second trigram index for this.
- A message payload without a string `text` field is no longer searchable. The old code fell back to the raw JSON.
- Passages come best match first, not newest first.

## Other changes

- `apps/web/scripts/migrate-clerk-ids-helpers.ts` now skips `message_search*` tables, because writing an FTS shadow table corrupts the index. It also accepts extra triggers on `events`, since it needs only its two to be present. Without this change the script would refuse to run.
- Five `packages/db` schema tests count the `events` triggers and list the tables, so they now include the new trigger and the FTS tables. The FTS tables are exempt from the "every table has `workspace_id`" test. Every read of the index joins `events`, which has `workspace_id`.
- CLAUDE.md names the new trigger next to the `events` triggers rule.

## Nits left

- The index is shared by all workspaces, with no agent or workspace column, so `MATCH` on a common word reads every matching row in the deployment before the joins filter them. bm25 statistics are global too, so other workspaces nudge the ranking slightly. `snippetsOf` repeats the `MATCH`, because `rowid IN (...)` does not narrow the FTS scan. Fine at current sizes.
- A word made only of characters that `unicode61` drops becomes an empty phrase, which FTS5 ignores, so such a search matches more than was typed. It never throws.

## Follow-up ideas

- Store `agent_id` as an indexed FTS column and add `agent_id:"<id>"` to the `MATCH`, so a search reads only one agent's rows.
- Add a trigram index for CJK and substring matches, as Hermes does.
- Write a one-time script that indexes R2-only messages from before this change.
- `apps/web/scripts/migrate-v2/helpers.ts` (`TABLES_QUERY`), the comment at `apps/web/scripts/build-clerk-id-map.ts:8` and step 1 of `docs/v3/agentum-v2-cutover.md` assume a full `wrangler d1 export` works. The cutover is done, so they matter only if someone runs them again.

## For Dom

- Before the next production or staging deploy, take a Time Travel bookmark (`wrangler d1 time-travel info DB [--env staging]`). After this migration a full `wrangler d1 export` no longer works as a backup. See the `packages/db/README.md` section "Message search and backups".
- Apply migration 0063 remotely (`wrangler d1 migrations apply DB --remote [--env staging]`). Its backfill is one `INSERT ... SELECT` over all message events, so check the size first (`SELECT count(*) FROM events WHERE type LIKE 'message.%'`) and keep it well inside D1's 30-second query limit.
- Runbooks that start with `wrangler d1 export DB --remote` need `--table` per table or a Time Travel bookmark instead.
