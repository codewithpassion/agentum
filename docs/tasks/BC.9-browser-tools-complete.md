---
id: BC.9
title: "Browser tools B7 and B8: input rules, late discovery, diagnostics, uploads, GIF, evaluate, fill_secret"
milestone: BC
size: L
status: done
depends_on: [BC.5]
branch: task/BC.9-browser-tools-complete
lane: engine
executor: codex
---

Spec: `docs/v4/browser-control.md`, phases B7 and B8 of "Delivery and acceptance", "Tool contract" (press, hover, scroll, history, wait, console, network, upload, dialog, gif, evaluate), "Approvals and requests" rule 5 (late discovery), "Destination policy and data" (fill_secret, Uploads, Data access), and open item 12. It wins over anything else, except this override: after `fill_secret` resolves its target, the engine marks the document `sensitive` before it sends the secret value, not after.

## Scope
- Engine (`packages/browser-engine`): `press` (fixed key list), `hover`, `scroll`, `history`, `wait`, `console`, `network` with cursors and gap flags; late discovery failing an unpredicted top-level request to a new origin and returning `approval_required` with the origin; `evaluate` (4 KiB, 2 s deadline, 8 KiB JSON result, session ends on timeout); `gif` at 2 fps, 15 s, 800 px, 5 MiB; `upload` via `DOM.setFileInputFiles` on staged files and via the isolated-world `DataTransfer` path where the host has no file system; `fill_secret` through `Page.createIsolatedWorld` and one `Runtime.callFunctionOn` with the synchronous checks the spec lists; text results scrubbed of known secret values; `sensitive` screenshots and recordings until the tab navigates.
- Server: upload resolution (`canReadAt`, current version SHA-256 bound into the intent, MIME allowlist, 10 MiB cap, streaming to the driver); `fill_secret` checks at gate and dispatch (granted, run scope, `env` mode with non-empty `allowedHosts`, proxy refused) against the grant's current revision; GIF and screenshot captures through the BC.4 captures store; Browser Run `cpu_ms` limit for GIF encoding set after measuring 30 frames.
- Conformance suite additions for every new operation, run on every host that is live in this checkout.

## Check
Conformance suite on local Chromium and the Browser Run host wrapper: hostile page instructions stay data, changed forms give `stale_ref`, denied download, dialog during an action and between runs, upload by path and digest with a real multipart submission, `fill_secret` grant, scope, mode and host checks, element replacement fails, `sensitive` captures after a fill, capture expiry on read and Keep. `bun run check`, `bun run test`, `bun run build`.

## Log
- 17 Dec 2026: dispatched (Astra)
- 17 Dec 2026: Opus review 1 must-fix (secret prefix in capped text) fixed; merge conflict with BC.8 resolved on branch, shared-tab fill_secret and upload guards added. Merged 4e47ad44. Nits: hidden file inputs not targetable, VM staged files 0644, late approval consumed per request on VM/machine but per command on Browser Run.
