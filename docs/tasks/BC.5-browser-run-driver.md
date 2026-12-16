---
id: BC.5
title: "Browser Run driver: conversation Durable Object, browser service, MCP tools, Live View takeover"
milestone: BC
size: L
status: done
depends_on: [BC.0, BC.2, BC.3, BC.4]
branch: task/BC.5-browser-run-driver
lane: browser-run
executor: claude
---

Spec: `docs/v4/browser-control.md`, sections "One service, one engine, four hosts" (items 4 to 8, Browser Run driver), "Destination policy" (Browser Run), "Human handoff" (Browser Run), "Saved browser state" (When it saves), and open items 1, 2, 9, 13. Probe results in `docs/reviews/browser-probes.md` pick fallbacks only for probes marked `fail`. It wins over anything else, except these overrides:
- Add a 60-second heartbeat alarm that also pings over CDP, so the outbound WebSocket's 15-minute limit from connection open never drops control during a break or a long approval. The idle close stays at last call plus 10 minutes, extended while a takeover or approval is pending, at most 30 minutes in total.
- Live View uses `mode: "full"`, not `tab`.
- During a takeover the new-destination rule and the Fetch policy for top-level navigations are suspended for the member's own hops (SSO), while the allowlist and private-address checks stay live. Visited origins from the takeover are added on hand back. sessionStorage is lost on hand back; say so in `browser_capabilities`.

Probe findings (BC.0): a Live View link gives full control while it lives, not a view-only stream; show it only to the claiming member and close the session on hand back. The Durable Object hold across 10 minutes is unverified until deployed.

## Scope
- The Durable Object class from BC.1 hosting the engine over `env.BROWSER.connectSession`, acquire with `keepAlive` 20 minutes and Guardrails from the conversation's allowlist, persisted `sessionId`, generation, dirty flag, last call and checkpoint times, the save schedule, quota errors as `busy`.
- The browser service: checks (rule 5), session keys and generation fencing (rule 6), run boundaries on both `runs.onEvent` and `events.onAppend` (rule 7), peers (rule 8), audit rows without `currentUrl`, the driver registry choosing Browser Run, VM or machine by `browserLocation` (VM and machine drivers answer `offline` until BC.6 and BC.7 land). Replaces the old `browser-run.ts` path for the MCP tools; artifact testing and PDF export keep their own browsers.
- MCP tool handlers for every tool in the registry calling the service; tool results wrap page material as untrusted browser data.
- Live View takeover: claim, `getLiveView(sessionId, {mode:"full", ...})`, shown only to the claiming member on an Agentum page, hand back closes the session and restores on the next call.
- "Forget browser" and the capability line on the conversation; grant, takeover and approval items reach Needs you through `desk.railSources`.

- From BC.3 (merged): wire the gate's session-loss voiding, the late-discovery request a page jump opens, and intent consumption at dispatch into the service. New agents get `browserNewDestinations: true` on create; `agents.update` keeps `browser*` keys a patch does not name instead of refusing the save, and still refuses changing them. Put the 30-second rule cache in `pi-run-gate.ts` back for non-browser tool keys (BC.3 removed it for every key; only browser keys skip it).

## Check
Unit tests: idle close, heartbeat keeping control past 15 minutes of fake time, eviction recovery (uncontrolled, restore), crash at each save step, run end through the runs service, peer refusal. Run the conformance suite against a local Chromium through the Durable Object host wrapper. If `BROWSER` is reachable from `wrangler dev --remote`, run legacy flows and a two-tab form across two runs, a break and a modal; otherwise record that as not run. `bun run check`, `bun run test`, `bun run build`, client bundle grep for `drizzle`.

## Log
- 17 Dec 2026: dispatched
- 17 Dec 2026: Opus self-review clean, Astra review fixed 5 must-fix groups (audits, per-command policy isolation, dead cache removed, fencing and run-end recovery, claimant-only hand back). Merge conflict with BC.7 resolved on branch (4f3d2b43). Merged. Not run: live Browser Run (remote wrangler cannot host DOs), 10-minute DO hold.
