# @repo/browser-engine

The browser engine does all page work for browser control over raw CDP. The
spec is `docs/v4/browser-control.md`. Every host runs this one package: the
Browser Run Durable Object, the VM sidecar and the machine client.

## Boundary

The package imports only `@repo/protocol`, its own files and `bun:test`.
`scripts/boundary-lint.ts` enforces this, so `bun run check` fails on any
other import. The engine reads no environment variables. A host passes in a `CdpTransport` and
`EngineDeps` (clock, destination policy, ID source), so the same code runs in a
Worker, a sidecar or a browser extension.

## Files

| File | What it holds | Owner |
| --- | --- | --- |
| `transport.ts` | `CdpTransport { send, on }`, the one way the engine reaches a browser | BC.1, final |
| `commands.ts` | `EngineCommand`, `EngineResult` and capture handles | BC.1, final |
| `driver.ts` | The `Driver` interface every backend implements, and its open, save and end types | BC.1, final |
| `state-format.ts` | `SavedBrowserState`, the format each driver exports and restores | BC.1, final |
| `engine.ts` | `createEngine(transport, deps)`. Command queue, deadlines and dialogs | BC.2, with BC.9 for the remaining tools |
| `controller.ts`, `tab.ts` | Recursive auto-attach, document lifetimes, browser-wide interception | BC.2 |
| `actions.ts`, `interactions.ts`, `references.ts`, `feeds.ts` | Input dispatch, AX, evaluation, waits and diagnostics | BC.2, BC.9 |
| `gif.ts`, `redact.ts` | Viewport recording and text redaction | BC.9 |
| `storage.ts`, `world.ts`, `codec.ts` | Storage caps, origin visits and isolated-world serialization | BC.2 |
| `api.ts`, `index.ts`, `index.d.ts` | Shared contracts, runtime entry and DOM-free type entry for hosts | BC.2 |

The types in `transport.ts`, `commands.ts`, `driver.ts` and `state-format.ts`
are the contract the later tasks build against. Change them only through a
contract change, never inside one backend's task.

## Host lifecycle

Import from `@repo/browser-engine`. Supply one conversation-scoped flat CDP
transport and call `start()` before opening any URL. The host owns the
transport and browser lifetime. The engine installs browser-wide document
interception before auto-attach, including for popups. The host policy
receives normalized origins and decides which destinations are allowed.
Network-level filtering and context isolation belong to the host.

Keep the engine attached across runs. A changed command scope invalidates
refs, feed cursors and dialog IDs. Call `dismissIdleDialogs()` at the idle
alarm before exporting. The next command reports any idle dismissal. Call
`close()` to detach. After `onUncontrolled`, discard the connection and
restore into a fresh browser. Never retry an uncertain mutation automatically.

### Uploads and sensitive documents

A host with a file system supplies `files.stage` and `files.remove`. Chromium
reads the file when a form submits. The engine therefore keeps it until a
new document commits, the target closes, or the engine loses control.
Remote uploads send 256 KiB chunks to an isolated world. Both paths check
the digest before touching the target.

The engine remembers secret values for text redaction across runs. A fill
marks the loader sensitive and invalidates any recording before the CDP
call carries the value. This survives a lost reply, hash navigation, and
history restoring that loader. Close the session on evaluation timeout.

## Checks

`bun test` and `bun run typecheck` in this folder. Turbo runs both from the
root.


The local conformance test needs OpenSSL for a disposable HTTPS fixture and Linux Chrome for Testing revision 1248
(`bunx playwright install chromium` in `apps/web`), or set `CHROMIUM_PATH`
to the executable. The test skips when the executable is absent. Only the
local test launcher disables the sandbox. It uses disposable profiles and
two loopback fixture origins.

A Bun test for another host can call `runConformance(launch)` from
`conformance/suite.test.ts`. Each launch returns a fresh `{ transport,
dispose }`. The browser must reach the test server on both 127.0.0.1 and
localhost, with site isolation enabled. The suite disposes the first
browser before checking storage in the second.
