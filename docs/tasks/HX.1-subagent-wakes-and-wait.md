---
id: HX.1
title: "Subagent wakes, wait_subagents and visible result cuts"
milestone: HX
size: M
status: done
depends_on: []
branch: null
lane: services-runs
executor: claude
---

From the Hermes comparison (`docs/analysis/hermes-2026-12/report.md`, consensus item 4). A parent run's end cancels its subagent tree (`cancelSubagentTree`, called from `appendRunEvent` on `run.finished`, `run.failed` and `run.interrupted` in `packages/services/src/runs.ts`). So a parent has to stay live and poll `subagent_status`. The code suggests two waste paths. A parent that finished normally may get one wake run per child its own end cancelled, because `wakeHandoffParent` skips cancelled children only when the parent is `cancelled` too. And a parent that already read a child's answer through `subagent_status` still gets a wake run when that child ends.

## Scope

1. Write failing tests first, in `packages/services/src/runs.test.ts`:
   - A parent completes with `done` (and `failed`) while a subagent is live. Assert no `handoff-wake:` run is started for that parent. The existing `parent %s ends its live subtree` test is the starting point.
   - A parent reads a finished child's result through `subagentStatus`, then the child's wake should not start a new run. Decide the cleanest rule (for example: record that the parent read the final result, and skip the wake when it did) and test it.
   If the first test passes on current code, the leak is not real. Then change no lifecycle code for it and say so in the review file.
2. Fix the wake rules so both tests pass. Keep every existing rule: a parent that is itself a subagent is never woken; a hand-off to the same agent wakes nothing; wakes stay idempotent per child.
3. Add a `wait_subagents` MCP tool next to `subagent_status` in `packages/mcp/src/tools/agents.ts`, wired through the same ports and service as the other subagent tools. It takes a list of the caller's own subagent run ids (at most the live-child cap) and blocks until all of them have ended or a timeout passes, capped like `subagent_status`'s 25 s long poll. It returns each child's status and result. A run may only wait on its own subagents. Only offer it where the other subagent tools are offered.
4. Results that get cut must say so. `handoffWakeText` in `packages/services/src/runs/handoff-wake.ts` cuts at 8,000 characters with no marker. Add a visible marker that gives the full length and tells the agent how to read the rest: `read_session` on the child's session, or `subagent_status`. Cap `subagent_status` and `wait_subagents` results the same way with the same marker, so a long child answer cannot flood the parent's context.
5. Update the subagent text in the agent prompt and `docs/v3/subagents.md` to describe `wait_subagents` and the stay-live rule in one or two sentences.

## Out of scope

Grouped fan-out with a single wake, a parent that ends its turn while children run, output schemas. The debate rejected them for now.

## Check

- The new tests fail on the base commit for the reason stated, or the review file records that the leak test passed on base.
- `bun run check`, `bun run test` and `bun run build` pass.

## Log
- 2026-12-08: added by controller from the Hermes comparison debate.
- 2026-12-08: dispatched to an Opus agent.
- 2026-12-08: merged at bd82fe33, review clean after 1 fix round. The wake leak was real (test failed on base).
