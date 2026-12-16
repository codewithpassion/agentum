---
id: BC.10
title: "Browser control end to end: conformance on every host, the e2e scripts, open findings"
milestone: BC
size: M
status: done
depends_on: [BC.6, BC.8, BC.9]
branch: task/BC.10-browser-e2e
lane: e2e
executor: claude
---

Spec: `docs/v4/browser-control.md`, "Delivery and acceptance", "Settings and build pieces" (End-to-end scripts) and the "Tests" paragraph of "Saved browser state" (End to end).

## Scope
`scripts/e2e/browser-vm.ts`, `scripts/e2e/browser-extension.ts` (if BC.8 did not finish it) and `scripts/e2e/browser-conformance.ts` running the conformance suite on every host reachable from this machine. The end-to-end flow: log in with `fill_secret` to a fixture that keeps its token in IndexedDB and rotates it, let the Browser Run idle alarm close the session and the VM sleep, send another message and check the agent is still logged in on the same tabs with the newest token; on Browser Run also log in through a Live View takeover. Fix small breakages on this branch; file larger ones as findings in `docs/reviews/tasks/BC.10.md`. Record every step that could not run here and why.

Also close these review nits from BC.9: hidden (`display:none`) file inputs behind a visible label or button can be targeted for upload; VM staged upload files mode 0600 owned by `agentum-browser`; late-origin approvals consumed the same way on every host (per top-level navigation).

## Check
The scripts run, or print exactly which external resource they lack. `bun run check`, `bun run test`, `bun run build`, `cargo test` in `apps/agentum`.

## Log
- 17 Dec 2026: dispatched (Opus)
- 17 Dec 2026: merged b3ca653d. Conformance on 5 local hosts, login flow on Browser Run core and VM. Not run: staging Browser Run, DO hold, AppArmor sandbox, deployed VM egress, macOS host, multi-member approvals. Open: shared tab off silently on long socket path; one target crash ends whole browser.
