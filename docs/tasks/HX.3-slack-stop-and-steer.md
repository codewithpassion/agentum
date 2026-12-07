---
id: HX.3
title: "Stop and steer a live run from Slack, machine steer spike"
milestone: HX
size: L
status: done
depends_on: []
branch: null
lane: slack-runtime
executor: claude
---

From the Hermes comparison (`docs/analysis/hermes-2026-12/report.md`, consensus item 2). A person in a Slack thread cannot stop or steer a running run. The web app can: `cancelRun` in `packages/services/src/runs.ts` takes a user principal, and a message sent while a run works is steered on runtimes that can steer (only Pi today) and queued otherwise. Slack interactions already resolve a Slack user to a Clerk user principal through `identity_links` (`principalOf` in `packages/services/src/slack/requests.ts`). Hermes has `/stop` and `/steer` (`gateway/session_busy_controls.py` in `~/devel/third-party/hermes-agent`).

## Scope

1. **Stop button (required).** While a run that replies in a Slack thread is live, show a Stop button in that thread. Pick the cleanest place: the thread status message, or a small message posted when the run starts and updated or removed when it ends. Clicking it calls `cancelRun` as the linked user. Unlinked Slack users are refused as they are today. The same authorization as the web cancel applies. The button must stop working once the run ends, and a second click must do nothing harmful.
2. **Slack steering (required).** A message from a linked member in the thread of a live run goes through the same steer-or-queue path the web uses, so Pi runs are steered and others queue. Check what happens today first; if Slack already queues, only the steer half is new.
3. **Machine steer spike (required as a finding, build only if proven).** The Rust client keeps Claude Code's stdin open in stream-json mode (`apps/agentum/src/claude.rs`). Find out with a small local experiment whether Claude Code acts on a second user message written to stdin while a turn is running. Use the real `claude` binary, one short prompt, and no load generation. Write the result, the Claude Code version and the exact frames used into `docs/reviews/tasks/HX.3.md`.
   - If it works, add a steer path for machine runs: the server sends the steer to the client over the existing push channel, the client writes it to stdin, and the daemon advertises a feature flag so old clients keep queueing. Add Rust tests (`cd apps/agentum && cargo test`).
   - If it does not work, do not build anything for machines. Record the finding and that machine runs keep queueing. This is not blocked; the task is done.

## Check

- Service tests for the Stop action: linked owner stops the run, unlinked user refused, click after the run ended is harmless. A steer test for Slack on a steer-capable runtime and a queue test on another.
- `bun run check`, `bun run test` and `bun run build` pass, plus `cargo test` if the Rust client changed.

## Log
- 2026-12-08: added by controller from the Hermes comparison debate.
- 2026-12-08: dispatched to an Opus agent.
- 2026-12-08: merged at b4ce3cca, review clean after round 3. Spike proved Claude Code 2.1.333 takes a mid-turn message, so machine steering shipped. Migration renumbered to 0064.
