# Hermes vs Agentum: gpt-sol

Hermes: v0.23.6 (a6d60eda). Agentum: 29be9ede.

## Summary

Hermes offers batch delegation, grouped completion, and optional Git worktrees for coding tasks (`agent/subagents/batch.py:429`, `agent/subagents/config.py:156`).
Agentum **ships** durable child runs and constrains each child's access through the parent chain (`packages/services/src/runs.ts:3512`, `packages/services/src/runs/access-scope.ts:23`).
Hermes supports profile-scoped memory providers and indexed transcript recall with anchored navigation (`tools/memory_tool.py:38`, `agent/memory_manager.py:387`, `tools/session_search_tool.py:890`, `persistence/sqlite/_schema_ddl.py:696`).
Agentum **ships** attributed private and shared notes, review and undo, and scheduled agent and team memory maintenance (`packages/db/src/schema/memory.ts:28`, `packages/db/src/schema/memory.ts:43`, `apps/web/src/server/trpc/memory-router.ts:26`, `apps/web/src/server/trpc/memory-router.ts:61`, `apps/web/src/server/tick/dream.ts:6`).
Hermes has broader channel coverage and skill discovery, while Agentum **ships** centrally approved skill versions and workspace-scoped Slack identity links (`gateway/config.py:247`, `hermes_cli/skills_hub.py:839`, `packages/services/src/skills-store.ts:1460`, `packages/services/src/slack/gateway.ts:168`).
Prioritize grouped completion, cited transcript recall, and Slack streaming. This is a static source review of the pinned checkouts.

## 1. Subagents

### Hermes

`delegate_task` accepts a batch of goals with task-specific context and optional output schemas. Each child gets its own context. Schema validation includes a bounded correction attempt, and the result keeps the text summary (`tools/delegate_task_tool.py:124`, `agent/subagents/output_schema.py:87`, `agent/subagents/batch.py:104`).
The parallel executor supports joined results and detached groups. Each group joins its own children, while ungrouped children can report separately. The aggregator keeps full child transcripts alongside the result, and dispatch can interrupt an active unit (`agent/subagents/batch.py:151`, `agent/subagents/batch.py:222`, `agent/subagents/batch.py:429`, `agent/subagents/batch.py:446`).
The defaults are ten concurrent children and one level of nesting, both configurable. Child deadlines are optional. On a local Git backend, opt-in isolation starts children in separate worktrees based on the parent's HEAD. Continued children recover their prior workspace (`agent/subagents/config.py:23`, `agent/subagents/config.py:92`, `agent/subagents/config.py:179`, `agent/subagents/config.py:191`, `agent/subagents/child_run.py:461`, `agent/subagents/child_run.py:881`).
The parent interface announces batches and reports child completion. Interrupt propagation distinguishes a hard stop from steering (`agent/subagents/batch.py:74`, `agent/subagents/batch.py:97`, `agent/subagents/child_run.py:146`).

### Agentum (shipped / planned / absent)

**Shipped.** MCP exposes start, status, message, stop and list. One call starts one same-agent child in a new session with a model choice, a task and optional tool, connector and secret restrictions. A request ID makes repeat dispatch idempotent. The service checks ancestry, caps each parent at five live children and caps nesting at two levels (`packages/mcp/src/server.ts:114`, `packages/mcp/src/tools/agents.ts:204`, `packages/services/src/runs.ts:1137`, `packages/services/src/runs.ts:3462`, `packages/services/src/runs/access-scope.ts:23`).
**Shipped.** The Rust host assigns a separate execution slot and working directory. The service checks client support and rejects agents with a shared computer. Child completion can wake the root parent and parent cancellation cascades through descendants. The task page links child runs, and the agent profile exposes the setting (`apps/agentum/src/runs.rs:88`, `apps/agentum/src/runs/executor.rs:117`, `packages/services/src/runs.ts:3349`, `packages/services/src/runs.ts:2464`, `packages/services/src/runs.ts:3601`, `apps/web/src/components/task/task-page.tsx:608`, `apps/web/src/components/agent/profile/subagents-switch.tsx:9`).
**Absent in the inspected delegation path.** Batch admission, named completion groups, result schemas and Git worktree inheritance. The start payload and machine working-directory selection bound this finding (`packages/services/src/runs.ts:3462`, `apps/agentum/src/runs/executor.rs:117`).

### Gap

Add an optional batch with one durable group completion. Reuse child run IDs, retain each child's result when a sibling fails, and make group delivery idempotent. A group should confer zero extra access. For local coding, consider a separate worktree option that reports the base and final commit. Keep the existing per-workspace authorization and same-agent scope checks (`CLAUDE.md:67`, `packages/services/src/runs/access-scope.ts:23`).

## 2. Memory

### Hermes

The built-in store keeps agent notes in `MEMORY.md` and user information in `USER.md`. They live in the active Hermes home's memory directory, and the bounded store loads a frozen prompt snapshot. The user file represents that profile's user context. Its path has no sender ID. Hosted execution can suppress those profile files (`tools/memory_tool.py:38`, `tools/memory_tool_store.py:188`, `tools/memory_tool_store.py:223`, `tools/memory_tool_store.py:304`).
The model can add, replace, patch or remove entries. Writes can pass through a gate and background deletions receive special handling. Dashboard endpoints expose status and reset, and the store uses Markdown files an operator can inspect and edit (`tools/memory_tool.py:84`, `tools/memory_tool.py:179`, `tools/memory_tool.py:250`, `tools/memory_tool_store.py:353`, `hermes_cli/web_routers/ops.py:513`).
Optional providers can build prompt text, prefetch against a query, sync after turns in the background and hook a pre-compaction checkpoint. Their storage and retrieval are provider-specific (`agent/memory_manager.py:377`, `agent/memory_manager.py:465`, `agent/memory_manager.py:486`, `agent/memory_manager.py:521`, `agent/memory_manager.py:746`).

### Agentum (shipped / planned / absent)

**Shipped.** Memory uses Markdown notes with change rows that record source, status and ownership. The run loads notes and Remember/Never rules into a bounded prompt, including applicable team notes. A private note has a Clerk user ID and shared memory can belong to an agent or team (`packages/db/src/schema/memory.ts:28`, `packages/db/src/schema/memory.ts:43`, `packages/services/src/memory/service.ts:621`, `packages/services/src/runs/launch-context.ts:112`, `packages/services/src/memory/prompt.ts:17`, `packages/services/src/memory/prompt.ts:146`, `packages/services/src/agent-prompt.ts:22`).
**Shipped.** Members can add, edit and forget notes, and authorized users can decide and undo changes. Agents get `remember`, `forget_note` and `search_history` on their MCP surface. The scheduler fires agent and team dreams, whose step modules handle reconciliation and pruning (`apps/web/src/server/trpc/memory-router.ts:18`, `apps/web/src/server/trpc/memory-router.ts:61`, `packages/services/src/memory/service.ts:773`, `packages/mcp/src/tools/memory.ts:41`, `apps/web/src/server/tick/dream.ts:6`, `packages/services/src/dream/steps/reconcile.ts:1`, `packages/services/src/dream/steps/prune.ts:1`).
**Absent in the inspected launch path.** Query-driven provider prefetch and a portable provider lifecycle. That path uses library notes at prompt assembly and exposes historical search separately (`packages/services/src/runs/launch-context.ts:112`, `packages/mcp/src/tools/memory.ts:81`).

### Gap

Add query-sensitive recall inside the existing authorization boundary, using the current person's and agent's accessible sources. Give each recalled item a source and let the user inspect it. Provider selection and transcript egress would need their own workspace policy. The planned format laid out service-owned note files and private-note visibility, and those parts now have shipped code (`docs/v4/build-plan.md:132`, `packages/db/src/schema/memory.ts:43`, `packages/services/src/memory/prompt.ts:111`).

## 3. Sessions and context

### Hermes

Sessions use a profile-local SQLite `state.db`. Resume resolves the active lineage tip and can hydrate stored history for an interactive session (`hermes_state.py:198`, `hermes_cli/web_server_sessions.py:403`, `tui_gateway/methods_session.py:722`, `tui_gateway/session_registry.py:557`).
Compression derives a token threshold from the resolved model window, allows caps, and chooses a window with a protected head and tail. It can archive the compacted rows, preserving a separate path to the original messages (`agent/context_compressor.py:2116`, `agent/context_compressor.py:2615`, `agent/context_compressor_window.py:61`, `agent/context_compressor_window.py:107`, `agent/conversation_compression_archive.py:82`).
Session search has SQLite FTS5, discovery across sessions, filters and reads around a particular message ID. Profile boundaries constrain some cross-profile reads. The API's fork operation creates a child with branch lineage, marks the original branched and copies the transcript (`persistence/sqlite/_schema_ddl.py:696`, `tools/session_search_tool.py:551`, `tools/session_search_tool.py:734`, `tools/session_search_tool.py:890`, `gateway/platforms/api_server.py:2747`).

### Agentum (shipped / planned / absent)

**Shipped.** D1 stores workspace, agent, origin, visibility and external session keys. Web users can list, rename, pin, archive and read transcripts. The Rust Claude client resumes a stored driver session. Pi can resume outstanding work and uses per-agent context budgets for compaction while keeping the full transcript (`packages/db/src/schema/sessions.ts:20`, `apps/web/src/server/trpc/sessions-router.ts:8`, `apps/agentum/src/claude.rs:339`, `apps/web/src/server/pi-run-core.ts:707`, `apps/web/src/server/pi-run.ts:988`, `apps/web/src/server/pi-run-tuning.ts:11`).
**Shipped.** `search_history` uses authorized, same-agent substring matching over inline message payloads and title matching. Referenced blobs are outside this search (`apps/web/src/server/mcp/memory-ports.ts:39`, `packages/services/src/sessions.ts:814`).
**Absent in the inspected session API.** General transcript forks and ranked full-text, message-anchored recall. The browser run router separately offers replies in subthreads (`apps/web/src/server/trpc/sessions-router.ts:8`, `apps/web/src/server/trpc/runs-router.ts:34`, `packages/services/src/sessions.ts:820`).

### Gap

Index authorized transcript text and return links to the source session and message. Apply visibility in the search query before ranking and include deletion in index maintenance. If users need branches, start with a source message and explicit lineage. Set branch visibility from the source and allow both conversations to keep running.

## 4. Skills

### Hermes

A skill directory has YAML frontmatter and Markdown instructions in `SKILL.md`, with optional supporting files. The prompt carries a compact catalog drawn from profile, project, extra and plugin sources. `skill_view` loads individual instructions or files on demand (`tools/skills_tool.py:1`, `tools/skills_tool.py:219`, `tools/skills_tool.py:634`, `agent/prompt_builder.py:1242`, `agent/prompt_builder.py:1424`).
The agent can create, edit, patch or delete skills and supporting files. Writes can be staged through a gate. The hub supports registry search and install, quarantine inspection and confirmation, plus updates, local diffs, snapshot export/import and publishing to GitHub. Upstream revisions help track installed copies (`tools/skill_manager_tool.py:471`, `tools/skill_manager_tool.py:622`, `tools/skill_manager_tool.py:675`, `hermes_cli/skills_hub.py:716`, `hermes_cli/skills_hub.py:839`, `hermes_cli/skills_hub.py:1118`, `hermes_cli/skills_hub.py:1278`, `hermes_cli/skills_hub.py:1420`, `hermes_cli/skills_hub.py:1529`, `tools/skills_hub_install.py:297`).

### Agentum (shipped / planned / absent)

**Shipped.** The workspace store lists skills, has versioned file trees, supports approval and rejection, assigns to agents and resolves pinned or current approved versions. Web and MCP cover authoring and review. Managed Pi supplies run skills and reads bundled files on request (`apps/web/src/server/trpc/skill-store-router.ts:79`, `apps/web/src/server/trpc/skill-store-router.ts:130`, `packages/services/src/skills-store.ts:500`, `packages/services/src/skills-store.ts:1460`, `packages/services/src/skills-store.ts:1594`, `packages/services/src/skills-store.ts:1871`, `packages/mcp/src/tools/skills-write.ts:85`, `apps/web/src/server/compose.ts:1245`, `apps/web/src/server/pi-run-skills.ts:158`).
**Shipped.** Workspace members can share through the store, and authorized users can import from GitHub or a `.skill` archive. **Absent in the inspected store interface.** Federated source discovery across registries (`apps/web/src/server/trpc/skill-store-router.ts:130`, `packages/services/src/skills-store.ts:2085`, `packages/services/src/skills-store.ts:2325`).

### Gap

Expose upstream provenance and reviewable update diffs in the existing import flow. A searchable curated catalog can build on that path. Use the workspace's existing approval and assignment rules to determine when imported content takes effect (`packages/services/src/skills-store.ts:1460`, `packages/services/src/skills-store.ts:1594`).

## 5. Channels and interactivity

### Hermes

Hermes has CLI and TUI session entry points, a web dashboard and streamed API session chat. The gateway includes Telegram, Discord, Slack, WhatsApp, Signal, email, Matrix, Mattermost, SMS and BlueBubbles, and can register further adapters. WhatsApp has separate Baileys bridge and Cloud API paths (`hermes_cli/main.py:1315`, `hermes_cli/main.py:2594`, `hermes_cli/web_server.py:869`, `gateway/platforms/api_server.py:2790`, `gateway/config.py:247`, `plugins/platforms/whatsapp/adapter.py:1`, `plugins/platforms/whatsapp_cloud/adapter.py:169`).
Slack supports native streaming and message edits. Telegram supports draft streaming and interactive execution approvals, and Discord provides its own execution approval prompt. Gateway users can stop work via a slash command, while TUI has a separate interruption path (`plugins/platforms/slack/adapter.py:2364`, `plugins/platforms/slack/adapter.py:2521`, `plugins/platforms/telegram/adapter.py:3721`, `plugins/platforms/telegram/adapter.py:3844`, `plugins/platforms/discord/adapter.py:5446`, `gateway/slash_commands.py:449`, `tui_gateway/methods_session_interrupt.py:41`).
Adapters normalize inbound media and channel metadata through message events. Signal, WhatsApp and email expose document delivery, and voice has TUI capture/TTS controls and gateway synthesis. Session routing uses profile, platform, chat or thread and optional participant IDs, including same-platform alternate IDs. Gateway authorization checks the source. Those keys identify a participant within the channel routing namespace (`gateway/platforms/event.py:266`, `plugins/platforms/signal/adapter.py:907`, `plugins/platforms/whatsapp/adapter.py:1295`, `plugins/platforms/email/adapter.py:965`, `tui_gateway/methods_voice.py:750`, `gateway/platforms/base_auto_tts.py:37`, `gateway/session.py:713`, `gateway/run.py:3553`).

### Agentum (shipped / planned / absent)

**Shipped.** Web has authenticated session event streaming, file uploads, run cancellation and a send-while-working action that steers or queues. Requests have a workspace approval endpoint and the shell's Needs you drawer. Standing permission is limited to the owner or an admin, with Slack limited to the owner (`apps/web/src/server/routes/runtime.ts:31`, `apps/web/src/components/thread/attachment-adapter.ts:29`, `apps/web/src/server/trpc/runs-router.ts:24`, `apps/web/src/server/trpc/runs-router.ts:46`, `apps/web/src/server/trpc/requests-router.ts:1`, `CLAUDE.md:89`, `CLAUDE.md:96`).
**Shipped.** Slack has event and interaction routes, thread delivery and attachment ingestion. Workspace- and Slack-team-scoped links map Slack IDs to Clerk users. The inspected Slack reply path posts messages, while the web path exposes a dedicated stream (`apps/web/src/server/routes/slack.ts:31`, `packages/services/src/slack/room-out.ts:201`, `packages/services/src/runs/types.ts:378`, `packages/services/src/slack/gateway.ts:168`, `apps/web/src/server/routes/session-stream.ts:192`).
**Shipped.** Cloudflare Email Routing hands mail to the service, which ingests attachments into the library. Outbound mail can wait on a detached approval and records delivery failures (`apps/web/src/server.ts:239`, `packages/services/src/mail/inbound.ts:543`, `packages/services/src/mail/approval.ts:25`, `apps/web/src/server.ts:266`).
**Absent as first-party user chat surfaces in the inspected routes and session contracts.** WhatsApp, Telegram, Discord, Signal, Matrix, Mattermost, SMS, BlueBubbles and live voice. The Rust program serves as a machine client. Its run executor and daemon offer handling cover machine-side work. The inspected entry points are the web runtime routes and the machine daemon (`apps/web/src/server.ts:194`, `apps/web/src/server/routes/runtime.ts:17`, `packages/services/src/runs/types.ts:34`, `apps/agentum/src/runs.rs:250`). **Shipped.** The hooks entry point and MCP example let users implement Discord slash commands as an app integration. The design describes this extension path (`apps/web/src/server/hooks-main.ts:6`, `packages/mcp/src/tools/discord-example.ts:61`, `docs/v3/app-endpoints.md:7`).

### Gap

Add Slack progress delivery and a thread-level stop action over existing run and stream capabilities. Recheck the linked user and workspace when resolving control actions. Add one new adapter only after defining the shared event, attachment, identity and approval contracts. A webhook-based WhatsApp Cloud integration fits the Worker entry point better than a resident linked-device bridge (`plugins/platforms/whatsapp_cloud/adapter.py:169`, `plugins/platforms/whatsapp/adapter.py:1`, `apps/web/src/server/routes/runtime.ts:34`).

## 6. Other things worth copying

Hermes cron separates dispatch from delivery and can route back to an origin thread. Agentum **ships** scheduled Worker dispatch and due dream jobs. Borrow destination selection and delivery status for scheduled work where it benefits users (`cron/scheduler_tick.py:33`, `cron/scheduler_delivery.py:632`, `apps/web/src/server.ts:215`, `apps/web/src/server/tick/dream.ts:6`).
Hermes presents approvals with a deadline and checks whether a channel card can display the whole command. Agentum **ships** persisted requests and decisions. Borrow the presentation check for channels with tight length limits (`gateway/platforms/base_exec_approval.py:68`, `gateway/platforms/base_exec_approval.py:164`, `packages/services/src/requests/decisions.ts:1`).

## Candidates to copy

| # | Feature | Hermes evidence | Agentum today | Value (H/M/L) | Fit (H/M/L) | Effort (S/M/L/XL) | Notes |
|---|---|---|---|---|---|---|---|
| 1 | Grouped child completion | `agent/subagents/batch.py:222`, `agent/subagents/batch.py:429` | **Shipped** per-child wake path (`packages/services/src/runs.ts:2464`) | H | H | M | Store group membership and settle once. |
| 2 | Ranked transcript recall with source anchors | `persistence/sqlite/_schema_ddl.py:696`, `tools/session_search_tool.py:890` | **Shipped** inline substring and title search (`packages/services/src/sessions.ts:814`) | H | H | L | Authorize matches at query time and handle referenced blobs explicitly. |
| 3 | Slack streaming and stop | `plugins/platforms/slack/adapter.py:2521`, `gateway/slash_commands.py:449` | **Shipped** web streaming and cancellation, Slack thread posting (`apps/web/src/server/routes/runtime.ts:31`, `apps/web/src/server/trpc/runs-router.ts:24`, `packages/services/src/slack/room-out.ts:201`) | H | H | M | Reconcile reconnects and finalize once. |
| 4 | Structured child outcomes | `tools/delegate_task_tool.py:151` | **Absent** in start schema (`packages/services/src/runs.ts:3462`) | M | H | M | Keep text summaries and report validation errors. |
| 5 | Optional local Git worktrees | `agent/subagents/child_run.py:461`, `agent/subagents/child_run.py:862` | **Shipped** separate machine working directory (`apps/agentum/src/runs/executor.rs:117`) | M | M | M | Pin the base and retain edits for review. |
| 6 | Skill source discovery and update review | `hermes_cli/skills_hub.py:1118`, `hermes_cli/skills_hub.py:1686` | **Shipped** GitHub import and version approvals (`packages/services/src/skills-store.ts:2085`, `packages/services/src/skills-store.ts:1460`) | M | H | M | Record source revisions and preserve approval. |
| 7 | Transcript branching | `gateway/platforms/api_server.py:2747` | **Absent** in the session router (`apps/web/src/server/trpc/sessions-router.ts:8`) | M | H | L | Preserve source visibility and both conversation heads. |
| 8 | Channel-specific approval presentation | `gateway/platforms/base_exec_approval.py:127`, `gateway/platforms/base_exec_approval.py:164` | **Shipped** Slack interaction and web request endpoints (`apps/web/src/server/routes/slack.ts:59`, `apps/web/src/server/trpc/requests-router.ts:1`) | M | H | S | Use a protected details link when the surface cannot show the full action. |

## Things Agentum should NOT copy

- Profile-wide user memory files as a tenancy model. Hermes snapshots `USER.md` from the profile's memory directory. Agentum **ships** person-owned notes and requires authorization on workspace service reads. Direct profile sharing would erase that distinction (`tools/memory_tool_store.py:223`, `tools/memory_tool_store.py:304`, `packages/db/src/schema/memory.ts:51`, `CLAUDE.md:67`).
- Treating worktrees as capability isolation. Hermes worktrees separate checkout state. Agentum **ships** independent tool, secret and connector restrictions and reevaluates ancestor scope. A checkout should add file separation while those controls remain authoritative (`agent/subagents/child_run.py:461`, `packages/services/src/runs/access-scope.ts:23`, `packages/services/src/runs.ts:3462`).
- A resident WhatsApp linked-device bridge inside the Worker. Hermes' adapter uses a Node process and bridge session state. Agentum's Worker and Rust client split favors either a cloud callback or a deliberate machine-side integration (`plugins/platforms/whatsapp/adapter.py:1`, `plugins/platforms/whatsapp/adapter.py:71`, `CLAUDE.md:8`).
- Ending the source conversation as part of a fork, or copying its complete transcript across a visibility boundary. Hermes' API implements both source termination and transcript copy within its storage scope. Agentum **ships** private sessions and workspace authorization, so a fork should inherit source access and keep the original usable (`gateway/platforms/api_server.py:2761`, `packages/db/src/schema/sessions.ts:28`, `packages/services/src/sessions.ts:718`).
