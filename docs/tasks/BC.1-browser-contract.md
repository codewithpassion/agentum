---
id: BC.1
title: "Browser control contract: schema, protocol, registry, engine and service skeletons, bindings"
milestone: BC
size: L
status: done
depends_on: []
branch: task/BC.1-browser-contract
lane: contract
executor: claude
---

Spec: `docs/v4/browser-control.md`. It wins over anything else, except the overrides below. Read the whole spec once; this task makes the shared files every later BC task builds against.

## Scope
This is the only BC task that changes `packages/db/src/schema`, migrations, `packages/db/src/shared.ts`, `apps/web/src/server/compose.ts`, the tRPC root, `apps/web/wrangler.jsonc` and `packages/protocol`'s browser files. Later tasks fill in stub bodies.

- **Schema** in `packages/db/src/schema/browser.ts`: `browser_states`, `browser_state_versions`, `browser_intents`, `browser_captures` exactly as "Saved browser state", "Captures" and "Approvals and requests" rule 4 describe (intents carry an `expires_at`). Drop `browser_sessions` and move its readers to the new tables or stubs. Request kind `browser_grant`, and the takeover target union `{kind:"computer",machineId} | {kind:"browser",conversationId,backend}` in `packages/protocol/src/requests.ts` with the dedup and lease keyed by it. Query modules in `packages/db`. `bun run generate`, commit `migrations/` with `meta/`.
- **Protocol** (`packages/protocol`): the browser tool registry, one strict zod schema per tool in "Tool contract" (legacy five keep their names and gain the new optional inputs; CSS-only selectors; limits from the spec), result and error-code unions, the capability report, enforcement level, the gate contract types (`needs-approval` request `{runId, toolKey, input, toolUseId?, kind?}`, reply keeps `required` and adds `action`/`intentId`/`requestId` only for clients that send the capability flag; override from open item 6), the relay messages `browser_open`, `browser_command`, `browser_blob`, `browser_end` in the computer union with the fields "Computer transport" lists, and runtime config keys `browserLocation`, `browserMode`, `browserNewDestinations`.
- **Registry use**: `packages/mcp/src/tools/browser.ts` and `ASSISTANT_EXCLUDED_TOOLS` generated from the registry. New tools are registered with handlers that call the browser service, which answers `unsupported` until later tasks land. Legacy tools keep working through the existing Browser Run path.
- **Engine skeleton** `packages/browser-engine` (new package, imports only `@repo/protocol` and its own files): `CdpTransport { send, on }`, the `Driver` interface (open/resume, capabilities, execute, save, release, end), the engine command and result types, the saved-state format types (Playwright storage state plus IndexedDB), and a `createEngine(transport, deps)` stub. Package wired into turbo test and typecheck.
- **Service skeletons** in `packages/services/src/browser/`: `browser-state` (save, load, forget, rewrap, sweep; envelope encryption interface), `intents` (mint, consume, void), `gate` (`evaluateBrowserGate`), `captures`, and the browser service's new session API, all with final types and stub bodies that throw `not implemented` or return `unsupported`. Built in `composeWith`, added to `Services`. tRPC: `agents.browserSettings` and `browser.forget` routers with input schemas and stub service calls.
- **Bindings** in `apps/web/wrangler.jsonc`: the Browser Run conversation Durable Object class in the top-level `exports` map with `{ "type": "durable-object", "storage": "sqlite" }` (no `migrations` array), its binding and the `BROWSER_STATE` R2 bucket at top level, `env.staging` and `env.staging.previews`. A stub class exported from the worker entry. Regenerate `worker-configuration.d.ts` with `wrangler types`.

## Check
`bun run check`, `bun run test`, `bun run build` pass. Unit tests: every tool schema rejects unknown fields and Playwright selector syntax, legacy schemas still accept today's inputs, the gate reply shape for flagged and unflagged clients, the relay union round-trips. `wrangler d1 migrations apply DB --local` applies. `bun run build` then grep `apps/web/dist/client` for `drizzle`: no hits.

## Log
- 16 Dec 2026: dispatched (Opus)
- 16 Dec 2026: merged e3a4bee5. Registry in apps/web/src/server/browser/hosts.ts; new config keys browserMachineId, browserAllowedHosts; R2 buckets must be created before deploy.
