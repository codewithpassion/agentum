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
turn after the first `result`. With `--replay-user-messages`, the
`command_lifecycle` frames tell the client which of the two happened, so the
client can wait for the steered message to complete before it treats a
`result` as the run's end.
