# Browser services

The server side of browser control. The spec is `docs/v4/browser-control.md`.
BC.1 fixed the types and wired everything into `composeWith`. Each stub throws
`NotImplementedError` or answers `unsupported`, and names the task that fills
it.

## Layers

- MCP tools come from the registry in `@repo/protocol/browser`
  (`packages/mcp/src/tools/browser.ts`). A call to one of the five legacy
  tools that uses only the old inputs runs through `service.ts`, the legacy
  Browser Run path. Every other call goes to `session.ts` through the `call`
  port.
- `session.ts` is the session API: checks, generation fencing, run
  boundaries, audit, and the driver registry.
- `drivers/registry.ts` maps each backend to its driver. It has one line per
  backend and is already complete. A driver task edits only its own file.
- A driver wraps a host. A host is the process that owns the live browser. The
  app builds the hosts in `apps/web/src/server/browser/hosts.ts`. A backend
  with no host answers `offline`.
- `browser-state.ts`, `captures.ts`, `intents.ts`, `gate.ts` and `settings.ts`
  each own one table or one decision. `ports.ts` lists what the app provides:
  the `BROWSER_STATE` bucket, the hosts and the legacy session store.

## Who owns which file

| File | Owner |
| --- | --- |
| `gate.ts` (`evaluateBrowserGate`), `intents.ts`, `settings.ts` | BC.3 |
| `browser-state.ts`, `captures.ts`, the tick sweeps | BC.4 |
| `session.ts`, `drivers/browser-run.ts`, `apps/web/src/server/browser/browser-run-object.ts`, retiring `service.ts` | BC.5 |
| `drivers/vm.ts` | BC.6 |
| `drivers/machine.ts`, the relay's browser routing in `computer-relay-core.ts` | BC.7 |
| `drivers/shared-tab.ts`, the grant card | BC.8 |
| The remaining tools in the engine | BC.9 |

A host task adds its own file beside `hosts.ts` (`browser-run-host.ts`,
`vm-host.ts`, `machine-host.ts`, `shared-tab-host.ts`) and one line in
`hosts.ts`.

## Decisions BC.1 made

- `browser_sessions` is gone. The legacy tools keep a conversation's Browser
  Run session ID in that conversation's `BrowserRunConversation` Durable
  Object, through `LegacyBrowserSessionStore`. The object is named by
  `browserRunObjectName`.
- A takeover's display is `{ reason, target }`. The target is
  `{ kind: "computer", machineId }` or
  `{ kind: "browser", conversationId, backend }`. Migration 0069 rewrites the
  stored rows, and `takeoverDisplaySchema` still reads the old
  `{ machineId, reason }` shape. Dedup compares the target, and so does
  `TakeoverLease`. Taking a browser target throws until BC.5.
- Archiving a conversation emits no event, so `createSessionsService` takes an
  `afterArchive` hook. Compose wires it to `browserSessions.endConversation`.
  Run ends, agent archive and machine changes reach `browserSessions.onEvent`.
  That handler is registered on both `runs.onEvent` and `events.onAppend`.
- The machine opt-in is stored under the runtime config key
  `browserMachineId`, and the agent's allowlist under `browserAllowedHosts`.
  Both sit next to `browserLocation`, `browserMode` and
  `browserNewDestinations`.
- Machine `browser_end` tombstones live in `MachineRelay` storage (BC.7), not
  in D1.

## Before the first deploy

Create the R2 buckets `agentum-v2-browser-state` (production) and
`agentum-v2-staging-browser-state` (staging and previews). `wrangler.jsonc`
binds them as `BROWSER_STATE`, and a deploy fails while they are missing.
