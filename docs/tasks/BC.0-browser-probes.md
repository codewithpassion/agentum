---
id: BC.0
title: "Browser control B1: probes that settle the fallback table"
milestone: BC
size: M
status: done
depends_on: []
branch: task/BC.0-browser-probes
lane: probes
executor: claude
---

Spec: `docs/v4/browser-control.md`. It wins over anything else, except the overrides below.

## Scope
Phase B1 of "Delivery and acceptance". Write each probe as a runnable bun script under `scripts/probes/browser/` and run every probe this host can run. Record results in `docs/reviews/browser-probes.md`: one row per probe with status `pass`, `fail` or `unverified` (could not run here, with the reason), the evidence, and the fallback row of "Feature fallback" that applies. A probe that could not run is `unverified`, not failed: later tasks build the primary path for it.

Probes:
- Browser Run (needs the native `BROWSER` binding; runs only against `wrangler dev --remote` or staging, which the controller may deploy; write it so it runs from a tiny Worker under `scripts/probes/browser/browser-run-worker/` and mark unverified if no account access): native `acquire` with Guardrails, Guardrails coverage of WebSockets, `connectSession` held across a 10-minute idle, popup paused before its first request, Live View in `full` mode (override: not `tab`) and `closeSession` ending a viewer, per-origin export and restore of an IndexedDB login.
- VM (build `apps/web/container/Dockerfile` locally with docker if available): sandbox as `agentum-browser`, NSS trust via certutil, per-context proxy with WebSocket, memory per context. "Intercepted hosts through the proxy" needs Cloudflare's container intercept: unverified locally.
- Extension (Chrome for Testing with a throwaway profile): native messaging framing, wrong extension IDs rejected, `DOM.setFileInputFiles` through `chrome.debugger`, Response-stage download blocking, hidden-tab capture.
- Machine (this host is Linux): Playwright-pinned Chromium with `--remote-debugging-pipe` and the sandbox on, a `bun build --compile` binary adopting inherited pipe descriptors 3 and 4.

## Check
Every probe script runs or prints a clear `unverified: <reason>`. `docs/reviews/browser-probes.md` lists every probe above. `bun run check` passes.

## Log
- 16 Dec 2026: dispatched (Opus)
- 16 Dec 2026: merged 083982d9. 13 pass, 1 fail (popup Fetch on Browser Run), 4 unverified.
