# HX.1 review: subagent wakes, wait_subagents and visible result cuts

## Verdicts
- Round 1 (80fee927): must-fix. The cut notice in a wake pointed at `read_session` on the child's session, which the wake run can never read. `waitSubagents` called `getRun` for every id on every 500 ms poll, which could pass D1's per-invocation query limit over a 25 s wait on five grandchildren.
- Round 2 (e436b7b3): clean. The wake's notice now only names the session, and `waitSubagents` polls all statuses in one query and reads each summary once at the end.

## The leak was real
The new test `a parent that ends %s with a live subagent gets no wake for the child its end cancelled` failed on the base commit (a12af3be) for both `done` and `failed`. Each run started one `handoff-wake:` run with the text "Work you handed off was cancelled: run ... Decide what to do next." The parent's `completeRun` writes its status, `appendRunEvent(run.finished)` calls `cancelSubagentTree`, `cancelOwnedRun` on the child calls `wakeEnded`, and the guard only skipped cancelled children of a `cancelled` parent.

## What was built
- Wake rules in `wakeHandoffParent`:
  - A cancelled subagent whose parent has ended (any status outside queued, offered, running, waiting) wakes nothing. This also covers an `interrupted` parent, which the spec did not name. Its end cancels the tree the same way, so the wakes were the same waste.
  - A subagent whose end the parent already saw wakes nothing. The rule is checked against a `run.result_read` event on the child.
  - Unchanged: a subagent parent is never woken, a same-agent hand-off wakes nothing, and the per-child request id keeps a wake once per child.
- The read rule. When `subagent_status` or `wait_subagents` returns an ended subagent to its direct parent, the service records `run.result_read` on the child, once. It also cancels a `handoff-wake:<child>` run that is still queued or offered. Both halves are needed. The wake is normally created a few milliseconds after the child's status write, so it usually exists when the parent reads. But a 500 ms poll can land between the two, and then the event stops the wake from being started. A read while the child is still working counts for nothing.
- The read is an event and not a column, because only HX.2 and HX.4 may change the schema among the HX tasks. `events.type` is free text, so the new type needs no migration. It is not in the session stream frames or the transcript (`run.*` types are not `message.%` or `tool.%`).
- `wait_subagents({ ids, waitMs })` in `packages/mcp/src/tools/agents.ts`, wired through `SubagentsPort.wait` and `runs.waitSubagents`. It takes 1 to `MAX_LIVE_SUBAGENTS` (5, now one constant in `@repo/db/shared` that the subagent guard SQL also uses) ids and checks every id with `ownSubagent` before it waits. It waits on one shared deadline, capped at 25 s by the tool schema like `subagent_status`, and returns each child's state, status text and answer in the order asked. It is offered wherever `subagent_status` is.
- Cut marker. `runs/result-cut.ts` cuts at 8,000 characters and adds `[Cut at 8000 of N characters. ...]`. `subagent_status`, `wait_subagents` and the MCP `stop_subagent` reply cut the answer and the error, ending with "Read the rest with read_session on session <child session>." A parent can read its own subagent sessions, and `sessions.test.ts` pins that. The wake puts its notice in the trusted header, outside the untrusted block. It says "The full text stays in session <id>, where a person can read it." A wake is a new run W, a child of the parent P. W cannot read a subagent session in P's tree, or a hand-off child's session of another agent, and `subagent_status` refuses it too, because the child's parent is P and not W. So the spec's "read_session or subagent_status" hint holds only for a live parent. I did not widen visibility for wake runs, because that is a security choice.
- The agent prompt and `docs/v3/subagents.md` describe `wait_subagents` and the stay-live rule. The doc also covers the wake rules and the cut. The MCP README lists the new tool.

## Nits left
- The usual path cancels a wake rather than skipping it. So a read leaves a queued-then-cancelled run in the parent's thread, with its `message.user` event that holds the wake text. A cancelled run is listed under the desk's done-today runs. It does not reach Needs you, which lists only failed and interrupted runs. This is still cheaper than base, where the wake ran.
- The MCP `stop_subagent` reply goes through `subagentStatus`, so it marks the stopped child read and cancels the wake that the stop just queued. Through MCP, stopping your own helper no longer wakes you. That closes TH.6's nit. The service test for a cancel while the parent is live calls `runs.stopSubagent` directly and still sees one wake.
- A narrow race is left. The wake's `resultRead` check can run before the parent appends the event, and the wake insert can land after the parent's search for a queued wake. Then the wake runs as before.
- A `wait_subagents` reply for a still-pending child says "Check it with subagent_status." That is valid, but it could name `wait_subagents`.
- No test counts queries in a multi-poll wait, so a return to per-poll `getRun` would not be caught.
- `read_session` returns no text for message events whose payload went to R2 (over 64 KB of JSON). That is a pre-existing limit, so a very long child answer cannot be read in full through it either.

## Ideas beyond scope
- Let a wake run read the session of the child that woke it, so its cut notice can offer `read_session`. This needs a visibility rule scoped to one child session.
- Delete, rather than cancel, a queued wake the parent made redundant, so the thread stays clean. That needs care with the append-only `events` rows.

## Not verified
- No staging check. A live parent on a machine polls a long child with `wait_subagents`, and no wake follows (controller's check).
- No browser check. The change is in services and MCP only.

## Steps for Dom
None. No migration, no new binding or secret.
