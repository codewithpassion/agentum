# Round 2: opus

All three of us put FTS search (#1), skill scanning (#6) and some form of live run control (#5) on the list. The disagreements are about grouped fan-out (#3), the approval package (#8) and Slack streaming (#4). I checked the code behind each one before writing this.

## Concessions

**FTS moves to first, and steering moves to second.** Gemini and Sol both rank search first. I ranked steer and stop first because Slack users have no brake. But the biggest half of my item rests on a spike I have not run: whether Claude Code acts on a second `user` frame written to stdin in the middle of a turn. The value of search is certain today. Sol's point decides it for me. A search that silently drops older or R2-backed matches tells an agent "this never happened", so the agent states something false with confidence (`packages/services/src/sessions.ts:70-71`, `:851`).

**Slack Stop ships before machine steering.** Sol's ordering is right. A Stop button needs no spike. Slack already parses `block_actions` for request cards (`packages/services/src/slack/request-cards.ts:377-381`, `:585`). `cancelRun` already takes a user principal and checks visibility and `runs.cancel` (`packages/services/src/runs.ts:2753-2768`). The request-card handler already turns the Slack user who clicked into a `user` principal through the identity link (`principalOf`, `packages/services/src/slack/requests.ts:585-609`), which is exactly what `cancelRun` needs. Stop is S effort. Slack steering on Pi comes next, and machine steering comes last, behind the spike. If the spike fails, the fallback is interrupt-then-resume: cancel the turn and start a new run on the same `--resume` session with the new message. That costs one turn but always works.

**A wake cap already exists, so my "result budget" was overstated.** Sol and Gemini are right. `handoffWakeText` already clips task and result at 8,000 characters (`packages/services/src/runs/handoff-wake.ts:5`, `:35-41`). The real gaps are smaller than I wrote. The clip is silent, with no marker saying text was cut. `subagent_status` returns the full answer with no cap at all (`packages/mcp/src/tools/agents.ts:33-36`). So the fix is a truncation marker plus a cap on `subagent_status`, not a new budget. I also take Sol's suggestion to point at the child's transcript, which is already authorized, instead of spilling to a library file. It needs no new storage.

**Skill findings must also reach the version-test path.** Sol found something I missed. `run_skill_script` takes a `version` argument and runs an unapproved version, with the run's granted secrets if it has any (`apps/web/src/server/skill-scripts/run-skill-script.ts:249-252`, `:261-269`, `:309-318`). So the approval card is not the only gate. The scan still runs when a version is created, as I proposed. Its findings must also come back in the test tool's result, and a critical finding should refuse the secret grant for a test run.

**Gemini's correction on lapsing proposals is right.** Only a run's proposals to a skill its agent does not own lapse. A run's proposals to its own skill never lapse (`packages/services/src/skills-store.ts:244-266`).

## Rebuttals

**Grouped fan-out (#3) as Sol designs it can't deliver one synthesis turn.** Sol keeps "the parent cancellation policy". That policy cancels every live child when the parent run finishes, fails or is interrupted (`packages/services/src/runs.ts:663-666`). So the parent must stay live while its children work, and it reads their answers through `subagent_status`. A group wake that fires after every child ends would then queue behind a parent that has already read every answer. That is the duplicate turn we want to remove, now in batch form. Gemini reached the same conclusion on its own. The bug worth fixing first is the per-child wake. `wakeHandoffParent` skips a cancelled child's wake only when the parent was cancelled too (`packages/services/src/runs.ts:2488-2490`). A parent that finished normally gets one wake per child its own end cancelled. Two of us found that leak independently. A true grouped wake needs a parent that can end its turn and wait, and that is a redesign of run states, not a feature.

**The approval package (#8) rests on one wrong claim.** Gemini says an owner "cannot permanently forbid a risky tool without detaching its connector". For connector tools that is false. `agent_connectors.allowed_tools` is a per-agent allowlist of tool names (`packages/db/src/schema/connectors.ts:100-110`). The gap is real only for built-in tools on machines, such as `bash`. Removing a built-in there is a small task, because the Rust client passes no `--disallowedTools` today. The circuit breaker solves noise, not safety. After a person denies a call, the next attempt raises another card, and it fails closed (`apps/agentum/src/approvals.rs:1`, `:85`). A stubborn run costs a person's attention, never an unapproved action. A regex classifier under `allow bash` is the part I reject most. Any base64 or variable indirection gets past it, and a team that sees "dangerous commands are caught" will grant `allow bash` more readily than it should. All three halves are fair ordinary work. None is a must.

**Slack streaming (#4) is polish.** Hermes, the project we are learning from, ships streaming off (`gateway/config.py:596-598`, `enabled: bool = False`). Agentum already shows a live status line in the thread. Machine runs emit no partial text, so streaming covers Pi only until the Rust client changes. A person waiting 60 seconds needs a Stop button more than they need to watch tokens arrive.

**Blocking approval on critical scan findings (Gemini's #6 variant).** I keep findings advisory on the approval card. Pattern scanners flag security docs and test fixtures, and an "override" click teaches reviewers to click through. The one hard stop I accept is the secret grant on the test path above, because there no person reviews the version at all.

**`outputSchema` with a retry (#2, Sol's #4).** Claude follows a schema in the prompt well. A retry loop adds a validation status, a second model call and a new failure mode, all for parents that can already check a JSON answer themselves. It is useful later. It is not a must.

## Final must list (at most 5, ranked)

1. #1. FTS5 search over message text, including R2 payload text, with `visibleTo(reader)` in the same query as `MATCH`, plus message anchors.
2. #5. Live run control, in this order: Slack Stop button, then Slack steering for linked members, then machine steering behind the stdin spike (fallback is interrupt-then-resume).
3. #6. Advisory content scan of every new skill version, with findings on the approval card and in the version-test result, and no secret grant for a test of a version with critical findings.
4. #3, reframed, with the truncation part of #2. Fix the wake leak (test first), suppress wakes for answers already read, add `wait_subagents`, mark truncation and cap `subagent_status`.

I leave the fifth slot empty again. The best candidate, `deny` for built-in machine tools, is a small task, not a must.
