# Parallel runs for one agent

Status: design, not built. Written 8 Dec 2026 on branch `parallel-runs` (base `13f06020`).

## Why

Today an agent runs one top-level run at a time. On 7 Dec 2026 in production, the CCAU "Admin Chief of Staff" agent got about 11 Slack mentions across 4 threads in 20 minutes. It is a cloud agent with `environment: linux-vm` and an attached computer. Each mention became a run, and each run waited behind the others. Runs take 5 to 11 minutes, so replies came 20 or more minutes late. A follow-up in the same thread steers the live run (HM.4). A mention in a different thread opens a new session, and that session queues behind every other session of the agent.

Goal: several runs of one agent at once, one per conversation, while each conversation stays in order.

## The owner's hypothesis, tested

The hypothesis: parallel runs do not need a VM per run. Claude Code runs many sessions in one machine and one file system without trouble. The real shared bottleneck is the browser, so each run gets its own X display and its own browser, and runs share the VM, its files and the library.

What the code says:

1. **The file system part holds.** Shared files are already the design in two places. `durable-vm.ts:14-23` names the VM by agent and says sessions of one agent share it. `vm-port.ts:126-135` and `vm-library-sync.ts:270-313` already make the library syncs of several sessions take turns through a lease. Memory writes are etag-checked and retried (`memory/service.ts:480-514`). The state that really breaks is small and listed in "What conflicts" below. None of it needs a VM per run.
2. **The browser part holds for the attached computer, with one large catch.** The computer's desktop is one Xvfb per machine (`apps/agentum/src/desktop.rs:387-423`), and every desktop op runs with that one `DISPLAY` (`desktop.rs:275`). A display per run is a small change in the client, because `Desktop` already carries its display number. The catch is the Chromium profile. The wrapper uses one profile per desktop (`packaging/desktop/chromium:8-12`), and that profile holds the logins. Chromium locks a profile to one process, so a browser per run means a profile per run. A fresh profile is logged out, and a copied one loses whatever logins the run itself makes. This is the riskiest part of the design. See "The browser profile".
3. **The cloud VM has no display at all.** The VM image installs headless Playwright Chromium only, for skills that render pages (`apps/web/container/Dockerfile`, Playwright block). Nothing under `apps/web/src/server/linux-vm/` starts Xvfb or a browser. Headless Chromium started by a command gets a fresh temporary profile each time, so parallel runs in the VM need no display work. The VM's real limits are its size, `standard-1` = 1/2 vCPU, 4 GiB and 8 GB disk (`vm-session.ts:12`; Cloudflare containers limits page), and one shared egress setting (below).
4. **The cloud "browser" tool is a third browser.** It is Cloudflare Browser Run, one session per agent: `browser_sessions.agent_id` is the primary key (`packages/db/src/schema/agents.ts:83-96`). Two runs would drive one page. It needs a key per session, not a display.

So the hypothesis holds, with two corrections. The hard part of the browser is the login state in the profile, not the display. And a display per run only applies to the attached computer, because the VM has none. I have not checked which browser the incident agent's runs actually used. Its config allows the computer desktop, Browser Run and headless Chromium in the VM, and staging should look at its run events before phase 2.

## How runs execute today

### The three claim queries

The one-run rule lives in three claim queries, and they differ.

| Runtime | Claim | Agent lane | Session lane | What holds a lane |
|---|---|---|---|---|
| Cloud (Pi, isolate or linux-vm) | `claimRun`, `packages/services/src/runs.ts:1601-1715` | yes | yes | `running` or `waiting` (`LIVE`, `runs.ts:266`) |
| Machine (Rust client) | `claimForMachine`, `packages/services/src/runs/machine-claim.ts:251-300` | yes | yes | `running`, or `waiting` with a lease. A run parked on a question holds neither lane (NV.4, `:265-271`) |
| Managed (Anthropic Managed Agents) | `claim`, `packages/services/src/managed/service.ts:415-478` | **no** | yes | `running` or `waiting` |

Each cloud and machine claim has two `notExists` clauses:

- **Sibling** (`runs.ts:1644-1667`, "One running run per agent; a waiting run still holds its agent"): no live run in the same session, and no live top-level run of the same agent.
- **Older** (`runs.ts:1668-1700`): no older `queued` or `offered` run in the same session, or of the same agent, that a pause does not hold. This makes runs start in creation order across all the agent's sessions.

`hasComputer` (`runs.ts:1610-1625`) is true when the agent has `computer_machine_id`, or is a cloud agent with `runtime_config.environment = 'linux-vm'`. For those agents the agent lane covers subagents too, and `subagentUnavailable` refuses to start subagents at all ("they share one computer", `runs.ts:~3605-3612`).

The brief says managed runs follow the same rule. They don't. The managed claim checks the session only (header `managed/service.ts:6-8`, clauses `:434-462`). Managed agents already run several sessions at once, and `managed.test.ts:1404` tests two concurrent sessions of one agent. A managed agent with an attached computer (`attachComputer` allows `cloud` and `managed`, `packages/services/src/machines.ts:969`) can therefore drive one desktop from two runs today. That is an existing bug, and phase 1 below fixes it.

Other code that assumes one live run per agent:

- `offerNextWaiting` (`runs.ts:3182-3233`): when a run ends, it offers the oldest waiting run of the agent and the oldest of the session. That is two runs at most.
- `offerAgainIfFree` (`runs.ts:3241-3256`): offers again only when the agent has no live run.
- `expireUnclaimedRuns` (`runs.ts:3352-3385`): spares a queued run while any run of its agent is live or ended within the window.
- The Rust client queues per agent. `offer` uses the agent id as the slot key, and `pump` starts nothing while that slot is busy (`apps/agentum/src/runs.rs:94-118`). Subagents get `subagent:<runId>` slots.

There is no unique index or trigger that enforces the rule in D1. `runs_agent_status_idx` is a plain index (`packages/db/src/schema/runs.ts:107`).

### Cloud, isolate (no VM)

- One `PiRun` Durable Object per session, addressed by `cloudRunnerName(sessionId)` (`apps/web/src/server/pi-run-port.ts:15-16`). The Pi transcript lives in that object's storage. Two sessions are two objects, so they don't share harness state.
- `PiRun` keeps "newest run" keys (`RUN_KEY`, `TASK_FOLDER_KEY`, `SKILLS_KEY`, `COMPUTER_KEY`, `NETWORK_KEY` and others, `pi-run.ts:116-142`). They are safe because the session lane allows one live run per session, and that lane stays.
- Files: Pi's file tools act on the library (R2 plus D1) through `createLibraryEnv`, with cwd `/library/agents/<slug>` (`pi-run.ts:793-815`). The agent home is per agent. The task folder `agents/<slug>/tasks/<runId>` is per run (`packages/db/src/shared.ts:281`), and since `13f06020` input files are copied to `<task folder>/inputs/`.
- Pi's `write` is an unconditional `writeFile` (`library-env/library-env.ts:807-815`), so the last writer wins. `appendTo` is etag-checked and retried.

### Cloud, linux-vm

- The VM is a Cloudflare Sandbox container in the `VmSession` Durable Object, named by **agent id** (`durable-vm.ts:14-23`, `vm-session.ts:38-50`). Every session of the agent reaches the same VM and disk. Pi still runs in the per-session `PiRun`. The VM only runs commands and holds files.
- Layout (`vm-port.ts:13-32`):
  - `/workspace/home`: per agent. It is the default cwd and the only folder that is snapshotted.
  - `/workspace/skills`: per agent. Each run stages into `skills.<runId>` and swaps it in by rename (`vm-workdir.ts:78-112`), which is already written for concurrent sessions.
  - `/workspace/input`: per agent. Input files land here by name (`vm-workdir.ts:122-140`). Names are made unique within one message only.
  - `/library` plus `/library.manifest.json`: one working copy and one manifest per VM. Syncs take turns through `lockLibrary` (`vm-core.ts:721-742`; `withLibraryLock`, `vm-library-sync.ts:278-313`). Conflicts become `<path>.conflict-<runId>` copies (W.7).
- Calls into the VM interleave. `inTurn` serialises only start, checkpoint and sleep (`vm-core.ts:288-293, 450-470`), so two runs' commands run at the same time already.
- State held once per VM:
  - `RUN_KEY`: the run a restore or idle snapshot is reported on (`vm-core.ts:47-48, 744-745`). Cosmetic.
  - `EGRESS_KEY`: the one egress setting (`vm-core.ts:58-59, 586-591`). It is the run that last called `setEgress`. `PiRun.#routeVmEgress` says so (`pi-run.ts:1004-1029`). See "Egress".
  - The library lease.
- Snapshots: `checkpoint` at each run's end (`pi-run.ts:1035`, `vm-core.ts:689-712`), and an idle snapshot after `LINUX_VM_IDLE_SECONDS` (default 180 s, `vm-session.ts:11`).

### The attached computer

- A machine enrolled with the computer role runs one desktop per instance. `Desktop::launch` starts Xvfb on `:<n>`, where `n` is the configured display, 90 or the first free number from 90 up (`apps/agentum/src/instance.rs:668-690`). It also starts openbox, a D-Bus session, tint2 and xterm (`desktop.rs:434-511`). A supervisor restarts dead children (`desktop.rs:512-587`).
- Chromium: the wrapper `packaging/desktop/chromium` uses `<desktop dir>/chromium-profile` with `--password-store=basic`. That is one profile per machine, and it keeps logins across sessions and restarts. Agents start Chromium themselves through `exec` or the desktop. There is no CDP port, VNC or noVNC anywhere.
- Cloud runs reach the computer through the `MachineRelay` Durable Object, one per machine. The MCP computer tools (`apps/web/src/server/mcp/computer-ports.ts:168-490`) call `relay.computerExec`, `desktopInput`, `desktopScreenshot`, `desktopApp` and file ops. Pi gets `desktop_screenshot` and `request_human_takeover` (`pi-run-computer.ts`). People watch through `/api/machines/:id/desktop/stream` (`routes/desktop.ts`), fed by `viewer-hub.ts`.
- Desktop lease (`apps/web/src/server/computer-relay-core.ts:74-270`): one lease per machine. Its holder is `{kind: "agent", agentId}` or `{kind: "human", userId}`. `holdsControl` compares agent ids only (`:168-178`), so two runs of one agent both "hold" it. Agent hold idle timeout: 10 min (`AGENT_LEASE_IDLE_MS`, `:79`).
- Computer frames carry no run id (`packages/protocol/src/computer.ts:129-137, 285-300`). The client's `exec` runs up to `max_concurrent` (default 4) commands in the machine-wide work folder (`computer.rs:105-192`).
- One agent per computer: `agents_computer_machine_unique` (`agents.ts:77-79`).

### Machine runtime (Rust client runs Claude Code)

- Claude Code is started per run with stream-json, `--setting-sources=project` and `--strict-mcp-config` (`apps/agentum/src/claude.rs:342-436`). It resumes with `--resume <runtimeRef>` when the session last ran on this machine.
- Working folder per agent: `<work_root>/<workspace>/<agent>/work` for top-level runs, and `.../subagents/<session>/work` for subagents (`runs/executor.rs:117-126`).
- At each start it deletes and recreates `.claude`, `inbox` and `tmp`, removes `.mcp.json` and purges private memory files (`executor.rs:129-135`). A second concurrent run would wipe the first run's inbox, tmp and skills.
- Library copy `<work>/library` with `<work>/library.manifest.json`, read when `Sync` is made and written back (`library.rs:243, 299-322`). Two runs syncing one copy would lose manifest updates.
- Secrets, the env allowlist, masking and the run token are per run already (`claude.rs:358-430`, `machine-claim.ts:322-372`).
- No machine-runtime agent has a display.

### Managed runtime

- One `ManagedPoller` Durable Object per run (`managed/runtime.ts:33-47`). One Anthropic session and its sandbox per Agentum session (`managed_sessions`, `packages/db/src/schema/managed.ts:99-118`). One Anthropic agent per Agentum agent, and one environment per workspace.
- The library is copied in at start and pushed at the end, with conflict copies (`managed/library-transfer.ts`).
- Already parallel across sessions, as above.

### Per agent or per run, today

| State | Cloud isolate | Cloud linux-vm | Computer | Machine | Managed |
|---|---|---|---|---|---|
| Harness and transcript | per session (PiRun) | per session (PiRun) | n/a | per session (Claude `--resume`), stored under the agent's shared cwd | per session |
| Working folder | library home, per agent | `/workspace/home`, per agent | machine-wide `policy.work` | `work/`, per agent | sandbox, per session |
| Task folder `agents/<slug>/tasks/<runId>` | per run | per run | n/a | per run (library-live clients) | per run |
| Input files | per run (task folder) | `/workspace/input`, **per agent** | n/a | `inbox/`, **per agent, wiped at start** | per session |
| Skills | per session | `/workspace/skills`, per agent, swapped atomically | n/a | `.claude/skills`, **per agent, wiped at start** | per Anthropic agent |
| Library copy and manifest | none (live) | per agent, with a lease | n/a | per agent, **no lock** | per session |
| Snapshot | none | home, per agent | n/a | none | n/a |
| Display and browser | Browser Run, **per agent** | headless Chromium per command, plus Browser Run, **per agent** | **one Xvfb and one profile per machine** | none | none |
| Memory writes | etag plus retry | same | n/a | same | same |
| Run token, secrets, masking | per run | per run | n/a | per run | per session token |
| Proxy egress | per script call (`SecretsOutbound` props) | **one per VM, last setter wins** | n/a | per run | per session |

## What conflicts, and the minimal fix for each

### 1. The desktop of the attached computer

There are two steps. The first ships without a client release.

**Phase 1: the desktop lease is held per run, so runs take turns on the desktop.** Everything else runs in parallel.

- The lease holder becomes `{kind: "agent", agentId, runId}`, and `holdsControl` compares `runId` (`computer-relay-core.ts:168-178`). `computer-ports.ts` already has `principal.runId` (`:207`), so it passes it down.
- An op from another run of the same agent gets `AGENT_BUSY_MESSAGE` with the wording "Another task of this agent is using the desktop. Try again in a minute." The tool result tells the model to wait and retry.
- The lease ends when its run ends. `completeRun` and the reaper call a new `relay.releaseDesktop(machineId, runId)`. The idle backstop drops from 10 min to 2 min for agent holds. That idle timeout is open question 3.
- `exec` stays outside the lease, as today: `decideForAgent` sends any non-desktop op without checking the agent hold (`computer-relay-core.ts:189-228`). Commands of two runs run side by side in the machine's work folder. They also inherit the desktop's `DISPLAY` (`computer/runner.rs:189`), so a command can open Chromium on the shared desktop around the lease. Phase 1 accepts that gap. The computer tool descriptions tell the agent to use the desktop ops for anything on screen. Phase 2 closes it by giving `exec` the run's own display.

This fixes the managed bug above, and it may be enough for the incident, if most Slack mentions need no browser. Measure that on staging before phase 2 (rollout step 3).

**Phase 2: one display and one browser per run, in the Rust client.**

- **Allocation.** A `DesktopPool` holds the base desktop (today's display, for people and the logged-in profile) and up to `run_displays` run desktops. A run desktop is made on the first desktop op that names a run id, not at claim, because most runs never touch the desktop. Its display number is the first free one from `base + 10` (for example `:100`, `:101`), using the same lock-file checks as `instance::free_display` (`instance.rs:668-690`).
- **Processes.** Each run desktop runs Xvfb at 1280x800x24 with its own Xauthority cookie, plus openbox. No tint2 and no xterm. Its state goes in `<state>/desktop/runs/<runId>/`: `Xauthority`, `chromium-profile/` and `pids.json`.
- **Ports.** None. The client drives the desktop with xdotool and screenshots through `DISPLAY`, and nothing uses CDP. If CDP is added later, the port is `9222 + (display - 100)`, bound to loopback.
- **Profile.** See the next section.
- **Protocol.** Every desktop op and `exec` request gets an optional `run_id` (`packages/protocol/src/computer.ts`; `apps/agentum/src/wire.rs`). The client routes an op with a `run_id` to that run's desktop, and gives `exec` that desktop's `DISPLAY` and `XAUTHORITY`. The computer hello gets a capability `run_displays: number` (0 or absent means phase 1 behaviour). The server sends `run_id` only to clients that announce it.
- **Lease.** Phase 2 needs no agent lease. A run holds its own desktop. A human takeover holds that one run's desktop, so the lease is keyed by display.
- **Viewer.** `/api/machines/:id/desktop/stream?run=<runId>` streams that run's display. Without `run`, it streams the base desktop. The takeover card in the Now panel links to the run's stream.
- **Cleanup.**
  - The relay sends `{op: "run_ended", run_id}` when a run reaches a final state. The client sends TERM, then KILL after 5 s, and deletes the folder.
  - Backstop: a run desktop with no op for 15 min is stopped.
  - At startup the client sweeps `<state>/desktop/runs/*`. It kills recorded pids whose start time still matches, which is the same check as `computer/runner.rs:103-121`, then deletes the folders.
- **Crash handling.** Children get `PR_SET_PDEATHSIG` as today (`desktop.rs:336-343`). The supervisor restarts a dead Xvfb or openbox of a run desktop with the same backoff. When the client restarts, the sweep runs and the next op makes a new run desktop. The run sees a fresh, empty desktop, and the tool result says so.
- **Cap.** `run_displays` defaults to 3. It is set at enrol and in the service config, and capped at 6. When the pool is full, an op returns `desktop_busy`: "All 3 run desktops are in use. Try again shortly." The cap is the owner's machine budget. Chromium takes very roughly 300 MB to 1 GB per instance. That number is not measured here, and staging should measure it.

### 2. The browser profile (the riskiest part)

Chromium locks a user data dir to one process, so two browsers cannot share the logged-in profile. The options:

| Option | Logins at start | Logins made during the run | Risk |
|---|---|---|---|
| A. Copy the base profile into the run desktop at first use, and throw it away at the end | yes | lost | The copy must not run while a browser writes the base profile. With `--password-store=basic` the cookie key is the same, so a copy can be read. |
| B. Copy at start, copy cookies and Login Data back at the end | yes | kept, last run to end wins | Two runs that both refresh a session token overwrite each other. A torn SQLite copy if not done carefully. |
| C. A fresh empty profile per run | no | lost | Every site needs a login: useless for this agent. |
| D. One browser, a window per run, one display | yes | kept | Screenshots and input cross runs. Rejected. |

Proposal: **A, plus an explicit promote.**

- The base profile belongs to the base desktop. People log in there through a takeover of the base desktop, as they do today.
- A run desktop starts with a copy of the base profile. The client copies only while no Chromium has the base profile open; it checks with `pgrep` on `--user-data-dir`, as the wrapper does. It leaves out `Singleton*`, `Cache`, `Code Cache` and `GPUCache`.
- When a person logs in during a run takeover, the takeover end asks "Keep this login for future tasks?". Yes copies `Cookies`, `Login Data` and `Local Storage` back into the base profile, with the base browser closed.
- Session cookies that a site refreshes during a run are lost when the run ends. Sites with short sessions will ask for logins more often. This must be tested on staging with the real CCAU sites before phase 2 ships to production. If it fails, the fallback is phase 1, where the base desktop and profile are shared and runs take turns.

### 3. Browser Run (cloud browser tool)

`browser_sessions` is keyed by `agent_id`, so two runs drive one page. Key it by session instead:

- Primary key `(agent_id, session_id)`.
- Migration: recreate the table, then copy existing rows with the session of each agent's newest run, or drop them, since a stale row is normal (`agents.ts:83-86`).
- `packages/services/src/browser/service.ts` looks the row up by the run's session.

Browser Run allows 200 concurrent browsers per account on Workers Paid (Cloudflare limits page, Aug 2026). A cap of 4 runs per agent fits under that.

### 4. Working folders

The owner's Claude Code model holds. Runs share the agent's home folder and see each other's files, as two Claude Code sessions in one repo do. Only the per-run scratch must split.

- **Cloud linux-vm:**
  - Input files go to `/workspace/input/<runId>/` (`vm-workdir.ts:122-140`). The message note names that folder.
  - Commands get `TMPDIR=/workspace/tmp/<runId>`, which is removed at run end.
  - Home stays shared.
- **Machine:**
  - `inbox/<runId>/` and `tmp/<runId>/`. A run removes its own folders at its end, and the start step removes only folders of runs that are no longer live, which the claim response can list.
  - `.claude/skills` is written by staging plus rename, like the VM.
  - `.mcp.json` removal stays.
  - Claude Code's own session store is per cwd and handles several sessions, which is the owner's point.
- **Isolate:** nothing to change. The task folder is per run already.

### 5. The library copy and the snapshot with two writers

- **VM:** no change. The lease (`withLibraryLock`) already serialises syncs, W.7 makes conflict copies, and the manifest is per working copy. W.7's log notes that the lease was never contended live (`docs/tasks/W.7-library-sync-vm.md`, log 2026-10-18). Add a contended test (below).
- **VM snapshot:** `checkpoint` at one run's end snapshots home while another run may be writing. The snapshot is best effort today and is taken again at idle, so a torn file in one snapshot is fixed by the next. Note it in the prompt as "other tasks of yours may be writing here". There is a cost: `checkpoint` runs inside `inTurn`, and every VM call first awaits `inTurn(start)` (`vm-core.ts:450-458`), so each run-end snapshot pauses the other runs' VM calls for as long as it takes. The `ms` on `workspace.snapshot` events measures it. If it is long, PR.5 lets calls on a running, prepared VM skip the turn.
- **Machine:** add a per-agent async mutex in the client around every sync in and out. Read the manifest inside the lock, not once in `Sync::new`. That is the same rule as the VM lease, inside one process. With it, the `library_changed` fan-out to every active slot (`runs.rs:318-328`) is harmless.
- **Isolate:** Pi's `write` is last-writer-wins. That is the same as two people editing one file, and the task folders keep most writes apart. No change in this spec. Making Pi's `edit` send the etag is a separate fix.

### 6. Memory

No change. Runs can't write under `agents/<slug>/memory/` with file tools (`library.ts:166-172`). The memory service writes with etags and retries 3 times (`memory/service.ts:480-514`). A run sees memory as it was at launch, so parallel runs don't see each other's new notes until their next run. That is acceptable, and it says so in the prompt line above.

### 7. Egress in the VM: keep scoped runs serial

The VM has one egress setting. `setEgress` intercepts the proxied hosts with `SecretsOutbound` props for one run (`vm-session.ts:96-104`). `proxyFor` filters secrets by that run's access scope through `effectiveRunScope` (`secrets.ts:707-733`, `runs/access-scope.ts:24`). With two live runs of different scopes, one run's requests carry the other run's scope, and the audit names the wrong run. That could fail closed or fail open.

Today only subagent runs get an access scope (`runs.ts:1251`), and subagents are refused on linux-vm agents, so this rule changes nothing for Slack mentions. It guards the day subagents are allowed there.

Minimal rule: on a linux-vm agent, a run with an access scope (`runs.access_scope` not null on it or an ancestor) never shares the VM. It starts only when no other agent-lane run is live, and no other run starts while it is live. Runs without a scope all resolve to the same agent grants, so sharing the egress is safe for them. The only wrong part left is the audit's run id, which is open question 5.

The claim rule reads the column, so it also covers any later writer of `access_scope`.

### 8. VM size

Four runs share 1/2 vCPU and 4 GiB on `standard-1`. `instance` is a `container.start()` argument (`vm-session.ts:67-72`), so it can come from the agent. Proposal: an agent with a limit above 1 starts its VM as `standard-2` (1 vCPU, 6 GiB). That only takes effect on the next cold start of the VM. See open question 4.

## The scheduling change

### The field

- New column `agents.live_run_limit INTEGER NOT NULL DEFAULT 1`, plus migration `00xx_live_run_limit.sql`.
- Allowed values: 1 to `MAX_LIVE_RUN_LIMIT = 4`, in `packages/db/src/shared.ts` next to `MAX_LIVE_SUBAGENTS`.
- Why 4: the VM size, the spend overshoot below, and the computer cap of 3 run desktops plus the base desktop. Raise it once staging numbers are in.
- With the default of 1, every claim decides exactly as today (the reduction is proved below, and a test checks it).
- The managed claim does not read the field in this spec. Managed agents stay as they are today, parallel by session. Open question 1.

Validation in `agents.update` (`packages/services/src/agents.ts:954`), with the reason shown to the user:

- Machine runtime: a value above 1 needs a client that announces `X-Daemon-Features: parallel-runs`.
- An attached computer: allowed in phase 1, since runs take turns on the desktop.
- `attachComputer` (`machines.ts:969`) and changing the runtime keep the value and re-run these checks.

### The claim conditions

Below, `R` is the run being claimed, `A` its agent, and `lane(x)` means `x.agent_id = R.agent_id AND (x.subagent_level = 0 AND R.subagent_level = 0 OR hasComputer)`, which is today's agent-lane predicate. `LIVE_FOR_RUNTIME` is `status IN ('running','waiting')` for cloud. For machine it is `status = 'running' OR (status = 'waiting' AND lease_until IS NOT NULL)`, unchanged.

Cloud `claimRun` and `claimForMachine` become:

```sql
UPDATE runs SET status='running', ... WHERE id = :R
  AND status IN ('queued','offered') AND pending_files IS NULL AND notHeldByPause(R)
  -- 1. session lane: unchanged
  AND NOT EXISTS (SELECT 1 FROM runs s WHERE s.session_id = R.session_id AND LIVE_FOR_RUNTIME(s))
  AND NOT EXISTS (SELECT 1 FROM runs o WHERE o.session_id = R.session_id
                  AND o.status IN ('queued','offered') AND notHeldByPause(o)
                  AND (o.created_at, o.id) < (R.created_at, R.id))
  -- 2. agent lane: a count against the limit, replacing the agent half of both notExists
  AND ( NOT lane_applies(R)            -- a subagent of an agent without a computer: no agent lane, as today
        OR
        (SELECT count(*) FROM runs l WHERE lane(l) AND LIVE_FOR_RUNTIME(l))
      + (SELECT count(DISTINCT o.session_id) FROM runs o
          WHERE lane(o) AND o.status IN ('queued','offered') AND notHeldByPause(o)
            AND o.session_id <> R.session_id
            AND (o.created_at, o.id) < (R.created_at, R.id)
            AND NOT EXISTS (SELECT 1 FROM runs b WHERE b.session_id = o.session_id AND LIVE_FOR_RUNTIME(b))
            AND NOT heldByRoutine(o))      -- a routine fire that part 4 holds back takes no slot
      < (SELECT live_run_limit FROM agents WHERE id = R.agent_id) )
  -- 3. a scoped run on a linux-vm agent runs alone (cloud claim only)
  AND NOT ( isLinuxVm(A) AND EXISTS (SELECT 1 FROM runs l WHERE lane(l) AND LIVE_FOR_RUNTIME(l)
                                     AND (l.access_scope IS NOT NULL OR R.access_scope IS NOT NULL)) )
  -- 4. a routine never overlaps itself
  AND NOT heldByRoutine(R)

-- heldByRoutine(x): x was started by a routine or dream trigger, and another run of that trigger is live
--   x.actor_kind = 'trigger'
--   AND EXISTS (SELECT 1 FROM triggers g WHERE g.id = x.actor_id AND g.kind IN ('routine','dream'))
--   AND EXISTS (SELECT 1 FROM runs t WHERE t.actor_kind = 'trigger' AND t.actor_id = x.actor_id
--               AND t.id <> x.id AND LIVE_FOR_RUNTIME(t))
```

What each part does:

- **Part 1** keeps one live run per session and FIFO inside a session. A same-thread Slack follow-up still steers a cloud run (`steerSessionRun`, `runs.ts:2809-2850`) or queues behind it on other runtimes, as HM.4 decided.
- **Part 2** counts live runs plus the queued runs ahead of `R` that could start now. "Could start now" means the run is in another session, that session has no live run, and no pause holds it. Each such session counts once. Older runs whose own session is busy don't block `R`, which removes the head-of-line blocking that caused the incident. A run waiting on pending Slack files still counts as ahead, as today. Files land in seconds.
- **Part 3** is the egress rule. A queued scoped run counts as ahead, so younger runs keep their place behind it and it gets its turn when the lane drains to zero. That is slower, but scoped runs on VM agents can't occur yet (section 7).
- **Part 4** is new. A routine whose fire is still running doesn't start a second copy. `routines.ts:575-603` starts each fire in a new session, so without part 4 a slow routine on a parallel agent would overlap itself. It applies to `routine` and `dream` triggers only (`packages/db/src/schema/triggers.ts:18-48`). HTTP triggers also start runs with actor kind `trigger` (`triggers.ts:643-662`), and they stay parallel, because a webhook may fire many times for separate items. Held routine fires don't count as ahead, so three queued fires of one routine can't block a Slack mention. Check that `runs.actor_kind` is `trigger` for routine runs; the routine passes a `trigger` principal (`routines.ts:575-580`) and `startRun` copies the actor kind (`runs.ts:1255`), but I did not run it.

Reduction at limit 1: part 2 needs `live = 0 AND ahead = 0`. With no live lane run, no session of a lane run has a live run, so the session exclusion inside `ahead` is empty. `count(DISTINCT ...) = 0` is the same as `NOT EXISTS`. The `o.session_id <> R.session_id` rows are covered by part 1. Part 3 only blocks when a lane run is live, and at limit 1 part 2 already blocks then. Part 4 is the same: a trigger belongs to one agent, so a live run of the same trigger is a live lane run of this agent, which part 2 already counts. So at limit 1 the whole condition equals today's. `runs-parallel.test.ts` checks this against the old query.

The proof assumes a session holds runs of one agent. `sessions.agent_id` (`packages/db/src/schema/sessions.ts:20`) makes that true. The oracle test still includes subagent sessions and a team-room session.

D1 runs a single `UPDATE` as one write, so the count and the update can't race (the same property the current `notExists` relies on).

`hasComputer` stays as the definition of `lane` for subagents. On computer and VM agents, subagents count toward the limit. `subagentUnavailable` (`runs.ts:~3605`) still refuses subagents on those agents in this spec. Lifting it is a follow-up once phase 2 lands.

### Code that must change with the claim

- `offerNextWaiting` (`runs.ts:3182`): offer up to `limit - live` session heads, oldest first, plus the session's own head. Today it offers one agent head.
- `offerAgainIfFree` (`runs.ts:3241`): "free" means the agent's live lane count is below the limit, or the session has no live run.
- `expireUnclaimedRuns` (`runs.ts:3352`): leave as is. It spares more runs than needed when the agent is below its limit, which only delays the expiry of a run that is stuck for another reason.
- The Rust client (`runs.rs:94-118`): the offer frame gets `slots` (the agent's limit). The client runs up to `slots` top-level runs per agent. An older client ignores the field and stays serial, which is safe.
- `subject.ts:46-67` ("That agent is busy with a run that is waiting on this one"): refuse only when the target agent is at its limit.

### What stays the same

- Subagent cap: `MAX_LIVE_SUBAGENTS = 5` per parent run (`shared.ts:101`, `runs.ts:1157-1183`). An agent at limit 4 could have 20 live subagents. Accept that for now. A per-agent subagent cap is open question 6.
- Pause holds: `notHeldByPause` stays in every clause. `refuseIfPaused` and `refuseIfWorkspaceOver` stay at start (`runs.ts:862-898`).
- Lease reaping: per run (`runs.ts:3471-3512`). No change.
- Spend caps are checked at the end of a run only (`enforceCap`, `spend.ts:294`). With N parallel runs, an agent can overshoot its weekly cap by up to N runs' cost instead of one. This spec accepts that and says it in the setting's help text. A mid-run check is open question 2.

## Slack, Stop, Needs you and the desk

Already per run or per session, so no change is needed:

- Slack thread status and the Stop button are stored on the run (`runs.slack_status_*`, `runs.slack_stop_message`; `slack/status.ts`, `slack/run-stop.ts`). Each thread gets its own status line and its own Stop.
- Steer or queue is decided by session (`runningRunOf(session)`, `runs.ts:2783-2800`; Slack passes `steer`, `slack.ts:586-596`).
- Run tokens, guest access and the library audience are per run.
- Desk lanes, the rail's working list, the agents table and the map list runs, so they show more rows.
- "is thinking…" goes up as soon as the Slack event arrives (`slack.ts:597-603`), even while the run is queued. Parallel runs make that more often true. No queue notice exists, and this spec adds none.

Needs a change:

- **Roster card** (`packages/services/src/roster.ts`):
  - `runFacts` (`:79`) keeps one running, one waiting and one starting run per agent. Change it to keep counts.
  - `activityFor` (`:189`) checks the newest run's `failed` or `interrupted` status before checking for active runs. Put active first.
  - The status line reads "Working on 3 tasks" with the newest title, and "Waiting on you (2)" when two runs wait.
- **Agent room Now panel**: `activeRun` (`components/agent/room/now/now-logic.ts:34`) picks one run, and `use-now.ts` loads one. Show a row per live run, with its step, takeover card and a link to its own desktop stream in phase 2.
- **Profile header**: `waitingRunOf` (`agent-profile.ts:241`, `.limit(1)`) shows one waiting run. Show the count and link the oldest.
- **Needs you**: each waiting run is already its own item through `desk.railSources`. No change. Check that two takeover requests of one agent show as two items.
- **Move-agent guard** (`agents.ts:1108-1124`, `assertNoLiveRun`): names one run. Name the count.

## What stays serial, and why

- **One session, one live run.** A Pi conversation takes one turn at a time, and `PiRun`'s "newest run" keys assume it (`pi-run.ts:116-142`). The same goes for a Claude Code `--resume` session and an Anthropic session.
- **A scoped run on a linux-vm agent.** The VM has one egress setting (section 7).
- **The base desktop and its profile.** One person or one run at a time, as today. In phase 1 that is every desktop use. In phase 2 it is only the base desktop and promoting logins.
- **VM start, checkpoint and idle sleep** (`inTurn`, `vm-core.ts:288`). They are short and already serialised.
- **Library syncs of one working copy.** They take turns through the lease (VM) or the new mutex (machine).
- **Routines against themselves** (part 4).
- **Subagents of computer and VM agents.** They stay refused for now.

## Migration and rollout

1. **Migration:** add `agents.live_run_limit` with default 1, and rebuild `browser_sessions` with its new key. Neither touches `events`, so the trigger rules in CLAUDE.md don't apply. Run `bun run generate` and commit `migrations/meta/`.
2. **Ship with every agent at 1.** Nothing changes in behaviour. Deploy to staging, then production.
3. **Staging:**
   - Make a staging copy of the CCAU agent: cloud, linux-vm, a computer on a staging machine, and a Slack app.
   - Set its limit to 3.
   - Send 4 mentions in 4 threads, plus a follow-up in one thread. Check that 3 start at once, the fourth starts when one ends, and the follow-up steers.
   - Record how many of the runs touch the desktop. That decides whether phase 2 is needed.
   - Measure VM CPU and memory with `standard-1` and `standard-2`.
4. **Production:** turn the limit on for the CCAU agent only, through the agent's settings. There is no global flag, because the field is the flag. Watch for a week: Slack reply latency, `library.conflict` events, desktop busy errors and spend.
5. **Phase 2:** release the client with `run_displays`, enable it on the CCAU computer, and test the profile copy against the real sites before it handles live work.

## Tests

| File | What it checks |
|---|---|
| `packages/services/src/runs-parallel.test.ts` (new) | For a table of states, the new claim at limit 1 decides like a copy of today's query kept in the test as an oracle. Limit 3: 3 sessions start, the 4th waits and starts when one ends. A queued follow-up in a busy session doesn't block another session. Pause holds. A waiting cloud run holds a slot. A scoped run on a linux-vm agent runs alone. A routine never overlaps itself. Subagents of a computer agent count toward the limit. |
| `packages/services/src/runs/machine-claim.test.ts` | The same, for the machine claim, including that a lease-less waiting run frees its slot (NV.4). |
| `packages/services/src/runs.test.ts` | `offerNextWaiting` offers up to the free slots. `offerAgainIfFree` fires below the limit. |
| `packages/services/src/agents.test.ts` | `live_run_limit` validation: range, the machine client feature, `attachComputer` re-check. |
| `packages/services/src/routines.test.ts` | Two fires of a slow routine on a limit-3 agent: the second waits. |
| `packages/services/src/runs/subject.test.ts` | The busy-ancestor refusal only applies at the limit. |
| `packages/services/src/roster.test.ts` | Counts. Active before failed. |
| `apps/web/src/components/agent/room/now/now-logic.test.ts` | Several live runs listed. |
| `apps/web/src/server/computer-relay-core.test.ts` | The lease is per run. A second run of the same agent gets busy. Run end releases. Idle backstop. |
| `packages/services/src/browser/service.test.ts` | Two sessions of one agent get two Browser Run sessions. |
| `apps/web/src/server/linux-vm/vm-workdir.test.ts` | Input files of two runs with the same name don't collide. |
| `apps/web/src/server/linux-vm/vm-library-sync.test.ts` | Two syncs contend for the lease. The second waits, then reads the manifest the first wrote. |
| `apps/agentum/src/runs/tests.rs` | `slots` = 2 runs two runs of one agent at once. No `slots` stays serial. Per-run `inbox` and `tmp` survive another run's start. |
| `apps/agentum/src/library.rs` tests | Two syncs of one copy under the mutex lose no manifest entry. |
| `apps/agentum/src/desktop.rs` tests (phase 2) | The pool allocates `:100` and `:101`, refuses past the cap, cleans up on `run_ended`, and the startup sweep kills stale pids. Profile copy leaves out lock and cache files. |

## Task breakdown

Each task is sized for one dispatcher round in this repo (S, M, L as in `docs/tasks/`). The order is the dependency order. 3, 4 and 5 can run in parallel after 1.

| Id | Title | Size | Depends on |
|---|---|---|---|
| PR.1 | `agents.live_run_limit`, the cloud and machine claim conditions, `offerNextWaiting`, `offerAgainIfFree`, the scoped-VM and routine rules, `runs-parallel.test.ts` with the limit-1 oracle | L | |
| PR.2 | The setting: `agents.update` validation, tRPC, MCP `update_agent` (`packages/mcp/src/tools/admin.ts`), the agent settings field with the spend warning, and the `subject.ts` refusal | M | PR.1 |
| PR.3 | Desktop lease per run in `computer-relay-core.ts`, release at run end, 2-min idle backstop. Fixes managed agents with a computer today | M | |
| PR.4 | Browser Run session per session: table rebuild and service lookup | M | |
| PR.5 | VM per-run input folder and `TMPDIR`, the prompt line about other tasks, the contended lease test | S | |
| PR.6 | Roster card, Now panel, profile header and move guard for several live runs | M | PR.1 |
| PR.7 | Rust client: `slots` per agent, `parallel-runs` feature header, per-run `inbox` and `tmp`, staged skills, library sync mutex | L | PR.1 |
| PR.8 | Staging trial with the CCAU copy (rollout step 3), and the go or no-go for phase 2 | S | PR.1-PR.6 |
| PR.9 | Rust client phase 2: `DesktopPool`, `run_id` on computer frames, `run_displays` capability, profile copy and promote, per-run viewer stream | L | PR.3, PR.8 |
| PR.10 | VM instance size from the agent's limit | S | PR.8 |

## Open questions and risks

1. **Managed agents.** Apply `live_run_limit` to the managed claim too? Then the default would have to be "no limit" for managed agents, or the migration would serialise them. This spec leaves managed alone, and PR.3 fixes the one real hazard (a shared desktop).
2. **Spend overshoot.** Up to N runs past the weekly cap. Is that acceptable at N = 4, or does PR.1 need a mid-run spend check?
3. **The desktop idle backstop in phase 1.** At 2 minutes, a run that pauses to think may lose the desktop between two clicks. At 10 minutes, one run can block the others for 10 minutes. Staging decides.
4. **VM size.** Is `standard-2` enough for 3 or 4 runs that each run Playwright Chromium? Cost goes up for every awake minute.
5. **Egress audit.** Unscoped runs share the egress, so credential audits name the last run that set it, not the run that made the request. Per-request attribution would need a per-run proxy inside the VM. Out of scope.
6. **Subagents.** An agent at limit 4 can have 20 live subagents. Add a per-agent cap?
7. **Profile freshness (risk).** Option A drops cookies a site refreshes during a run. Sites with short sessions may log the agent out more often. This is the assumption most likely to fail.
8. **Cloud waiting runs hold a slot.** A cloud run parked on a question keeps its slot, unlike the machine runtime after NV.4. Do the same for cloud? Not in this spec, because it changes behaviour at limit 1.
9. **Prompt effects.** Two runs that edit the same file in home don't know about each other. The prompt line helps. Whether models handle it well is unproven.
10. **Snapshot stalls.** Each run-end checkpoint pauses every other run's VM calls (section 5). With 3 or 4 runs, that happens often.
11. **Unverified here:** whether Pi's `edit` sends an etag, Chromium memory per instance, and which browser the incident agent used. Citations I took from code surveys and did not re-read myself: the memory service and `library-env`, `desktop.rs` and `claude.rs` beyond the lines quoted, `roster.ts`, the Now panel and the Slack status files. Re-check those line numbers when a task starts.
