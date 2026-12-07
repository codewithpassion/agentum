# @repo/db

The database layer of the monorepo: a [Drizzle](https://orm.drizzle.team) schema for [Cloudflare D1](https://developers.cloudflare.com/d1/), the generated migrations, and the `atomic` write port.

## Entry points

| Import | Contents | Where it may run |
| --- | --- | --- |
| `@repo/db` | the `Database` type | Anywhere (type only) |
| `@repo/db/schema/<module>` | the tables of one module, e.g. `@repo/db/schema/runs` | Server only: it imports drizzle |
| `@repo/db/atomic` | `d1Atomic`, `sqliteAtomic`, the `Atomic` and `Statement` types | Server only |
| `@repo/db/shared` | enum values (`RUN_STATUSES`, `EVENT_TYPES` and friends) and their types | Anywhere, including React components |
| `@repo/db/test-db` | `migrated()`, an in-memory `bun:sqlite` database with all migrations applied | Tests only |

One entry per module, no barrel file. A new lane adds `src/schema/<module>.ts` (picked up by the glob in `drizzle.config.ts` and by the `@repo/db/schema/*` export) and, for its query functions, a `src/<module>.ts` with its own `exports` line. Keep the server/browser split. Importing a drizzle-backed entry from a route component pulls drizzle into the browser bundle. Anything the UI needs goes in `src/shared.ts`.

## The tables

The nine foundation tables are `workspaces`, `identity_links`, `agents`, `machines`, `machine_enroll_tokens`, `sessions`, `runs`, `events` and `files`, grouped into `src/schema/` modules by area. Two stub tables sit beside them so the principal resolver can read bearer tokens: `api_keys` (M2.1 builds the service and settings page on it) and `triggers` (M4.1 replaces it with the full table). Ids are ULIDs as text, timestamps are ISO text, JSON columns are text. Every table except `workspaces` has `workspace_id TEXT NOT NULL` with no default, so a forgotten scope fails at insert; `src/columns.ts` holds the shared builder. `events` is append-only: its migration ends with `BEFORE UPDATE` and `BEFORE DELETE` triggers that abort. drizzle-kit does not emit triggers, so they are hand-written at the end of `migrations/0000_init.sql`. Any migration that recreates `events` must add them back.

Every `workspace_id` references `workspaces.id`, and every other `*_id` that names a foundation table (`agent_id`, `session_id`, `run_id`, `parent_run_id`, `machine_id`, `runtime_machine_id`) references that table's id. The default is `ON DELETE` restrict. Four things cascade because they have no meaning without their parent: `api_keys`, `triggers`, `identity_links` and `machine_enroll_tokens` with their workspace, and `triggers` with their agent. D1 enforces foreign keys, so `migrated()` in `src/test-db.ts` turns on `PRAGMA foreign_keys` and tests insert parents first. SQLite cannot add a foreign key in place, so drizzle-kit recreates each table. D1 cannot turn `foreign_keys` off inside a migration, so such a migration must rebuild parents before children.

## Query functions

Query functions take a drizzle instance rather than making one, so the same code runs against D1 on the Worker and against `bun:sqlite` in the tests. Only `@repo/services` imports them. The app reaches the data through the services, over tRPC or, for the bearer-authenticated Hono routes, by calling the services directly. The parameter type is `Database` from `@repo/db`, which is any drizzle SQLite instance, sync or async. This package never reads environment variables or bindings. Return plain JSON shapes, not row types, and leave validation to the service in `@repo/services`.

```ts
import { drizzle } from "drizzle-orm/d1";

const db = drizzle(env.DB); // cheap, nothing to cache between requests
```

## Writing more than one row: `atomic`

Any write that must succeed or fail as a whole goes through `atomic`. Never call `db.batch` or `db.transaction` directly, and never run two writes in a row and hope.

drizzle 0.44 has `batch` only on the D1 driver and interactive transactions only on the SQLite drivers, and D1 has no interactive transactions at all. So `@repo/db/atomic` has one type, `Atomic`, and two adapters: `d1Atomic(drizzle(env.DB))` runs one `db.batch`, and `sqliteAtomic(db)` runs one `db.transaction` on `bun:sqlite`. The app builds the D1 one, tests build the SQLite one, and services take `atomic` next to `db`, as `{ db, atomic, ... }`.

```ts
await atomic([
  db.insert(runs).values(run),
  db.insert(events).values(queuedEvent),
]);
```

Pass unexecuted insert, update or delete builders. Do not `await` them or call `.run()`. Pass writes only. A select would type-check, but its rows are discarded, so a read that decides the write has to happen before the call and be guarded in the write itself (`WHERE status = ?`).

## Schema and migrations

`src/schema/*.ts` defines the tables. After changing it, generate a migration:

```bash
bun run generate            # drizzle-kit generate, writes migrations/
```

Migrations are applied by wrangler, not by drizzle-kit. `apps/web/wrangler.jsonc` points its `migrations_dir` at `migrations/` here, so from `apps/web`:

```bash
wrangler d1 migrations apply DB --local     # the local miniflare database
wrangler d1 migrations apply DB --remote    # the real D1 database
```

`bun run dev` in `apps/web` (and at the repo root) runs the `--local` one before starting the dev server, so a fresh clone has an up-to-date local database.

On 16 October 2026 the 16 migrations written until then were squashed into `0000_init.sql`, before anything was deployed. A local database created from the old files no longer matches the migration names, so reset it from `apps/web`:

```bash
rm -rf .wrangler/state/v3/d1
wrangler d1 migrations apply DB --local
```

Commit `migrations/`, including `migrations/meta/`. Drizzle diffs the schema against the snapshot in there, so without it the next `generate` would try to create the tables again.

## Message search and backups

`migrations/0063_message_search.sql` adds `message_search`, an FTS5 virtual table of message text, and the trigger `events_message_search` that fills it as `message.%` events are inserted. Neither is in `src/schema`, because drizzle-kit knows nothing of virtual tables or triggers. A migration that recreates `events` must add this trigger back, as well as the two in `0000_init.sql`. `sessions.search` in `@repo/services` is its one reader.

D1's standard export fails on a database with a virtual table, so `wrangler d1 export DB --remote --output <file>` no longer works as a backup. Two paths work instead:

- Export the real tables one at a time with `--table`, for example `wrangler d1 export DB --remote --table events --output events.sql`, and skip `message_search` and its `message_search_*` shadow tables. On import, the trigger rebuilds the index for inline payloads as `events` rows go in, as long as migration 0063 ran before the data. Messages offloaded to R2 are stored as `{}`, so they drop out of search after such a restore; nothing re-indexes them yet. I checked this path against a local D1 database, where the full export fails and the `--table` export works.
- For a rollback rather than a copy, note a Time Travel bookmark first (`wrangler d1 time-travel info DB`) and restore it with `wrangler d1 time-travel restore DB --bookmark <id>`. Time Travel works on the whole database and does not care about virtual tables.

Cloudflare's docs (November 2026) also describe `--compatibility sqlite3_cli_only` on `wrangler d1 export`, which keeps virtual tables, but the dump cannot be imported back into D1 and the wrangler in this repo (4.151) does not have the flag.

## Tests

```bash
bun test
```

Each test gets a fresh in-memory `bun:sqlite` database with the migrations applied (`migrated()` in `src/test-db.ts`). No server, no network, and the migrations are exercised alongside the queries.
