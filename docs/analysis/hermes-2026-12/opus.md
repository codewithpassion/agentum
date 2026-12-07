# Hermes vs Agentum: opus

Hermes: v0.23.6 (a6d60eda). Agentum: 29be9ede.

## Summary

Hermes is a single-operator Python daemon that does a lot. It ships 21 chat platform adapters, a learning loop that reviews every few turns, FTS5 search over every past session, and session branching. Its subagents take steering text mid-turn and can be continued after they finish, and an opt-in shadow git store can roll back file changes. Agentum is ahead wherever more than one person is involved. Its memory is governed: learn levels, held notes for outside text, per-person private files, a nightly dream, and a version per write. Its skills are versioned trees with a proposed, approved and pinned lifecycle. Subagents have hard caps enforced inside one atomic write, every agent-made trigger or routine waits for a person, and Slack users map to Clerk users. Hermes defaults that would break multi-tenancy are memory shared by every chat user, `approvers: ["*"]`, `/yolo`, and agent skills that go live with no approval. Agentum should not copy those. The best things to copy are FTS5 session search, steering a running machine run, a cheaper in-session learning nudge, budgeted subagent results, and webhook-based Telegram and WhatsApp Cloud channels with voice note transcription.

## 1. Subagents

### Hermes

- **Spawning.** The model calls one tool, `delegate_task`, with `tasks: [{goal, context, output_schema, ...}]` (`tools/delegate_task_tool.py:122-160`). Each child is a fresh `AIAgent` with its own conversation and iteration budget. It also runs with `skip_context_files=True` and no clarify callback (`agent/subagents/spawn.py:316-334`). The parent sees only the delegation call and the result, never the child's intermediate turns (`agent/subagents/spawn.py:5-11`).
- **Parallelism and limits.**
  - Children run on a thread pool sized `max_children` (`agent/subagents/batch.py:177`).
  - `max_concurrent_children` defaults to 10. Its floor is 1 and it has no ceiling (`agent/subagents/config.py:19`, `:92-107`; `hermes_cli/config_defaults.py:1321`).
  - Depth is flat by default, `MAX_DEPTH = 1` (`agent/subagents/config.py:23`). `max_spawn_depth` raises it, again with no ceiling (`agent/subagents/config.py:191-203`), and deeper spawns are refused (`agent/subagents/spawn.py:648-655`).
  - Each child has `max_iterations` 250 (`hermes_cli/config_defaults.py:1308`). There is no wall-clock cap by default, only an opt-in inactivity timeout (`agent/subagents/config.py:26-29`, `:179-189`).
- **Isolation.**
  - Children lose `delegate_task`, `clarify`, `memory`, `send_message`, `cronjob_manage` and `desktop_project` (`agent/subagents/toolsets.py:14-23`).
  - A child gets its own cwd record but shares the parent's container (`agent/subagents/child_run.py:884-900`).
  - Git worktree isolation per child is opt-in. The branch is `hermes-subagent/<id>`, and dirty work is archived to a ref (`agent/subagents/worktree.py:1-9`; `agent/subagents/config.py:156-160`).
  - Dangerous commands in a child are auto-denied unless `subagent_auto_approve` is set (`agent/subagents/config.py:38-55`).
- **Result handoff.**
  - Each child returns a structured entry: status, summary, exit reason, a `truncated` flag, token counts, a tool trace and `cost_usd` (`agent/subagents/child_run.py:686-720`).
  - The summaries together may use half of the parent's remaining context, each capped at 24,000 chars. Overflow spills to a file (`agent/subagents/results.py:164-172`).
  - `output_schema` is validated with one correction retry (`tools/delegate_task_tool.py:154-160`).
  - In sessions that can take a later result, top-level delegations run in the background, and results come back as a new message between turns (`tools/delegate_task_tool.py:53-60`, `:254-260`). One-shot CLI and cron runs wait for the children instead.
- **Control.**
  - An interrupt of the parent fans out to its active children (`agent/interrupt_control.py:257-265`).
  - A single child can be stopped or steered with queued text while it runs (`agent/subagents/registry.py:133-147`, `:166-170`).
  - `action=continue` runs a finished child again on its own conversation, cwd and worktree (`agent/subagents/continuation.py:1-11`).
  - `/stop` stops the session's background subagents (`hermes_cli/commands.py:127-129`).
- **Visibility.**
  - The CLI prints a tree, and the gateway relays batched progress with `subagent_id` and depth so the TUI can rebuild the tree (`agent/subagents/progress.py:321-327`).
  - Each child also writes a `tail -f` log, kept 7 days (`agent/subagents/live_log.py:1-25`).
- **Kanban.** Kanban is a heavier variant: a SQLite board whose workers run as separate OS processes under an assignee profile (`hermes_cli/kanban_db_dispatch.py:2515-2523`; `tools/kanban_tools.py:1-6`).

### Agentum (shipped / planned / absent)

- **Shipped: two delegation paths.**
  - `send_message` hands work to another agent as a child run (`packages/mcp/src/tools/agents.ts:134`). Depth goes up by one, capped by `MAX_RUN_DEPTH = 3` (`packages/services/src/runs/subject.ts:10`, `:100-106`).
  - `start_subagent`, `subagent_status`, `message_subagent`, `stop_subagent` and `list_subagents` run a child of the same agent (`packages/mcp/src/tools/agents.ts:175-273`). The child has a narrowed `accessScope` and a `subagentLevel` (`packages/db/src/schema/runs.ts:25-26`, `:83`).
- **Shipped: limits.**
  - The feature is off per agent unless the owner turns it on (`packages/db/src/schema/agents.ts:67`). The prompt mentions it only when it is on (`packages/services/src/agent-prompt.ts:13-15`).
  - At most five live subagents per parent. The check runs inside the same atomic write as the child (`packages/services/src/runs.ts:1123-1149`).
  - Nesting stops at two levels (`packages/services/src/runs.ts:3485-3490`).
  - Agents with a computer cannot use subagents, and machine agents need a client that advertises the feature (`packages/services/src/runs.ts:3349-3386`).
  - Connector and secret lists can only narrow the parent's (`packages/mcp/src/tools/agents.ts:193`).
- **Shipped: isolation on the machine.**
  - Each subagent gets its own queue slot (`apps/agentum/src/runs.rs:88-91`) and its own `subagents/<session>/work` folder (`apps/agentum/src/runs/executor.rs:117-126`).
  - The folder's disk uses the same host user as the parent's (`apps/agentum/src/runs/executor.rs:126`), so this is a separate folder, not a sandbox or a git worktree.
- **Shipped: result handoff.**
  - The parent can poll `subagent_status` for up to 25 s (`packages/mcp/src/tools/agents.ts:210-220`).
  - A child that ends wakes its parent with a new run in the parent's session. A parent that is itself a subagent is not woken (`packages/services/src/runs.ts:2463-2491`).
- **Shipped: cancellation.**
  - A parent that finishes, fails or is interrupted cancels its subagent tree (`packages/services/src/runs.ts:663-666`).
  - `cancel_run` is for people only (`packages/services/src/runs.ts:2757-2759`).
- **Shipped: visibility.** The task page lists subagents (`apps/web/src/components/task/task-page.tsx:608-610`). The agent room's Now panel shows them as pills with a Stop button (`apps/web/src/components/agent/room/now/helpers-card.tsx:6`).
- **Shipped: Claude Code's own subagent tool stays available on machines.** The client restricts tools only for team-room runs (`apps/agentum/src/claude.rs:327-329`). Agentum does not track those helpers (`docs/v3/subagents.md:57-62`).
- **Absent.**
  - Steering a live subagent mid-turn: `message_subagent` starts a new child run in the subagent's session (`packages/mcp/src/tools/agents.ts:225-233`).
  - A result budget or output schema for subagent answers.
  - A live progress tree of a child's tool calls.
  - Per-child git worktrees.
- **Planned:** nothing open. The subagent spec describes the tools that exist (`docs/v3/subagents.md:23`).

### Gap

Agentum's design is safer than Hermes's. It has hard caps, an atomic guard, access narrowing and person-only cancel. Hermes is ahead in four details of the loop:

- Mid-turn steering of a running child.
- Structured results with a context budget and a JSON-schema check.
- A live progress tree.
- Optional worktree isolation for parallel coding children.

The steer gap is the same as the machine-runtime steer gap in section 5.

## 2. Memory

### Hermes

- **Stores.**
  - The built-in store is two files per profile, `MEMORY.md` (agent notes) and `USER.md` (user profile), in `<HERMES_HOME>/memories/` (`tools/memory_tool.py:1-5`, `:38-40`).
  - The default limits are 2,200 and 1,375 characters (`agent/agent_init.py:1161-1163`).
  - Both enter the system prompt as a frozen snapshot at session start. Writes during a session reach disk but not the prompt (`tools/memory_tool.py:2-4`).
- **Writers.**
  - The agent writes through the `memory` tool, with add, patch and remove (`tools/memory_tool.py:105-118`).
  - A background review fork replays the turn and asks whether anything should be saved (`agent/background_review.py:1-6`). It runs every `nudge_interval` user turns, 10 by default (`agent/agent_init.py:1125`, `:1159`). An unattended fork may only add. Its patch and remove ops are staged for the user's approval (`tools/memory_tool.py:179-219`).
  - Optional `write_approval` stages every memory or skill write under `pending/` (`approval/write_approval.py:1-12`).
- **Security.**
  - The store scans every write against "strict" threat patterns (`tools/memory_tool_store.py:29-32`). The patterns cover SSH backdoors, edits to agent config files and `.hermes/.env` (`approval/threat_patterns.py:127-138`).
  - At load time a matching entry is replaced by a `[BLOCKED: ...]` placeholder in the prompt only (`tools/memory_tool_store.py:223-241`).
- **External providers.** A `MemoryProvider` interface (`agent/memory_provider.py:84`) adds `prefetch`, `sync_turn` and `on_pre_compress` hooks (`agent/memory_provider.py:144`, `:157`, `:208`). Only one external provider may be active (`agent/memory_manager.py:1-5`).
- **Scoping.** Built-in memory is per profile with no user key. The docs say so plainly and point to a provider for anything else (`website/docs/user-guide/features/memory.md:20-24`). Only external providers receive `user_id` (`agent/memory_provider.py:124-128`).
- **Retrieval.** Built-in memory is always in the prompt. There is no search over it.

### Agentum (shipped / planned / absent)

- **Shipped: memory is files in the library.**
  - The files live at `agents/<slug>/memory/`, one per kind: people, corrections, work and places (`packages/db/src/shared.ts:1464-1470`). Each person also gets a `private/<userId>.md` file (`docs/v4/memory-format.md:11-12`).
  - Notes are one line of at most 500 characters (`packages/db/src/shared.ts:1462`).
  - An applied change writes the files, a library version and its change row in one call (`packages/services/src/memory/service.ts:534-538`).
- **Shipped: writers.**
  - Writers are `person`, `agent` or `dream` (`packages/db/src/shared.ts:1474`).
  - The agent uses `remember`, `forget_note` and `search_history` (`packages/mcp/src/tools/memory.ts:41`, `:57`, `:81`).
  - The owner picks a learn level: `ask_first`, `tell_after` or `quiet` (`packages/db/src/shared.ts:1499`).
  - An agent note is held for approval when the level is `ask_first`, or when outside text was its source (`packages/services/src/memory/service.ts:534-548`).
  - A note that looks like a secret is refused (`packages/services/src/memory/service.ts:279`).
- **Shipped: the nightly dream.**
  - It runs at 02:00 workspace time, nightly or weekly (`packages/services/src/dream/trigger.ts:16-20`).
  - It merges, reconciles and prunes notes, and it can propose skills (`packages/services/src/dream/run.ts:1-5`, `:386-390`).
- **Shipped: retrieval.**
  - Up to 6,000 characters of notes go into each run's prompt (`packages/services/src/memory/prompt.ts:17`), wired into the machine claim (`packages/services/src/runs/machine-claim.ts:373-375`).
  - The memory folder syncs read-only to machines (`apps/agentum/src/library.rs:205-210`).
- **Shipped: scoping.**
  - Memory is kept per agent, with a private file per person.
  - Machines remove every private folder from the working copy before a run (`apps/agentum/src/runs/executor.rs:133-134`; `apps/agentum/src/library.rs:212`).
  - Team memory lives in `teams/<slug>/memory/`. The team dream writes it and member agents read it after their own notes (`packages/services/src/memory/team.ts:1-4`).
- **Shipped: editing.** People edit notes and rules on the Knows tab (`apps/web/src/components/agent/room/knows/index.tsx:1-6`).
- **Absent.**
  - Semantic or vector retrieval over notes: a grep for `vectorize` or `embedding` in `packages/services/src` and `apps/web/src` finds nothing.
  - Prompt-injection pattern scanning of note text: a grep for `inject` or `threat` in `packages/services/src/memory` finds nothing. The held-note rule covers the source of a note, not its content.
- **Planned:** nothing open. All 37 ME and DR task files are marked done, for example `docs/tasks/ME.1-memory-contract.md:6` and `docs/tasks/DR.1-dream-contract.md:6`.

### Gap

Agentum is ahead here. It has per-person and per-team scoping, provenance-based holds, learn levels, version history and a reviewing dream. Hermes has none of these for built-in memory, which it scopes per profile.

Hermes has two smaller things worth taking:

- A content threat scan on every write and at load.
- A cheap review every N turns that catches facts in the same session, where Agentum waits for the next dream.

## 3. Sessions and context

### Hermes

- **Storage.** One SQLite `state.db` per profile (`persistence_assembly.py:196-197`). Messages are indexed by an FTS5 virtual table (`persistence/sqlite/_schema_ddl.py:696-701`).
- **Search.**
  - `session_search` has discovery, scroll, search-in-session, read and browse modes over FTS5, with no LLM calls (`tools/session_search_tool.py:1-11`).
  - It hides subagent and kanban sessions and ranks cron sessions lower (`tools/session_search_tool.py:33-40`).
- **Resume.** The CLI takes `--resume <id|title|latest>` and `--continue` (`hermes_cli/_parser.py:181-192`).
- **Compaction.**
  - Compaction is Hermes's own. It triggers at 0.50 of the window by default, raised to 0.75 for windows under 512K (`hermes_cli/config_defaults.py:576`; `agent/context_compressor.py:1078-1079`).
  - It keeps a token-bounded "lean" tail and at least 20 recent messages (`hermes_cli/config_defaults.py:586-590`).
  - It mints a new child session in a lineage (`agent/conversation_compression.py:3199-3215`).
  - `/compress` supports `here [N]`, `focus` and `--preview` (`hermes_cli/commands.py:118-119`).
- **Branching.**
  - `/branch` (alias `/fork`) copies the full history into a new session (`hermes_cli/commands.py:113-114`; `hermes_cli/cli_commands_mixin.py:747-749`).
  - On Discord, Telegram, Slack and Matrix it opens a new thread and keeps both paths alive (`gateway/slash_commands_branch_thread.py:1-6`).
  - `/undo` and `/rewind` are also there (`hermes_cli/commands.py:106-109`).
- **Checkpoints.** An opt-in shadow git store snapshots working directories before file writes or destructive commands, and `/rollback` restores them (`agent/checkpoints/manager.py:1-12`; `hermes_cli/config_defaults.py:486-494`).

### Agentum (shipped / planned / absent)

- **Shipped: storage.**
  - Sessions and runs live in D1. The transcript is the append-only `events` table, and payloads over 64 KB go to R2 (`packages/db/src/schema/events.ts:22-24`).
  - People can rename a session, up to 200 characters (`packages/services/src/sessions.ts:967-975`).
- **Shipped: resume.**
  - Machines resume a Claude Code session with `--resume` only on the machine that holds it (`apps/agentum/src/claude.rs:347-351`).
  - Managed and cloud runtimes have their own resume paths (`packages/services/src/managed/service.ts:140`; `apps/web/src/server/pi-run-port.ts:8-9`).
- **Shipped: compaction.**
  - Agentum sets only the threshold. `contextBudget` maps to 100k, 200k or 500k tokens (`packages/db/src/shared.ts:1818-1822`).
  - On machines that becomes `--autocompact` on Claude Code 2.1.327 and later (`apps/agentum/src/claude.rs:126-129`, `:340-343`).
- **Shipped: search.**
  - `list_sessions`, `read_session`, `search_sessions` and `search_history` exist (`packages/mcp/src/tools/sessions.ts:47`, `:104`; `packages/mcp/src/tools/memory.ts:81`).
  - Search is a `LIKE` over the JSON payload. It reads at most 200 events and returns 20 sessions with 3 passages each, and payloads in R2 are not searched (`packages/services/src/sessions.ts:70-74`, `:814-856`).
  - The migrations have no FTS table: a grep for `fts` in `packages/db/migrations` is empty.
- **Absent.**
  - Branching or forking. `parentSessionId` records only hand-offs and subagents (`packages/db/src/schema/sessions.ts:30`).
  - File checkpoints or rollback on machines.
  - Moving a Claude session between machines.
- **Planned:** none found.

### Gap

Search is the clearest gap. D1 supports FTS5 virtual tables ([D1 SQL statements](https://developers.cloudflare.com/d1/sql-api/sql-statements/)). An index over `message.*` events would make `search_history` useful on long-lived agents. The current `LIKE` scan over JSON caps out at 200 events and skips large payloads.

Branching and checkpoints are useful but secondary. Compaction is not a gap: Agentum rightly leaves it to Claude Code and Pi.

## 4. Skills

### Hermes

- **Format and location.** `SKILL.md` frontmatter carries name, description, version, platforms and `metadata.hermes.*` (`skills/AGENTS.md:15-22`). Skills live in `<HERMES_HOME>/skills/[category/]<skill>/` (`tools/skill_manager_tool.py:1-8`).
- **Loading.** The prompt carries an index of available skills, and skills that change mid-session are announced through per-turn notes (`agent/skills_index_delta.py:1-14`).
- **Self-authoring.**
  - `skill_manage` lets the agent create and patch skills. The prompt says to record non-trivial workflows (`agent/prompt_builder.py:261`).
  - A skill nudge counts tool-calling iterations (`agent/turn_iteration_prep.py:165-167`), and the background review fork also writes skills (`agent/background_review.py:1-6`).
  - Approval is opt-in through `write_approval`, which is off by default (`tools/skill_manager_tool.py:675-692`; `approval/write_approval.py:1-12`).
  - The security scan of agent-written skills is opt-in for foreground writes (`tools/skill_manager_tool.py:45-57`).
- **Hub.**
  - Sources are official optional skills, a central index, skills.sh, well-known URLs, any URL, GitHub taps, ClawHub, LobeHub and browse.sh (`tools/skills_hub_search.py:99-113`).
  - Installs are quarantined, scanned and gated by trust tier: builtin, trusted repos, community, agent-created (`tools/skills_guard.py:29-42`).
  - State, including the lock, quarantine and audit log, lives in `skills/.hub/` (`tools/skills_hub.py:62-67`).
- **Curator.** It tracks use, view and patch counts per skill (`tools/skill_usage.py:1-6`). When the agent is idle it marks agent-created skills stale after 14 days and archives them after 30, and it never deletes (`agent/curator.py:1-7`, `:41-46`).

### Agentum (shipped / planned / absent)

- **Shipped: storage.**
  - The store is D1 plus R2 blobs: a skill is a versioned file tree, each commit a whole tree (`packages/services/src/skills-store.ts:1-19`).
  - An agent's versions start `proposed`, while a person's start `approved` (`packages/services/src/skills-store.ts:699-701`).
- **Shipped: delivery.**
  - Only pinned or latest-approved versions reach a run (`packages/services/src/run-skills.ts:1-8`).
  - Machines write them to `.claude/skills/` (`apps/agentum/src/files.rs:296-328`).
- **Shipped: versioning tools.** `skill_log`, `skill_show`, `skill_diff`, `commit_skill`, `revert_skill` and `pin_skill` (`packages/mcp/src/tools/skills-read.ts:81`; `packages/mcp/src/tools/skills-write.ts:116`, `:137`, `:262`).
- **Shipped: approval.**
  - The proposed-version message tells the agent a person must approve (`packages/mcp/src/tools/skills-write.ts:55-63`).
  - Proposals show in Needs you (`packages/services/src/desk.ts:6-7`, `:653`) and lapse after 3 days (`packages/db/src/shared.ts:800-803`).
  - The dream can propose skills (`packages/services/src/skills-store.ts:1240-1248`).
- **Shipped: import.**
  - GitHub import pins a commit, and upstream updates arrive as `proposed` (`packages/services/src/skills-store.ts:2137-2156`). GitHub is the only source provider (`packages/db/src/shared.ts:656`).
  - `.skill` zip archives can be imported (`packages/services/src/skills-store.ts:2325-2332`) and exported (`packages/mcp/src/tools/skills-read.ts:169`).
- **Absent.**
  - A public skill hub or catalog.
  - Content scanning of imported skills: a grep for scan, inject or threat in `packages/services/src/skills-store.ts` is empty.
  - Usage counts per skill: none in `packages/db/src/schema/skills.ts`.
  - Lifecycle archiving of unused agent skills.
  - An in-session prompt nudge to write a skill: none in `packages/services/src/agent-prompt.ts:10-21`.
- **Planned:** "Skill changes: always ask" is decided and shipped (`docs/v4/build-plan.md:25`).

### Gap

Agentum's lifecycle is stronger: versions, diff, revert, pins, and approval before use. Hermes is ahead in three places:

- Discovery: many hub sources, with trust tiers.
- Install-time scanning.
- Housekeeping: usage counts and archiving stale agent-made skills.

A curated catalog fits Agentum, because every install already lands behind approval.

## 5. Channels and interactivity

### Hermes

- **Platforms.**
  - There are 21 bundled platform plugins in `plugins/platforms/`, each with an `adapter.py`. Examples: Telegram (`plugins/platforms/telegram/adapter.py:2`), Slack over Socket Mode (`plugins/platforms/slack/adapter.py:2`), WhatsApp through a Baileys bridge process (`plugins/platforms/whatsapp/adapter.py:1-2`), WhatsApp Cloud API through a webhook (`plugins/platforms/whatsapp_cloud/adapter.py:1-8`), and Signal through a signal-cli daemon (`plugins/platforms/signal/adapter.py:1-3`).
  - Telegram has a webhook mode (`plugins/platforms/telegram/adapter.py:488`).
  - Platforms self-register (`gateway/platform_registry.py:1-8`).
- **Authorisation and identity.**
  - Allowlists or DM pairing codes decide who may talk to the bot. Codes are 8 characters, expire after 1 hour and lock out after 5 failures, and the owner approves them on the CLI (`gateway/pairing.py:1-8`, `:29-37`; `gateway/run_inbound_unauthorized.py:40-46`).
  - Session keys include the platform (`gateway/session.py:723-767`).
  - Only the local apps (web app, desktop, TUI and CLI) merge into one owner identity, "Hermes is single-user" (`gateway/owner_identity.py:1-12`). I found no cross-platform identity linking.
- **Approvals.**
  - Approvals appear as native buttons (Once, Session, Always, Deny), with a `/approve` text fallback (`gateway/platforms/base.py:2723-2762`). Cards exist for Telegram, Slack, Discord and WhatsApp Cloud (`plugins/platforms/telegram/adapter.py:3844`; `plugins/platforms/slack/adapter.py:5065`; `plugins/platforms/discord/adapter.py:5446`; `plugins/platforms/whatsapp_cloud/adapter.py:524`).
  - Any admitted chat member may approve by default (`gateway/approval_actor.py:1-14`; `hermes_cli/config_defaults.py:1636`).
  - `clarify` asks up to 5 questions with 4 choices each (`tools/clarify_tool.py:8-9`).
- **Interrupts.**
  - A message during a run interrupts, steers or queues. Interrupt is demoted to queue while subagents run or compaction is in flight (`gateway/run_busy.py:736-780`).
  - `/steer` and `/queue` are explicit commands (`hermes_cli/commands.py:147-152`).
- **Streaming.** Off by default. When on, the gateway edits one message progressively, at most every 0.8 s (`gateway/config.py:588-602`; `gateway/stream_consumer.py:1-5`).
- **Attachments and voice.**
  - Voice notes are transcribed by faster-whisper or a hosted STT provider (`speech/transcription/transcriber.py:1-8`).
  - Files produced by tools are attached to the reply even when the model forgets to tag them (`gateway/run_media_append.py:1-7`).
- **Other channels.**
  - Email is a platform: IMAP polling in, SMTP out (`plugins/platforms/email/adapter.py:1-2`).
  - `/voice` sets a chat to `off`, `voice_only` or `all` for spoken replies (`gateway/run_voice.py:28-30`).
  - Local surfaces are a React and Ink TUI (`ui-tui/README.md:1-3`), a web dashboard for configuration and session monitoring (`web/README.md:1-3`), and an ACP server for editors (`acp_adapter/entry.py:1-4`).
- **Cross-channel delivery.**
  - `/handoff` moves a CLI session to a platform's home channel (`gateway/session_handoff.py:1-7`).
  - The gateway writes a copy of each cross-platform delivery into the receiving session's transcript (`gateway/mirror.py:1-5`).
  - The agent cannot message other platforms on its own initiative (`gateway/outbound/send.py:28-30`).

### Agentum (shipped / planned / absent)

- **Shipped: web.**
  - SSE replays D1 events and then relays live frames (`apps/web/src/server/routes/session-stream.ts:1-7`). The stream carries whole events (`apps/web/src/server/session-stream-frames.ts:13-28`).
  - Cloud (Pi) runs also stream partial text every 250 ms (`apps/web/src/server/pi-run-deltas.ts:1-10`). I found no partial-message flag in the machine's Claude Code launch (`apps/agentum/src/claude.rs:320-352`).
- **Shipped: Slack.**
  - Mentions, DMs, known threads and an "all messages" mode that runs batches at most every five minutes (`packages/services/src/slack.ts:1-14`).
  - Approval and question cards in Slack (`packages/services/src/slack/requests.ts:1-9`).
  - Team rooms mirrored to a channel (`packages/services/src/slack/room.ts:1-8`).
  - Slack users matched to Clerk users by email (`packages/services/src/slack/sender-match.ts:1-12`). Slack is the only identity provider (`packages/db/src/shared.ts:5`).
  - `slack_send` is capped at 30 sends per hour per agent (`packages/mcp/src/tools/slack.ts:187`).
- **Shipped: email.**
  - Inbound mail arrives through the Worker's `email` handler (`apps/web/src/server.ts:242-262`).
  - Mail from the workspace's own agents starts no run (`packages/services/src/mail/inbound.ts:514-530`).
- **Shipped: approvals.**
  - Request kinds are approval, question, takeover and decisions. Answers can come from web, Slack or A2A (`packages/db/src/shared.ts:659-701`).
  - On machines a PreToolUse hook gates each call, and a parked question is answered later as a new message (`apps/agentum/src/approvals.rs:1`, `:19`).
- **Shipped: interrupts.**
  - A message during a run is steered only on runtimes that can steer, and otherwise queued (`packages/services/src/runs.ts:2591-2598`). Only the Pi runtime has a steer path (`apps/web/src/server/pi-run-core.ts:80`). I found no steer in `apps/agentum/src`.
- **Shipped: attachments and dictation.**
  - Files live in R2 (`packages/services/src/files.ts:1-8`).
  - Web dictation sends audio to a Parakeet speech model (`packages/services/src/dictation.ts:7-8`).
- **Absent.**
  - WhatsApp: only a "WhatsApp (later)" label (`apps/web/src/components/agent/profile/profile-logic.ts:303`).
  - Telegram, Discord and Signal as native channels. The one Discord file is an example bot built as app files (`packages/mcp/src/tools/discord-example.ts:1-3`).
  - Voice-note transcription on a channel: a grep for `transcri` in the Slack services finds nothing. Voice replies are also absent.
  - A chat CLI: the `agentum` CLI enrols and runs machines (`apps/agentum/src/cli.rs:27-35`).
- **Planned:** no task file covers new channels.

### Gap

Agentum has the harder parts: per-person identity, owner-only Always allow, and cards that close on web and Slack whichever one answers. Hermes has many more channels.

Fit depends on transport:

- WhatsApp Cloud and Telegram can deliver by webhook, which a Worker route handles the same way it handles Slack events.
- The Baileys WhatsApp bridge, discord.py's gateway socket and signal-cli each need a long-lived process. That process would have to be a Durable Object or would run in the Rust client.

The second gap is steering a running machine run. Today a follow-up message waits for the whole run to end.

## 6. Other things worth copying

- **File checkpoints with rollback** (`agent/checkpoints/manager.py:1-12`). The Rust client could snapshot `work/` before each run and offer a rollback in the run view.
- **Smart approvals.** A helper model judges a dangerous command as approve, deny or escalate (`approval/smart.py:26-32`), after stripping shell comments to resist injection (`approval/smart.py:1-8`). In Agentum this should only ever downgrade to "ask a person", never auto-approve.
- **One-shot reminders.** Cron in natural language and "in 30m" one-shots (`tools/cronjob_tools.py:1171-1174`). Agentum routines take five-field cron only (`packages/services/src/routines/cron.ts:5-8`).
- **Goal loops.** `/goal` runs a judged continuation loop (`hermes_cli/goals.py:1-6`). It would fit as a routine kind with a turn budget.
- **Content threat patterns** (`approval/threat_patterns.py:127-138`). These could be reused for memory notes and imported skills.

## Candidates to copy

| # | Feature | Hermes evidence | Agentum today | Value (H/M/L) | Fit (H/M/L) | Effort (S/M/L/XL) | Notes |
|---|---|---|---|---|---|---|---|
| 1 | FTS5 index over session messages, with discovery and scroll modes | `tools/session_search_tool.py:1-11`; `persistence/sqlite/_schema_ddl.py:696-701` | **Shipped** LIKE scan, 200 events, R2 payloads skipped (`packages/services/src/sessions.ts:70-74`, `:814-856`) | H | H | M | D1 supports FTS5. Keep `visibleTo` and the run-reads-own-agent rule. The index must respect private sessions. A virtual table needs care in migrations next to the `events` triggers, and D1's standard export fails on databases with virtual tables ([D1 import and export](https://developers.cloudflare.com/d1/best-practices/import-export-data/)). |
| 2 | Steer a running machine run (interrupt, steer, queue) | `gateway/run_busy.py:736-780`; `hermes_cli/commands.py:147-152` | **Shipped** for Pi only (`packages/services/src/runs.ts:2591-2598`); **absent** on machines | H | M | M | The client already talks to Claude Code over stream-json stdin (`apps/agentum/src/claude.rs:1`, `:253-261`, `:309-310`), so a steer frame has a path. Keep "no steer with files". |
| 3 | Webhook channels: Telegram and WhatsApp Cloud | `plugins/platforms/whatsapp_cloud/adapter.py:1-8`; `plugins/platforms/telegram/adapter.py:488` | **Absent**; "WhatsApp (later)" label (`apps/web/src/components/agent/profile/profile-logic.ts:303`) | H | M | L | Webhooks fit a Worker. Identity does not come free: Slack matches by email (`packages/services/src/slack/sender-match.ts:1-12`), and Telegram and WhatsApp give no email, so a member must link a phone number or username first. Add providers to `IDENTITY_PROVIDERS` (`packages/db/src/shared.ts:5`) and reuse the request cards. |
| 4 | Voice-note transcription on channels | `speech/transcription/transcriber.py:1-8`; `gateway/run_inbound_transcription.py:47-50` | **Shipped** web dictation (`packages/services/src/dictation.ts:7-8`); **absent** on Slack and other channels | M | H | S | Reuse the dictation models on Slack audio files. |
| 5 | Budgeted, schema-checked subagent results | `agent/subagents/results.py:164-172`; `tools/delegate_task_tool.py:154-160` | **Shipped** wake with result text (`packages/services/src/runs.ts:2463-2491`); **absent** budget and schema | M | H | S | Add `outputSchema` to `start_subagent`, and spill long answers to a file. |
| 6 | Steer and live progress for subagents | `agent/subagents/registry.py:133-170`; `agent/subagents/progress.py:321-327` | **Shipped** `message_subagent` as a new run (`packages/mcp/src/tools/agents.ts:225-233`) | M | M | M | Depends on #2 for machine runs. |
| 7 | In-session learning nudge every N turns | `agent/background_review.py:1-6`; `agent/agent_init.py:1159` | **Shipped** nightly dream (`packages/services/src/dream/trigger.ts:16-20`) | M | M | M | Route it through `remember` so learn levels and holds still apply. It costs extra model calls per session. |
| 8 | Content threat scan of memory notes and skills | `tools/memory_tool_store.py:29-32`, `:223-241`; `approval/threat_patterns.py:127-138` | **Shipped** secret check and outside-text hold (`packages/services/src/memory/service.ts:279`, `:534-548`); **absent** pattern scan | M | H | S | Cheap defence in depth for prompt-bound text. |
| 9 | Curated skill catalog with install scan and trust tiers | `tools/skills_hub_search.py:99-113`; `tools/skills_guard.py:29-42` | **Shipped** GitHub and `.skill` import (`packages/db/src/shared.ts:656`); **absent** catalog and scan | M | H | M | Installs already land behind approval. Add a scan before approval. |
| 10 | Skill usage counts and stale archiving | `tools/skill_usage.py:1-6`; `agent/curator.py:41-46` | **Absent** (no usage columns in `packages/db/src/schema/skills.ts`) | M | H | S | Archive only agent-owned skills. Never delete, which matches the version history. |
| 11 | Session branching | `hermes_cli/commands.py:113-114`; `gateway/slash_commands_branch_thread.py:1-6` | **Absent** (`packages/db/src/schema/sessions.ts:30`) | M | M | M | Machine resume is tied to one Claude session id (`apps/agentum/src/claude.rs:347-351`), so a fork needs runtime support. |
| 12 | File checkpoints and rollback on machines | `agent/checkpoints/manager.py:1-12` | **Absent** | M | M | M | Fits the Rust client. It only covers `work/`. |
| 13 | Token streaming for machine runs and Slack replies | `gateway/stream_consumer.py:1-5`; `gateway/config.py:588-602` | **Shipped** for Pi (`apps/web/src/server/pi-run-deltas.ts:1-10`); whole events on machines | M | H | M | Reuse the `delta` frame type. Slack edit rate limits apply. |
| 14 | One-shot and natural-language schedules | `tools/cronjob_tools.py:1171-1174` | **Shipped** five-field cron routines (`packages/services/src/routines/cron.ts:5-8`) | L | H | S | Agent proposals stay paused until approved (`packages/services/src/routines.ts:1-5`). |
| 15 | Smart approval as a pre-filter | `approval/smart.py:26-32` | **Shipped** ask levels (`packages/db/src/shared.ts:691-696`) | L | M | M | Only to deny or escalate, never to approve on a person's behalf. |

## Things Agentum should NOT copy

- **Memory shared by every chat user.** Built-in Hermes memory is one pair of files per profile, and the docs say so (`website/docs/user-guide/features/memory.md:20-24`; `tools/memory_tool.py:38-40`). Agentum's per-person private files and team scoping must stay.
- **Any chat member may approve.** `approvers: ["*"]` is the default (`hermes_cli/config_defaults.py:1636`; `gateway/approval_actor.py:11-14`). Agentum's rule that Always allow is for the owner or an admin is the right one.
- **`/yolo` and smart-mode auto-approve.** `/yolo` turns approvals off for a session (`approval/yolo.py:1-6`), and `smart` is the shipped default (`hermes_cli/config_defaults.py:1620`). Neither fits a workspace where one member's agent acts for others.
- **Skills and memory live with no approval.** Hermes's `write_approval` is off by default (`approval/write_approval.py:1-12`), and agent-skill scanning is opt-in (`tools/skill_manager_tool.py:45-57`). Agentum's proposed-then-approved rule is better.
- **Agent-created cron jobs that run at once.** `cronjob_manage` creates a live job unless the model passes `paused` (`tools/cronjob_tools.py:1145-1155`). Agentum routines and triggers made by an agent stay paused until a person approves (`packages/services/src/routines.ts:1-5`; `packages/services/src/triggers.ts:8-11`).
- **Uncapped depth and concurrency.** Hermes has a floor and no ceiling on both (`agent/subagents/config.py:92-96`, `:191-193`). Agentum's caps of 5 children, 2 levels and depth 3 protect shared spend.
- **Pairing codes approved on a CLI.** These suit one owner (`gateway/pairing.py:1-8`). Agentum admits people through Clerk invitations and links channel users by verified email.
- **Its own compaction engine.** Hermes's compressor is a large subsystem: a helper model summarises middle turns (`agent/context_compressor.py:1-2`), and the two main files alone run to about 9,300 lines. Agentum runs Claude Code and Pi, which compact on their own, and only sets the threshold (`apps/agentum/src/claude.rs:340-343`).
- **Bridge-process channels as they are.** The Baileys WhatsApp bridge is a Node process polled over local HTTP (`plugins/platforms/whatsapp/adapter.py:1-2`), and Signal needs a signal-cli daemon (`plugins/platforms/signal/adapter.py:1-3`). Neither runs in a Worker. Use the official webhook APIs instead.
- **Inline shell in skill bodies.** Hermes can expand inline shell commands in a skill body (`agent/skill_preprocessing.py:1-2`, `:92`). Agentum skills reach machines as plain files, and that should stay.
