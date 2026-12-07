# HX.3 review: stop and steer a live run from Slack, machine steer spike

Branch `task/HX.3-slack-stop-steer`. Review rounds, nits and Dom's steps are
filled in at the end of the task.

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
(migration `0063`). A click is routed like a memory card: `requests.interact`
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

**Who may steer.** Only the person the running run is for. Another member's
reply in the same thread still starts their own queued run under their own
delegation. Steering it in would run their text with the first person's
connectors and files. The web had no such case, because a `ui` session
belongs to one person.

**Machine steering.** The spike worked, so machines can now be steered. The
pieces:

- A `steer` relay frame goes only to sockets whose daemon named the new
  `steer` feature (`FEATURE_STEER`). The daemon answers with `steer_result
  {id, taken}`. The relay resolves on the first yes, on all sockets saying
  no, or after 5 s, which counts as no (`relay-core.ts`).
- `createMachineRuntime` gets `steer`, sent to the machine that claimed the
  run.
- The Rust client advertises `steer` only when Claude Code is 2.1.333 or newer
  (the version the spike checked). It then starts Claude with
  `--replay-user-messages`, writes each steer as a user frame with a fresh
  uuid, and answers taken once the write succeeds. A retry with the same
  operation id is answered taken and not written again.
- A `result` that arrives while a steered message has not been replayed does
  not end the run. Claude runs that message as one more turn, and the run ends
  on that turn's `result`. If Claude never reads it within 30 s, the run ends
  on the result it has.
- With several results, the run's answer is every turn's text joined by a
  blank line. The token counts are summed and the cost is the last result's,
  which is cumulative.
- An older daemon or Claude Code keeps queueing.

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
