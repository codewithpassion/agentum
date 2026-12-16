---
id: BC.8
title: "Shared Chrome tab: extension, native host, grant handshake"
milestone: BC
size: L
status: done
depends_on: [BC.7]
branch: task/BC.8-browser-shared-tab
lane: daemon
executor: claude
---

Spec: `docs/v4/browser-control.md`, section "Shared tab on a machine" in full, "Human handoff" (Shared tab), "Approvals and requests" rule 8, "Tool contract" (Feature fallback rows for the extension). Probe results in `docs/reviews/browser-probes.md` decide upload and hidden-tab capture.

## Scope
- `apps/browser-extension`: MV3, fixed `key` in the manifest, the engine host over `chrome.debugger` on the granted tab, native messaging with chunking over 512 KiB, session nonce and increasing sequence, popup with the pairing code, Grant and Stop, badge for pending grants, the warning that a shared tab carries the account's permissions. Built with bun.
- Rust: `--allow-browser=shared-tab` with an origin list, native host binary mode and manifests for Google Chrome on Linux and macOS (pinned extension ID), pairing with a per-profile random key over a user-only local socket and a one-time challenge, uid equality check with Chrome's user, heartbeat.
- Server: `browser_grant` requests opened by the gate (BC.3), pushed over the relay, completed with the grant epoch and granting member; grant ends at run end, Stop, detach, tab replacement, disallowed navigation or lost heartbeat; answers routed only to the granting member. `new_tab`/`close_tab` answer `unsupported`; popups unattached and reported in capabilities; download blocking at the Response stage and `a[download]` refusal.
- The shared-tab driver in the browser service registry (its stub file from BC.1, plus its line in `apps/web/src/server/browser/hosts.ts`).

- From the BC.7 review (spec requirements): accept hand back of a browser takeover only from the member holding the lease; pin the downloaded Chromium archive to a SHA-256 per revision and refuse a mismatch; re-validate owner origins read from the config file; stop the private Chromium processes when the daemon is replaced.
- From BC.3: route `browser_grant` answers and approvals touching a shared tab only to the granting member, and make a call that waited for a grant usable once the extension reports the new grant epoch.

## Check
`cargo test`: pairing, replay, uid check, chunking, lost heartbeat. `scripts/e2e/browser-extension.ts` with Chrome for Testing and a throwaway profile: sign-in reuse on a fixture, the two-step grant with code, Stop, origin change ends the grant, popups unattached, approvals routed to the granting member (record as not run what needs a live deployment). `bun run check`, `bun run test`, `bun run build`.

## Log
- 17 Dec 2026: dispatched (Opus)
- 17 Dec 2026: Opus self-review 3 must-fix fixed; Astra review merged main, wired MCP dispatch, fixed 5 must-fix. Merged 3ea2f87d. Not run: macOS native host build, live multi-member routing.
