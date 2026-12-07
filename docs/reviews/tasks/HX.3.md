# HX.3 review: stop and steer a live run from Slack, machine steer spike

Branch `task/HX.3-slack-stop-steer`.

## Review

**Round 1 (986484fa): must-fix, one item.** `sendWhileWorking` on the web
did not check that the sender is the person the run works for, so another
member could steer a run in a shared hand-off sub-thread, and the new machine
steer path widened that to machine runs. Fixed by moving the same-person
check into `steerWorking`, with a test in `runs.test.ts`. Nit 1 was fixed
too: a late click on a stopped run no longer rewrites "Stopped by Dom." as
"Stopped.", and the test checks it.

**Round 2 (277356e8): must-fix, one item.** The round 1 fix compared actors
as well as the person, so the person a hand-off run works for (actor `agent`)
could no longer steer it from the web, which worked on main. Fixed in the
next commit: `steerWorking` compares only `onBehalfOfUserId` and requires a
user sender, with a test that a hand-off's run is steered by its person.

**Round 3 (289dc6ea): clean.** The person a hand-off run works for can steer
it from the web again, because the check compares only `onBehalfOfUserId`.
Nobody else can: another member's `onBehalfOfUserId` differs, a run with a
null `onBehalfOfUserId` (trigger, peer, system, wake) never matches, and a
sender whose actor isn't a user is refused. Nits from round 3:

- No test pins the null `onBehalfOfUserId` case: a member's message to a
  trigger or peer run in a thread they can see should queue.
- The hand-off test rewrites the actor columns on a plain UI run instead of
  building a real hand-off sub-thread.
- The `continuationOf` plus `steer` caveat below still stands.

Nits left from round 2:

- `keepStopped` can't tell a message that already says "Stopped by X" from
  one whose first update failed after its retries. A later click then leaves
  the button on a cancelled run.
- `steerSessionRun` relies on `prepared.subject` being the sender. A caller
  that passed `continuationOf` together with `steer` would break that. No
  caller does.

Nits left from round 1:

- The steered `message.user` event is appended after the atomic write of the
  dedupe row, not inside it, and its text is not cut to `EVENT_TEXT_CHARS`.
  `sendWhileWorking` did the same before this task.
- A steer can, rarely, be both written and queued: when the relay's 2 s runs
  out after the daemon wrote it, or when the daemon's 1.5 s runs out during
  the write. A comment in `claude.rs` says so.
- `restoreStatus` can show "is thinking…" again if the run ends between its
  read and its call. Slack expires the status.
- A transient retry of the Stop post can leave a second Stop message. Other
  Slack posts use the same `withRetry` pattern.
- The fake-Slack flag in `slack-events.test.ts` hides the call after a Stop
  post even when no status was shown again.
- If the extra turn of a steered machine run fails, the run reports the
  failure and the first turn's answer is not shown. The 30 s read grace has
  no test.
- `steerSchema.runId` has no `.min(1)`. The machine adapter cancels by
  `agent.machineId` but steers by `run.claimedBy`, which is the machine that
  holds the session.

## Machine steer spike

The question was whether Claude Code acts on a second user message written
to its stdin while a turn is running, in the stream-json mode the Rust client
uses (`apps/agentum/src/claude.rs`).

Claude Code version: `2.1.333 (Claude Code)`, at `/home/roboto/.local/bin/claude`.
Model `haiku` (it answered as `claude-haiku-5-5`). Each probe was one short
prompt in an empty folder, run one at a time. All four together cost under
one cent.

Flags, the same as the client's apart from `--thinking`, `--effort` and the
MCP handover, which the probes did not need:

```
claude --output-format stream-json --verbose --input-format stream-json \
  --max-turns 6 --model haiku --setting-sources=project --strict-mcp-config \
  --permission-mode bypassPermissions --allow-dangerously-skip-permissions
```

with `CLAUDE_CODE_ENTRYPOINT=sdk-ts`. Probes 3 and 4 add `--replay-user-messages`.

Frames written to stdin, one per line:

```
{"type":"control_request","request_id":"initialize","request":{"subtype":"initialize"}}
{"type":"user","message":{"role":"user","content":"Use the Bash tool to run exactly `sleep 8 && echo slept`. After it finishes, reply with exactly one word: APPLE."},"parent_tool_use_id":null}
```

and, one second after the first `assistant` frame that held a `tool_use`:

```
{"type":"user","message":{"role":"user","content":"Change of plan: when you reply, say exactly one word: BANANA, not APPLE."},"parent_tool_use_id":null}
```

Probes 3 and 4 gave the two user frames a `uuid` (`1111…` and `2222…`).

### Results

1. **Steer during a tool call.** The second message arrived while `sleep 8`
   ran. Claude finished the tool, then answered `BANANA` in the same turn. One
   `result` (`num_turns: 2`, `result: "BANANA"`). Without
   `--replay-user-messages` no frame shows that the steer was read. Run twice,
   same outcome both times.
2. **Steer while the model writes its answer, no tool call.** First prompt:
   "Without using any tools, write the numbers from 1 to 60 as words, one per
   line, then a last line with exactly one word: APPLE." The steer went one
   second after `system/init`. Claude finished the first answer (the numbers
   and `APPLE`), wrote a `result`, then started a second turn (a new
   `system/init`) and answered `BANANA` with a second `result`.
3. **Probe 1 with `--replay-user-messages`.** Claude now writes
   `{"type":"command_lifecycle","command_uuid":"<uuid>","state":"queued"|"started"|"completed"}`
   for every user frame, and replays each user frame on stdout when it reads
   it into the conversation. The steer went `queued` at once, `started` right
   after the tool result, and `completed` just before the single `result`.
4. **Probe 2 with `--replay-user-messages`, stdin closed at the first
   `result`.** Closing stdin did not drop the queued steer. The steer went
   `started` 16 ms after the first `result`, a second turn ran, and the second
   `result` (`BANANA`) came 1.5 s after the first. Then the process exited 0.

5. **`--resume` with `--replay-user-messages`.** Resuming probe 3's session
   with the flag replayed only the new message (`"Say exactly: OK"`, with its
   uuid), not the session's history. So the flag adds no duplicate
   `tool.result` events to a resumed run.

`total_cost_usd` on the second `result` is cumulative (0.00150, then
0.00189). `usage` on each `result` covers its own turn.

### Finding

Claude Code acts on a mid-turn user message. When a tool call is in flight it
folds the message into the running turn at the next tool boundary. When the
model is already writing its final answer it runs the message as one more
turn after the first `result`. With `--replay-user-messages`, Claude replays
each user frame, with the `uuid` the client gave it, at the moment it reads
the frame into the conversation. A `result` that comes before the steer's
replay is therefore not the run's end, and the client waits for the next one.
The client uses the replay and not `command_lifecycle`, because the replay is
the older and plainer signal.

## What was built

**Stop button.** When a run that replies in a Slack thread starts
(`run.started`), its agent's own Slack app posts a small message in the thread
with a Stop button (`packages/services/src/slack/run-stop.ts`). The message's
`{appId, channel, ts}` is kept in the new `runs.slack_stop_message` column
(migration `0064`). A click is routed like a memory card: `requests.interact`
checks the app, signature and team, then hands it to the run-stop handler,
which ignores a run of another workspace or agent. The clicker is resolved
through `identity_links` and the run is cancelled with `runs.cancelRun`, so
the web's checks apply: session visibility and `runs.cancel`. An unlinked user,
or one who can't see the session (another person's DM run), gets a private
"You can't stop this run." When the run ends the message is deleted, or, for
a cancelled run, replaced by "Stopped by <Slack name>." without the button. A
click on a run that already ended gets a `conflict` from `cancelRun` and only
tidies the message. The status message (`assistant.threads.setStatus`) can't
carry a button, which is why this is a separate message.

**Slack steering.** Before this task a linked member's reply in a known thread
always started a new run in the thread's session, which waited its turn. The
reply now goes through `startRun` with a new trusted option, `steer`. It uses
the same steer step as the web's `sendWhileWorking` (`steerWorking` in
`runs.ts`), and only when all of these hold:

- the session has a `running` top-level run,
- that run is for the same person as the sender,
- the run answers in the same Slack thread,
- the message has no files,
- the runtime takes the steer.

Otherwise the message queues as before. `operationId` is `slack-<event hash>`,
so a Slack retry is one steer. The dedupe row, the stored message and
`slack.received` are written after the steer, and point at the steered run.

**Who may steer.** Only the person the running run works for
(`onBehalfOfUserId`), on the web and in Slack: the check is in
`steerWorking`, which both paths call. The run may be the person's own or a
hand-off's, whose actor is the agent. Another
member's message in the same thread starts their own queued run under their
own delegation. Steering it in would run their text with the first person's
connectors and files. The web needed this too: a hand-off sub-thread of a
shared Slack channel is visible to every member, and before this task any of
them could steer a Pi run there (round 1 of the review found it).

**Machine steering.** The spike worked, so machines can now be steered. The
pieces:

- A `steer` relay frame goes only to sockets whose daemon named the new
  `steer` feature (`FEATURE_STEER`). The daemon answers with `steer_result
  {id, taken}`. The relay resolves on the first yes, on all sockets saying
  no, or after 2 s, which counts as no (`relay-core.ts`). The daemon gives up
  after 1.5 s, so it answers first. Both stay under Slack's 3 s, because a
  Slack steer runs before the events route answers.
- `createMachineRuntime` gets `steer`, sent to the machine that claimed the
  run.
- The Rust client advertises `steer` only when Claude Code is 2.1.333 or newer
  (the version the spike checked). It then starts Claude with
  `--replay-user-messages`, writes each steer as a user frame with a fresh
  uuid, and answers taken once the write succeeds. A retry with the same
  operation id is answered taken and not written again. A request whose asker
  already gave up (the server queued the message) is not written.
- A `result` that arrives while a steered message has not been replayed does
  not end the run. Claude runs that message as one more turn, and the run ends
  on that turn's `result`. If no new turn starts (no `system/init` and no
  `command_lifecycle` `started` for the steer) within 30 s, the run ends on
  the result it has.
- With several results, the run's answer is every turn's text joined by a
  blank line. The token counts are summed and the cost is the last result's,
  which is cumulative.
- An older daemon or Claude Code keeps queueing.
- The web's `sendWhileWorking` reaches machine runs through the same adapter,
  so a message sent from the web to a working machine run is now steered too
  on a client with the feature.

**Thread status.** Slack clears the thread status ("is thinking…") when the
app posts in the thread, and the Stop message is such a post. After posting
it, the run-stop code shows the run's last status label again, unless the
status has stopped.

## Tests

- `apps/web/src/server/routes/slack-run-controls.test.ts` drives the real
  routes and composed services. For Stop it covers the linked person
  stopping the run, an unlinked user refused, a member who can't see a
  private DM session refused, a click after the run finished and a second
  click after a stop both harmless, and a click through another agent's app
  ignored. For steering it covers Dom's reply steered on a runtime that
  steers, a retried event steering once, a refused steer queued, another
  member's reply queued as their own run, and a machine run queued when its
  daemon doesn't take steers.
- `relay.test.ts` covers the steer frame and its answers, and
  `machines/runtime.test.ts` covers the adapter. The protocol fixtures
  `steer.json` and `steer-result.json` round-trip in TypeScript and Rust.
- In Rust, `review_tests.rs` drives `claude::drive` with a scripted fake
  Claude: a steer folded into the turn and written once on retry, a steer run
  as a second turn with the answers joined, a steer refused without replay
  support, and a stale request not written. `tests.rs` covers
  `merge_results`, `supports_steer` and a steer for a run not working here.
- `slack-events.test.ts` had five tests that read the first
  `chat.postMessage` or counted status calls and warnings. Its fake Slack now
  answers the Stop message's calls (and the status shown again right after
  the post) without recording them, because the Stop message has its own
  tests.

## Checks

After the merge of main (HX.1 and HX.2), `bun run check` and `bun run build`
pass, `bun run build` in `apps/web` passes, and `grep -rl drizzle
apps/web/dist/client` finds nothing. `bun run test` fails one Rust test
outside this task: `desktop::apps::tests::the_session_bus_listens_where_the_environment_says`
panics with `the state directory path is too long for a D-Bus socket` under
the long `TMPDIR` that `scripts/cargo.sh` sets. It passes when run alone with
a short `TMPDIR`, and `apps/agentum/src/desktop` is untouched. The other 13
packages passed with `turbo run test --continue`, `bun test scripts` passed
(432 tests), and every other cargo test target passed with `--no-fail-fast`.
Before the merge, `cargo fmt --check` and `clippy -D warnings` passed too.

## Migration renumbering

main gained HX.2's `0063_message_search.sql`, with hand-written FTS SQL,
while this branch had its own `0063_robust_lady_bullseye.sql`. The merge
of main dropped this branch's 0063 SQL and snapshot, took main's
`_journal.json`, and ran `bun run generate` again. The column is now
`0064_glossy_sentinel.sql`, which holds only
`ALTER TABLE runs ADD slack_stop_message text`. main's 0063 SQL and snapshot
are byte for byte the same as on main. `wrangler d1 migrations apply DB
--local` on a fresh `.wrangler` applied 0000 to 0064 in order.

## Steps for Dom

1. Apply migration `0064_glossy_sentinel.sql` (`runs.slack_stop_message`)
   with `wrangler d1 migrations apply DB --remote` (and `--env staging`)
   before deploying.
2. The Stop button needs nothing new in the Slack apps: it uses
   `chat:write`, which posts, updates and deletes the app's own messages, and
   interactivity is already on for the request cards.
3. Machine steering needs a client release with this change. Until a machine
   runs it with Claude Code 2.1.333 or newer, its runs keep queueing.
4. After the release, steer one machine run end to end on staging: from Slack
   and from the web, once during a tool call and once while the model is
   answering.

## Follow-up ideas

- The Stop message is posted for every Slack run, including short ones, where
  it appears and goes again within seconds. If that is noisy in practice, post
  it only after the run has worked for a while (the minute tick could do it).
- Steering doesn't reach a run that is `waiting` on a question or approval.
  Neither does the web's steer. The message queues behind it.
- The machine steer path is covered by tests with a scripted fake Claude, and
  the spike used the real binary, but no end-to-end run went through a real
  daemon, the relay and Claude together. Do one on staging after the client
  release.
