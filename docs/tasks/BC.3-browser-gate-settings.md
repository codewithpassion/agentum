---
id: BC.3
title: "Browser gate contract on all runtimes, intents, ask keys, settings procedure"
milestone: BC
size: L
status: done
depends_on: [BC.1]
branch: task/BC.3-browser-gate-settings
lane: gate
executor: claude
---

Spec: `docs/v4/browser-control.md`, sections "Approvals and requests", "Human handoff" (the gate parts), "Settings and build pieces" (Settings, UI location picker), and open items 2, 6, 7, 8, 10. It wins over anything else, except these overrides from the open items:
- `needs-approval` keeps `required` in its reply. Only clients that send the capability flag get `{action, intentId?, requestId?}`. Old binaries keep working.
- Managed runs carry `toolUseId` and `kind` through the gate. Managed takeover is a custom tool answered with `sendCustomToolResult`, not `confirmTool`.
- The runtime config check lives in `assertAgentPatch`, which knows the current config, so `agents.changeRuntime` and unrelated updates cannot restore revoked browser settings or keep a machine opt-in.
- Approvals bind to the grant epoch where one exists. Several waits for one run combine: the gate returns the existing request for the same run, tool and digest. Approval summaries name the origin in the redacted summary only (the request row), which is the one allowed exception to "no origin outside a blob"; say so in a code comment.
- A wait whose browser control or session is lost resolves as `session_lost` and voids its intent.

## Scope
- Server: `evaluateBrowserGate` and `intents` from BC.1 made real: rules 3 to 8, intents minted and consumed atomically by run, tool and digest, with expiry; late-discovery requests reused per run and origin.
- `apps/web/src/server/routes/machine-runs.ts` needs-approval route, `pi-run-gate.ts` (no 30-second cache for browser keys), `packages/services/src/managed/{gateway,service}.ts` (`always_ask` for gateable browser tools).
- Rust hook `apps/agentum/src/approvals.rs`: send the capability flag and the full input (up to 64 KiB for browser tools), wait on the returned request ID, never open its own request for flagged replies; takeover answered with the outcome text as deny reason. Touch no other Rust file.
- `request_human_takeover` with optional `target`, registered for runs whose browser allows takeover (all three runtimes); requests and takeover services use the target union from BC.1.
- Ask keys: `browserAsksByDefault` beside `desktopAsksByDefault`, labels for never-ask tools apart from gateable keys, Always allow refused for `fill_secret` and never skipping the new-destination rule; rule changes refused unless a member on a browser session.
- `agents.browserSettings` service and router (owner or org admin on a browser session), validation against the agent's VM, machine and Guardrails limits (at most 50 hostnames, one wildcard, no scheme or port); `BrowserSwitch` and a location picker in the agent profile use it.

## Check
Unit tests for: gate allow and wait, flagged and unflagged reply shapes, intents consumed once and two identical calls needing two intents, old client sending no input fails closed, late-discovery reuse, wait voided on session loss, rule-change refusal over OAuth and desk keys, `changeRuntime` not restoring settings, Always allow refused for `fill_secret`. `cargo test` in `apps/agentum` for the hook. `bun run check`, `bun run test`, `bun run build`.

## Log
- 16 Dec 2026: dispatched
- 17 Dec 2026: internal Opus review, 7 of 8 must-fix fixed. Merged 9e7bf0dd. Finding 8 (new-agent default) moved to BC.5. Follow-ups for BC.5: session loss, late-discovery request, intent consumption at dispatch; BC.8: grant answers to the granting member. Deploy server before the new Rust binary.
