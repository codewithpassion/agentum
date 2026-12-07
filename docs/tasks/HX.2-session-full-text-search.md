---
id: HX.2
title: "Full-text search over session messages"
milestone: HX
size: L
status: done
depends_on: []
branch: null
lane: db-search
executor: claude
---

From the Hermes comparison (`docs/analysis/hermes-2026-12/report.md`, consensus item 1). `searchSessions` and `search_history` in `packages/services/src/sessions.ts` run a `LIKE` over the JSON `payload` of `message.%` events, newest first, keep the first `SEARCH_EVENT_LIMIT` (200) matches, and skip payloads offloaded to R2. A rare word scans an agent's whole history. A common one hides everything older than its 200 newest hits. Hermes uses SQLite FTS5 (`persistence/sqlite/_schema_ddl.py` and `tools/session_search_tool.py` in `~/devel/third-party/hermes-agent`, MIT licence).

## Scope

1. Spike first. Prove that an FTS5 virtual table with the tokenizer you pick works in both `bun:sqlite` (the tests, through `migrated()`) and local D1 (`wrangler d1 migrations apply DB --local` in `apps/web`). If either fails, stop and report blocked with what failed. Do not build a fallback.
2. Add an FTS5 index of message text, with a hand-written migration in `packages/db/migrations` that drizzle's journal and snapshot know about (`bun run generate` in `packages/db`, `--custom` if needed). Index plain text, not raw JSON: extract the message text when the event is written. For payloads offloaded to R2, index the text at write time too, since the writer has it then. Keep the `events` triggers at the end of `0000_init.sql` working; do not recreate `events`.
3. Backfill existing inline message events in the migration or in a one-time script under `apps/web/scripts/`. Say which in the review file, plus how R2-only events from before the change get indexed (or that they don't, with the reason).
4. Change `searchSessions` and `search_history` to use `MATCH` with bm25 ranking. The visibility rules (`visibleTo` / `visibleSessions`, the run-reads-own-agent rule, private sessions, dry runs) must be part of the same SQL query as `MATCH`, never a filter after ranking, so a hidden session can never take a result slot or leak a snippet. Return anchors: session id, event id and a short snippet around the hit. Sanitise the user's query so FTS syntax errors become a plain no-results answer, not a 500.
5. Rank automation sessions (trigger and routine origins) below conversations with people, or say in the review file why not.
6. Add a short note to `packages/db/README.md`: D1's standard export fails on databases with virtual tables, so a backup must use another path. Name the path you checked.

## Rules

- Only this task changes `packages/db/src/schema` and `packages/db/migrations` among the HX tasks except HX.4. If `git merge main` brings a conflicting migration, drop yours, regenerate it on top, and rerun the db tests.
- Never run `wrangler d1 migrations apply --remote` or deploy.

## Check

- Tests: ranking, a hit inside an offloaded payload, a private session another member can't see never appears, a subagent or other agent's session is excluded where it is today, FTS syntax in the query does not throw.
- `bun run check`, `bun run test` and `bun run build` pass. Local D1 migrate from a clean `.wrangler` works.

## Log
- 2026-12-08: added by controller from the Hermes comparison debate.
- 2026-12-08: dispatched to an Opus agent.
- 2026-12-08: merged at 5aca87e1, review clean after 1 fix round. Migration 0063 adds the FTS table; see the review file before applying it remotely.
