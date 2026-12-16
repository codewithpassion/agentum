# @repo/browser-engine

The browser engine does all page work for browser control over raw CDP. The
spec is `docs/v4/browser-control.md`. Every host runs this one package: the
Browser Run Durable Object, the VM sidecar and the machine client.

## Boundary

The package imports only `@repo/protocol`, its own files and `bun:test`.
`scripts/boundary-lint.ts` enforces this, so `bun run check` fails on any
other import. It reads no globals. A host passes in a `CdpTransport` and
`EngineDeps` (clock, destination policy, limits), so the same code runs in a
Worker, a sidecar or a browser extension.

## Files

| File | What it holds | Owner |
| --- | --- | --- |
| `transport.ts` | `CdpTransport { send, on }`, the one way the engine reaches a browser | BC.1, final |
| `commands.ts` | `EngineCommand`, `EngineResult` and capture handles | BC.1, final |
| `driver.ts` | The `Driver` interface every backend implements, and its open, save and end types | BC.1, final |
| `state-format.ts` | `SavedBrowserState`, the format each driver exports and restores | BC.1, final |
| `engine.ts` | `createEngine(transport, deps)`. A stub until BC.2 | BC.2, with BC.9 for the remaining tools |
| `index.ts` | The public API. Import from `@repo/browser-engine` only | BC.1 |

The types in `transport.ts`, `commands.ts`, `driver.ts` and `state-format.ts`
are the contract the later tasks build against. Change them only through a
contract change, never inside one backend's task.

## Checks

`bun test` and `bun run typecheck` in this folder. Turbo runs both from the
root.
