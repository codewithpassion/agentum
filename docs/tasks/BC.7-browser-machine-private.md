---
id: BC.7
title: "Machine private mode: sidecar, private Chromium, relay transport, tombstones, display takeover"
milestone: BC
size: L
status: done
depends_on: [BC.0, BC.2, BC.3]
branch: task/BC.7-browser-machine-private
lane: daemon
executor: codex
---

Spec: `docs/v4/browser-control.md`, sections "Computer transport", "Private mode on a machine", "Human handoff" (Machine private mode), "Saved browser state" (Machine, private mode), and open item 13 (clipboard clearing after a display takeover). Probe results in `docs/reviews/browser-probes.md` pick fallbacks only for probes marked `fail` (sidecar pipe adoption decides between inherited descriptors and the Unix socket bridge).

Probe findings (BC.0): always pass `--password-store=basic` (a locked keyring stalls Chrome's network). The AppArmor step needs `sudo`; the sandbox self-test ran only with `--no-sandbox` here, so treat the sandbox path as untested and keep the refusal when the self-test fails.

## Scope
- Relay: `browser_open`, `browser_command`, `browser_blob`, `browser_end` through `computer-relay-core.ts` and `apps/agentum/src/computer.rs`, routing fields stripped, validated again in Rust, ordered chunks with a final SHA-256, audit logger excluding payloads, the optional versioned browser capability. Server tombstones for undelivered `browser_end`, sent on reconnect before any `browser_open`; Rust refuses superseded profile IDs and generations.
- Rust: `--allow-browser=private` and repeatable `--browser-origin`, Linux only; Playwright-pinned Chromium download into `paths.state_root.join("chromium-<revision>")` with sandbox self-test using the pipe flags; AppArmor profile in a named `sudo` step of `agentum setup` on Ubuntu 24.04; profile folders `paths.state(&instance).join("browser").join(<profile id>)` 0700; restore-on-startup prefs; own Xvfb display per browser; launch flags including the proxy and WebRTC flags; lifetime, sweep at 24 hours after the last command, LRU cap of four, `Browser.close` then process-group kill; uid classification for the enforcement level.
- Sidecar `apps/browser-sidecar` (or `packages/browser-engine/hosts/sidecar`): `bun build --compile` binary hosting the engine and the loopback proxy, shipped in the agentum release.
- Machine binding: opt-in recorded with the machine ID; reassigning through `agents.update`, `update_agent` or `machines.assignComputer`, or revoking the machine, ends the agent's machine browsers, sends tombstones and clears the opt-in.
- Display takeover: `browserProfile` viewer target on the desktop route, authorized only against an active browser takeover lease held by the signed-in member; server-only routing field; Rust dispatches screenshot, input and clipboard to that display; clipboard cleared on hand back.
- The machine driver in the browser service registry (its stub file from BC.1, plus its line in `apps/web/src/server/browser/hosts.ts`).

- From the BC.4 review: wire the machine tombstone queue port in compose and the browser tick job, and make the expiry sweep skip rows that keep failing so they cannot starve the rest.

## Check
`cargo test` in `apps/agentum`: flags, profile paths, survival across run end, LRU cap, sweep, tombstones, uid classification, relay validation. Run private Chromium on this Linux host with the sidecar and the conformance suite; kill and relaunch restores a session cookie and two tabs. Unit test: reassigning the machine ends the old browser. `bun run check`, `bun run test`, `bun run build`.

## Log
- 17 Dec 2026: dispatched
- 17 Dec 2026: Opus review, 4 must-fix fixed. Merged 20a1b410. Not run: sandboxed Chromium launch (needs AppArmor via sudo), arm64 execution, live takeover. Nits to BC.8: hand back limited to lease holder, Chromium zip SHA-256 pin.
