---
type: "analysis"
title: "Analysis: Hermes Agent v0.23.6 vs Agentum"
tags: ["agentum","hermes","analysis","subagents","memory","sessions","skills","channels"]
visibility: "private"
---

# Hermes Agent v0.23.6 vs Agentum

Compiled 7 Dec 2026 from three independent reports, each written by a different model reading both checkouts:

- [opus.md](opus.md) by Claude Opus 5.5
- [gemini-neon.md](gemini-neon.md) by Gemini 4 Neon
- [gpt-sol.md](gpt-sol.md) by GPT 6.2 Sol

Hermes was read at tag `v0.23.6` (`a6d60eda`, 1 Dec 2026), cloned to `~/devel/third-party/hermes-agent`. Agentum was read at `29be9ede`. Nobody ran Hermes. The brief is in [BRIEF.md](BRIEF.md). Citations below are short. The model reports carry the full `path:line` evidence.

The "Found by" column uses O for Opus, G for Gemini and S for GPT Sol. I checked against the code every claim that decides a recommendation, where only one model made it or the models disagreed. Those checks are listed at the end. Rows 20 to 22 rest on one model's citations and I did not check them.

## The short version

Hermes is a single-operator Python daemon with a lot of reach. It has 21 chat platform adapters, FTS5 search over every past session, branching and rewind, subagents you can steer mid-turn and continue after they finish, a skills hub with a security scanner, and a cron system with per-job state. Almost all of it assumes one trusted owner on one machine.

Agentum wins wherever more than one person shares an agent. Memory has per-person private files, team memory, learn levels, held notes after outside text, a version per write and a nightly dream with undo. Skills are versioned trees, and an agent's change needs a person's approval before other runs use it. Subagents have hard caps checked inside the write, and their connector and secret access can only narrow. Slack users map to Clerk users. All three models agree that Hermes's defaults would break Agentum's tenancy and must not be copied.

So the job is to take Hermes's loop mechanics and recall tools and fit them inside Agentum's governance. It is not to take Hermes's trust model.

## Where each side stands

### 1. Subagents

Hermes has one `delegate_task` tool that takes a batch of goals. Children run on a thread pool that defaults to 10 and has no ceiling. They can be grouped so a related set wakes the parent once. Results carry status, a summary, token counts and cost. Summaries share a budget of half the parent's remaining context, and overflow spills to a file. An optional `output_schema` gets one correction retry. A running child can be steered with queued text, stopped with partial output, or continued later on its own transcript and worktree. Git worktree isolation per child is opt-in. Children lose `memory`, `clarify`, `send_message` and cron tools.

Agentum ships `start_subagent`, `subagent_status`, `message_subagent`, `stop_subagent` and `list_subagents`. The feature is off unless the owner turns it on. It allows 5 live children per parent and 2 levels of nesting, with run-tree depth capped at 3, and the check runs inside the same atomic write as the child. Connectors and secrets can only narrow. Machines give each child a queue slot and its own `subagents/<session>/work` folder.

The lifecycle has a catch that the round 1 debate surfaced. When a parent run finishes, fails or is interrupted, it cancels its whole subagent tree (`packages/services/src/runs.ts:664-666`). So a parent cannot start children, end its turn and wait to be woken. It has to stay running and poll `subagent_status`. Every child that ends, however it ends, still starts its own wake run in the parent's session (`packages/services/src/runs.ts:2463-2491`). Wakes are skipped only when the parent is itself a subagent, or when the parent was cancelled. Following the code, a parent that finished normally seems to be woken once for each child its own ending cancelled. The path runs from `completeRun` to `cancelSubagentTree` (`runs.ts:3601-3629`), then `cancelRun` and `wakeEnded` on the child (`runs.ts:2794`), and the guard skips only cancelled parents (`runs.ts:2488-2490`). The test `parent %s ends its live subtree` (`runs.test.ts:4333`) checks that the children end, but nothing checks for wake runs. This is a suspected leak that needs a failing test before anyone fixes it. Each wake message caps the child's result at 8,000 characters, and anything longer is cut off with no marker (`packages/services/src/runs/handoff-wake.ts:5`).

Agentum lacks:

- batch fan-out with one grouped wake, and a lifecycle that lets a parent end its turn while children work
- result schemas, and any marker or link when a long result is cut off
- mid-turn steering (`message_subagent` starts a new run)
- a live progress tree
- worktrees
- any limit on Agentum's own tools for children. The MCP route hands subagent runs every tool group with no subagent filter (`apps/web/src/server/routes/mcp.ts:508-526`), and the memory, routine, skill and trigger services never check `subagent`. A child can still call `remember`, propose skills and propose routines.

### 2. Memory

Hermes's built-in memory is two files per profile, `MEMORY.md` and `USER.md`, frozen into the prompt at session start. A background fork reviews every 10 turns and may only add. Its patches and removals are staged for approval. Every write is scanned against threat patterns covering injection, exfiltration and edits to agent config files. One external provider (Mem0, Honcho, Qdrant and others) can add prefetch, per-turn sync and a pre-compaction hook. Memory has no per-user key, and the Hermes docs say so.

Agentum is ahead here. It ships typed note files per agent, a private file per person, team memory, learn levels, held notes when outside text was a source, secret and card refusal, a nightly or weekly dream that merges and prunes and can propose skills, and undo for every change.

Agentum lacks:

- query-time recall beyond the 6,000-character prompt block (`search_history` is a substring scan)
- pattern scanning of note content for injection
- an in-session review that catches facts before the next dream
- an agent `edit_note` tool. Agents can only remember or forget.

### 3. Sessions and context

Hermes keeps every session in SQLite with FTS5 and trigram indexes. `session_search` has discovery, scroll-around-a-message, search-in-session, read and browse modes. None of them call a model. Subagent and kanban sessions are hidden and cron sessions rank lower. Hermes does its own compaction, a subsystem of about 13,000 lines with a manual `/compress [focus]`. Config sets the threshold at 0.50 of the window, and the compressor raises it to 0.75 for windows under 512K, so most models compact at 0.75. It has `/branch`, which opens a new thread on Discord, Telegram, Slack and Matrix and branches in place elsewhere, plus `/undo`, `/rewind`, Markdown and HTML export, and an opt-in shadow git store that rolls back file edits.

Agentum stores sessions in D1 with transcripts in the append-only `events` table and payloads over 64 KB in R2. Resume works per runtime. Compaction is left to Claude Code and Pi, with Agentum setting only the budget. All three models agree that is right. Search is a `LIKE` over JSON payloads, newest first, that stops at 200 matching events and skips R2 payloads (`packages/services/src/sessions.ts:70-71`, `:840-856`). A rare word scans the agent's whole history. A common one hides everything older than its 200 newest hits. The migrations hold no FTS table. Branching, rewind, export and file checkpoints are absent.

### 4. Skills

A Hermes skill is a `SKILL.md` folder. The agent creates and patches skills freely, and write approval is off by default. The hub searches the official catalog, skills.sh, ClawHub, LobeHub, GitHub taps and plain URLs. Every install is quarantined and scanned by `skills-guard-v16` against a trust matrix: builtin, trusted repos, community, agent-created. A curator counts uses and archives idle agent-made skills after 30 days. It never deletes them. Hermes has no version history or pinning.

Agentum's lifecycle is stronger. It has content-addressed versions in D1 and R2, diff, revert and pin, agent versions that start as `proposed`, approval in Needs you, GitHub import with upstream updates arriving as proposals, `.skill` archives, and dream-proposed skills. An agent's proposals to a skill it doesn't own lapse after 3 days.

Agentum lacks:

- content scanning of imported or proposed skills
- a catalog beyond GitHub
- usage counts and stale archiving
- patch-style edits (`commit_skill` takes whole files)

### 5. Channels and interactivity

Hermes has 21 platforms: Telegram, Slack, Discord, WhatsApp through a Baileys bridge or the Cloud API, Signal, Teams, Matrix, SMS, email, iMessage through BlueBubbles, and more. It also has a TUI, a web dashboard, voice notes in and out, and an ACP server for editors. Streaming edits one message in place, or uses Slack's native `chat.startStream`. A message sent during a run can interrupt, steer or queue, and `/stop` and `/steer` exist. Approvals show as native buttons. Identity is single-owner. Strangers get in through DM pairing codes, and by default any admitted chat member can approve.

Agentum ships the web app (SSE replay, Pi delta streaming, dictation), Slack (DMs, mentions, batched channel mode, team-room mirrors, approval and question cards, a thread status line, files, email-matched identity), email in and out with approvals, A2A, MCP and webhooks.

Agentum lacks:

- WhatsApp, Telegram, Teams and Discord as native channels. WhatsApp exists only as a "WhatsApp (later)" label.
- streaming text in Slack. It shows a status line, then posts once.
- steering on machine runs. Only Pi has a steer path, and `apps/agentum/src` has none.
- voice notes on channels
- a way to link a member to a channel that gives no email

## Candidate list

The merged list is ordered roughly by how strongly the reports support each item.

| # | Candidate | Found by | Value | Fit | Effort | Note |
|---|---|---|---|---|---|---|
| 1 | FTS5 search over session messages, with message anchors, automation demotion and a visibility filter in the query | O G S | H | H | M | D1 supports FTS5. Watch the `events` triggers in migrations and D1 export, which fails on virtual tables. R2 payloads need a text projection. |
| 2 | Subagent result contract: `outputSchema` with one retry, a truncation marker and spill to file in place of the silent 8,000-character cut | O G S | M-H | H | S-M | Small and contained. |
| 3 | Grouped fan-out: start N children, wake the parent once | G S | H | H | M | Opus did not list it. The debate found it can't save parent turns while a parent's end cancels its children. See the debate section. |
| 4 | Streaming replies in Slack (and token streaming for machine runs) | O G S | M-H | M-H | M | Slack has `chat.startStream`. Rate limits apply. Reuse the `delta` frame. |
| 5 | Steer and stop a live run on machines and in Slack, and steer subagents | O G S | H | M | M-L | The Rust client already speaks stream-json over stdin. Managed runtime is harder. |
| 6 | Security scan of skills (import, GitHub update, agent proposal), with findings shown at approval | O G | H | H | M | Pure TypeScript rules in the Worker. |
| 7 | Webhook channels: WhatsApp Cloud and Telegram (Opus), Teams (Gemini), behind a shared channel contract (Sol) | O G S | H | M | L | These channels give no email, so members must link a phone number or handle first. Pairing must never grant standalone access. |
| 8 | Tool rule `deny` mode, a dangerous-shell classifier and a denial circuit breaker | G (O as "smart approval, deny or escalate only") | M | M | M | Checked: `TOOL_RULE_MODES = ["ask", "allow"]`. Connector tools can already be limited per agent through `allowed_tools` (`packages/db/src/schema/connectors.ts:100-110`), so the gap is built-in tools on machines. |
| 9 | Default denylist of side-effect tools for subagents (`remember`, `forget_note`, skill and routine creation) | G | M | H | S | Checked: the MCP route gives subagents every tool group (`apps/web/src/server/routes/mcp.ts:508-526`). |
| 10 | Threat-pattern scan of memory notes, plus an agent `edit_note` | O G | M | H | S | Defence in depth next to the outside-text hold. |
| 11 | Per-routine notepad for cursors and watermarks | G | M | H | S | Hermes `cron/notepad.py`, 16 KB per value and 64 KB per job. Each Agentum routine gets a fresh session, but a run can keep state in the agent's library home (`packages/services/src/library.ts:155-161`). |
| 12 | Query-time memory recall (FTS or Vectorize, scoped per person, agent and team) | G S | H | M | L | Opus noted it missing but did not rank it. |
| 13 | Skill catalog and source discovery, upstream update diffs | O G S | M | H | M | Every install already lands behind approval. |
| 14 | Skill usage counts and stale archiving, patch edits | O G | M | H | S | Archive only agent-owned skills. Never delete. |
| 15 | Voice-note transcription on Slack and future channels | O | M | H | S | Checked: no `transcri` in the Slack services. Reuse the dictation model. |
| 16 | Session branching, rewind and export | O G S | M | M | M | Export is S. A fork must keep the source's visibility and keep both conversations usable. Machine forks need runtime support. |
| 17 | Git worktree per machine subagent, and file checkpoints with rollback | O G S | M | M | M | For coding agents on machines. |
| 18 | Routine delivery status kept apart from run status, plus delivery back to the origin thread | G S | M | H | S | |
| 19 | In-session learning nudge, or a faster dream trigger after long sessions | O (G prefers a faster dream) | M | M | M | It must go through `remember` so learn levels apply. |
| 20 | Manual focus compaction and a pre-compaction memory checkpoint | G | M | M | M | Pi only. Other runtimes own their compaction. |
| 21 | One-shot and natural-language schedules ("in 30m") | O | L | H | S | |
| 22 | Channel approval cards that check the action fits, with a details link | S | M | H | S | |

## Do not copy (all three agree)

- **Memory shared by every chat user.** Hermes keeps one `MEMORY.md` and one `USER.md` per profile.
- **Single-owner identity and pairing codes as admission.** Pairing may only bind an external account to an existing Clerk member.
- **Any member may approve, `/yolo`, auto-approving smart mode, and write approval off by default.** Agentum keeps owner-or-admin Always allow and proposed-then-approved skills.
- **Agent-made cron jobs that go live at once.** Agentum's agent-made routines stay paused until a person approves.
- **Uncapped subagent depth and concurrency.**
- **Hermes's own compaction engine.** Claude Code and Pi compact on their own.
- **Bridge-process channels in the Worker** (Baileys, signal-cli, BlueBubbles, Discord gateway socket). Use official webhook APIs. Anything that truly needs a socket belongs in the Rust client or a Durable Object.
- **In-process Python plugins and file-backed state.**
- **Inline shell in skill bodies.**
- **Worktrees treated as a security boundary.** They separate checkouts. The access scope stays the control.

## Spot checks

I checked these claims myself against the two checkouts.

- `TOOL_RULE_MODES` is `["ask", "allow"]` (`packages/db/src/shared.ts:683`). Gemini was right.
- Subagents keep Agentum's memory, skill and routine tools. Gemini was right about that, but it cited `agents.ts:193`, which is about Claude Code's shell and file tools. The real evidence is the MCP route (`apps/web/src/server/routes/mcp.ts:508-526`). Opus caught this in round 1.
- Hermes `cron/notepad.py` exists with the 16 KB and 64 KB caps. Its write path is the CLI, not a model tool. Gemini's suggested MCP tool would be new design.
- Round 1 found several errors in this report, and I fixed them:
  - The 200-event search cap counts matches, not events read.
  - The subagent wake rules, and the parent-cancels-children lifecycle.
  - The existing 8,000-character result cap.
  - The skill lapse scope, and the fact that person publications and the script test tool bypass approval.
  - Where Hermes `/branch` opens a new thread.
  - The Hermes compaction threshold and size.
  - The routine notepad's value, because a run can keep state in the library.
- Round 2 claims that decided a verdict, checked:
  - Hermes ships streaming off (`gateway/config.py:598`, `enabled: bool = False`).
  - Slack has no Stop action today. The parts a Stop button needs exist: Slack actions resolve to a Clerk user principal (`packages/services/src/slack/requests.ts:585-609`), and `cancelRun` accepts one (`packages/services/src/runs.ts:2753`).
  - On machines, once `bash` is allowed the gate returns `{}` without reading the command (`apps/agentum/src/approvals.rs:193-195`), and Always allow removes the tool from the ask set (`:274-276`).
- Hermes Slack uses `chat.startStream` (`plugins/platforms/slack/adapter.py:2521`). Agentum Slack calls `assistant.threads.setStatus` and has no stream call (`packages/services/src/slack/client.ts:628`).
- `apps/agentum/src` contains no steer path, and `packages/db/migrations` contains no FTS table.
- `skills-guard-v16` and its `INSTALL_POLICY` trust matrix are at `tools/skills_guard.py:26-44`.

## The debate

Each model then argued over the merged list in two rounds. In round 1 each wrote a ranked must-add list of at most five items. In round 2 each read the other two lists and conceded or rebutted. The files are [round1-opus.md](round1-opus.md), [round1-gemini-neon.md](round1-gemini-neon.md), [round1-gpt-sol.md](round1-gpt-sol.md) and the matching `round2-*.md` files.

Round 1 ended with three different orders. By the end of round 2, Opus and GPT Sol had the same four items in the same order. Gemini Neon had those four plus one more.

### Consensus: all three must-add, in this order

1. **Full-text search over session messages (#1).** It ranks first on all three final lists. Index the message text from both inline payloads and R2. Apply `visibleTo(reader)` in the same query as `MATCH`, not after ranking. Return anchors to the session and event. It fixes a defect every workspace hits, and it carries no runtime risk.
2. **Live run control (#5), in a fixed order.** First a Stop button in Slack threads. It needs nothing new: Slack button handling (`packages/services/src/slack/requests.ts:585-609`) and `cancelRun` (`packages/services/src/runs.ts:2753`) already exist. Next comes steering from Slack for linked members. Machine steering comes last, behind a spike that proves Claude Code acts on a second stream-json message sent mid-turn. If the spike fails, the fallback is interrupt-then-resume.
3. **Skill content scan (#6).** Scan every new skill version: agent proposals, GitHub updates, `.skill` imports and person publications. Person publications matter because they skip approval (`packages/services/src/skills-store.ts:699-701`). Show the findings on the approval card and in the test tool. All three agreed on one hard stop. Testing a version with critical findings gets no secrets. `run_skill_script` can run an unapproved version with the run's secrets (`apps/web/src/server/skill-scripts/run-skill-script.ts:249`, `:314-331`), and no person reviews that path.
4. **Subagent lifecycle fix (#3 reframed, with the overflow part of #2).** All three dropped Hermes-style grouped fan-out. A parent's end cancels its children, so a group wake can't produce one combined turn without redesigning run states. The agreed fix covers four things. Stop the suspected wake leak, where a parent that finished normally is woken once per child its own end cancelled. Skip wakes for answers the parent already read. Add a blocking `wait_subagents` call. Mark cut-off results, cap `subagent_status`, and link to the child's transcript for the full text.

### Contested

- **Tool rule `deny`, a dangerous-shell classifier and a denial circuit breaker (#8).** Only Gemini Neon kept this, as its fourth item. Its strongest evidence is that once `bash` is allowed or someone clicks Always allow, the machine gate returns `{}` without reading the command (`apps/agentum/src/approvals.rs:193-195`, `:274-276`).
  - Opus showed that half of Gemini's premise was wrong. Connector tools can already be blocked per agent through `agent_connectors.allowed_tools` (`packages/db/src/schema/connectors.ts:100-110`), so the gap is only built-in tools on machines. Opus called the regex classifier "false comfort", because base64 or variable indirection gets past it and teams would grant `allow bash` more readily. It said a denial loop costs attention, not safety, because every retry still fails closed.
  - GPT Sol accepts `deny` as a separate change with defined precedence. It rejects bundling the three pieces.
- **Whether critical scan findings block approval (#6).** Gemini wants an explicit override before a person can approve or import a version with critical findings. Opus and Sol want findings to be advisory, apart from the secret stop above. Opus argued that scanners flag security docs and test fixtures, and an override click teaches reviewers to click through.
- **`outputSchema` with a retry (half of #2).** Sol had it in round 1 and dropped it. Opus said "Claude follows a schema in the prompt well." Gemini said it serves only the few agents with subagents turned on.

### On no final list

- **Slack streaming (#4).** Hermes itself ships it off (`gateway/config.py:596-598`). A person waiting on a run needs Stop more than tokens.
- **WhatsApp, Telegram and Teams (#7).** Every model called them high value with medium fit, and none put them on its must list. The blocker is identity. These channels give no email, so Agentum first needs a way for a member to link a phone number or handle to their Clerk account, plus a shared channel contract.
- **Not chosen:** query-time memory recall (#12), the routine notepad (#11), branching and export (#16), worktrees and checkpoints (#17), and the in-session learning nudge (#19). They are useful but no model would defend them as a must.

## My call

I agree with the four consensus items. I would change the order, because two of them aren't really features:

1. **Test the suspected subagent wake leak now, and fix it if the test fails.** It is small, it would spend runs today, and nothing tests for it. If the test passes, the leak isn't real and this item shrinks to `wait_subagents` and the truncation marker.
2. **Full-text session search.** This is the largest real gap and the safest build. The one trap is migrations. An FTS5 virtual table must sit next to the hand-written `events` triggers, and D1's standard export fails on databases with virtual tables. Plan the backup path before the migration.
3. **Slack Stop button, and start the machine steer spike in parallel.** The button is small. The spike decides whether machine steering is an M or needs the interrupt-then-resume fallback.
4. **Advisory skill scan, plus the hard stop on secrets in tests.** I side with Opus and Sol against blocking approval. A person already reviews every agent proposal, and an override click adds friction without adding judgement.

From the contested #8, I would take one piece as a small task. Add a `deny` mode for built-in tools on machines, passed to Claude Code as `--disallowedTools`. The Rust client passes none today. I would skip the regex classifier, for Opus's reason.

You asked about WhatsApp in particular, and the debate didn't support it as a must. If WhatsApp matters for customers, it is your call, not a technical one. In that case, build identity linking and a channel contract first, then WhatsApp Cloud over webhooks. That makes it an L, not an M.
