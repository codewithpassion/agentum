# Parallel runs for one agent

Status: design, not built. Written 8 Dec 2026 on branch `parallel-runs` (base `13f06020`). Revised the same day after two reviews (`gpt-6.2-sol`, `gemini-4-neon`). The review notes at the end list what changed and which points I did not take.

## Why

Today a cloud agent runs one top-level run at a time. On 7 Dec 2026 in production, the CCAU "Admin Chief of Staff" agent got about 11 Slack mentions across 4 threads in 20 minutes. It is a cloud agent with `environment: linux-vm` and an attached computer. Each mention became a run, and each run waited behind the others. Runs take 5 to 11 minutes, so replies came 20 or more minutes late. A follow-up in the same thread steers the live run (HM.4). A mention in a different thread opens a new session, and that session queues behind every other session of the agent.

Goal: several runs of one agent at once, one per conversation, while each conversation stays in order.

## Scope of the first version

In:

- Cloud agents only, isolate and linux-vm, behind a per-agent limit that defaults to 1.
- A claim that is exactly today's at limit 1, and a defined admission order above 1.
- Refill: queued runs start as soon as a slot frees, not at the 60 s sweep.
- Per-run scratch in the shared VM, and runs that need their own egress run alone.
- Routines that don't overlap themselves.
- A desktop lease per run on the attached computer, so runs take turns on the desktop.
- Several agents may share one computer, with the same lease.
- The roster, Now panel and settings field for several live runs.

Out, and recorded under "Deferred" with the reviewers' requirements:

- Machine runtime (Rust client). `agents.update` refuses a limit above 1 for `runtime = 'machine'`.
- Managed runtime. Its session-only claim stays as it is.
- A display and a browser profile per run on the computer (old phase 2).
- Browser Run sessions per conversation.

## The owner's hypothesis, tested

The hypothesis: parallel runs do not need a VM per run. Claude Code runs many sessions in one machine and one file system without trouble. The shared bottleneck is the browser, so each run gets its own X display and browser, and runs share the VM, its files and the library.

What the code says:

1. **Sharing the file system holds, with per-run scratch.** `durable-vm.ts:14-23` names the VM by agent, and its comment already says sessions of one agent share it. The library sync lease (`vm-core.ts:721-742`, `withLibraryLock` in `vm-library-sync.ts:278-313`) was written for several sessions. Memory writes are etag-checked and retried (`memory/service.ts:480-514`, from a code survey). What breaks is a short list of shared paths and one shared egress setting (section 4 and 5 below).
2. **The cloud VM has no display.** The image installs headless Playwright Chromium for skills that render pages (`apps/web/container/Dockerfile`). Nothing in `apps/web/src/server/linux-vm/` starts Xvfb or a browser. A headless Chromium started by a command gets a temporary profile, so it needs no display work.
3. **The display is on the attached computer, and the hard part there is the profile.** The computer runs one Xvfb per machine (`apps/agentum/src/desktop.rs:387-423`, from a code survey), and every desktop op runs with its `DISPLAY`. The Chromium wrapper `apps/agentum/packaging/desktop/chromium:8-12` uses one profile, which holds the logins, and Chromium locks a profile to one process. A browser per run means a profile per run, which starts logged out or loses the logins the run makes. That is why the first version keeps one desktop and one profile, and lets runs take turns on it.
4. **The cloud browser tool is a third browser.** It is Cloudflare Browser Run, one session per agent (`browser_sessions`, `packages/db/src/schema/agents.ts:83-96`). Deferred.

I have not checked which browser the incident agent's runs used. Its config allows the computer desktop, `computer_exec` (which the prompt tells to start Chromium, see below), Browser Run and headless Chromium in the VM. The staging trial reads its run events first.

## How runs execute today

### The claim queries

| Runtime | Claim | Agent lane | Session lane | What holds a lane |
|---|---|---|---|---|
| Cloud (Pi, isolate or linux-vm) | `claimRun`, `packages/services/src/runs.ts:1601-1715` | yes, with `hasComputer` | yes | `running` or `waiting` (`LIVE`, `runs.ts:266`) |
| Machine (Rust client) | `claimForMachine`, `packages/services/src/runs/machine-claim.ts:251-300` | yes, no `hasComputer` | yes | `running`, or `waiting` with a lease (NV.4, `:265-271`) |
| Managed | `claim`, `packages/services/src/managed/service.ts:415-478` | **no** | yes | `running` or `waiting` |

The cloud claim is one conditional `UPDATE` with these guards:

- `currentGuestRun(nowIso())` (`runs.ts:1640`)
- status `queued` or `offered`
- `pending_files IS NULL`
- `notHeldByPause(db)`. Wakes, answers and subagents are exempt (`runs/pause-hold.ts:29-57`).
- **Sibling** (`runs.ts:1644-1667`): no live run in the same session, and no live run of the same agent at `subagent_level = 0`. With `hasComputer` (`runs.ts:1610-1625`: `computer_machine_id` set, or cloud with `environment = 'linux-vm'`), the agent lane covers subagents too.
- **Older** (`runs.ts:1668-1700`): no older `queued` or `offered` run, not held by pause, in the same session or the same agent lane.

Sessions can hold runs of several agents. Artifact sessions are unique by `(workspace, external_key)` with no agent (`packages/db/src/schema/sessions.ts:45-47`), and `runs/queries.ts:64-66` finds them without the agent. So the session lane can block a run of agent A behind a run of agent B.

The brief says managed runs follow the one-run rule. They don't. Managed agents already run several sessions at once (`managed.test.ts:1404`). A managed agent may also have a computer (`attachComputer`, `packages/services/src/machines.ts:969`), so two managed sessions can drive one desktop today. The desktop lease task fixes that.

Code around the claim that assumes one live run:

- `offerNextWaiting` (`runs.ts:3182-3233`): when a run ends, it offers the oldest queued run of the agent or the session, and the oldest of the session.
- `offerAgainIfFree` (`runs.ts:3241-3256`): offers again when nothing live exists in the agent or the session.
- `expireUnclaimedRuns` (`runs.ts:3352-3385`): spares a queued run while any run of its agent or session is live or ended in the window.
- Offers are advisory. A start that loses the claim is dropped. In Pi this happens in `pi-run-start.ts:141-146`, and in the Rust client in `apps/agentum/src/runs.rs:146`, from a review. A run that nobody re-offers waits for the sweep (`STALE_QUEUE_MS = 60_000`, `runs.ts:153`).

D1 has no unique index or trigger for the rule. `runs_agent_status_idx` is a plain index (`packages/db/src/schema/runs.ts:107`).

### Cloud, isolate

- One `PiRun` Durable Object per session (`pi-run-port.ts:15-16`). The Pi transcript lives there. Its "newest run" keys (`pi-run.ts:116-142`) are safe because a session has one live run.
- Files go to the library through `createLibraryEnv`, cwd `/library/agents/<slug>` (`pi-run.ts:793-815`). The task folder `agents/<slug>/tasks/<runId>` is per run (`packages/db/src/shared.ts:281`). Since `13f06020`, input files are also copied to `<task folder>/inputs/`.
- Pi's `write` is last-writer-wins (`library-env.ts:807-815`, from a code survey).

### Cloud, linux-vm

- The VM is a Sandbox container in `VmSession`, named by **agent id** (`durable-vm.ts:14-23`, `vm-session.ts:38-50`), instance `standard-1` = 1/2 vCPU, 4 GiB, 8 GB disk (`vm-session.ts:12`; Cloudflare containers limits page). Pi runs in each session's `PiRun`. The VM runs commands and holds files.
- Paths (`vm-port.ts:13-32`):
  - `/workspace/home`: per agent, the default cwd of commands, the only folder that is snapshotted.
  - `/workspace/skills`: per agent. `placeSkills` (`vm-workdir.ts:149-179`) stages into `skills.<runId>` and swaps it in. `swapIn` (`vm-workdir.ts:99-135`) renames the old folder aside first, so `/workspace/skills` is missing between the two renames.
  - `/workspace/input`: per agent. `placeInputFiles` (`vm-workdir.ts:187-199`) writes by name, and names are unique within one message only.
  - `/tmp`: `createVmEnv` hardcodes `TMP_DIR = "/tmp"` (`vm-env.ts:51`).
  - Skill scripts: `vmSkillSandbox` writes the skill's files into `/workspace/skills/<skill>` unstaged and runs them with cwd `/workspace/home` (`vm-skill-sandbox.ts:47-59`). It calls `vm.exec` directly, so env set in `createVmEnv` does not reach it.
  - `/library` and `/library.manifest.json`: one copy and one manifest per VM, synced under the lease. Conflicts become `<path>.conflict-<runId>` (W.7).
- Library push: every live `PiRun` pushes on each heartbeat, every `HEARTBEAT_MS = 20_000` (`pi-run-core.ts:170, 736-781`, `pi-run.ts:775`). It also pushes at the run's end. A push scans all the run's roots, and the agent root `agents/<slug>` contains every run's task folder (`vm-library-sync.ts:476-499`). So run B pushes run A's half-written task files under B's principal.
- Calls interleave. `inTurn` serialises start, checkpoint and sleep (`vm-core.ts:288-293`), and every call first awaits `inTurn(start)` (`vm-core.ts:450-458`). A run-end `checkpoint` (`vm-core.ts:689-712`) therefore pauses other runs' new calls, while their running commands keep writing into home.
- Egress: one setting per VM. `setEgress` stores the run and calls `applyEgress` (`vm-core.ts:586-591`). `applyEgress` only adds intercepts and returns early when the host list is empty (`vm-core.ts:405-415`). `PiRun.#routeVmEgress` calls `setEgress` only when the run has proxy hosts (`pi-run.ts:1004-1029`). So intercepts set for an earlier run stay on a warm VM, still carrying that run's props. `SecretsOutbound` (`apps/web/src/server/secrets-outbound.ts`) resolves secrets through `proxyFor(workspace, agent, host, runId)`, which filters by the run's effective access scope (`secrets.ts:707-733`, `runs/access-scope.ts:24-60`). Access scopes are written on subagent runs (`runs.ts:1251`) and inherited down the parent chain.

### The attached computer

- One desktop per machine, display from 90 up (`apps/agentum/src/instance.rs:668-690`, from a code survey). The prompt for cloud runs says "display :99" (`packages/protocol/src/attachments.ts:212`). Whether every computer actually uses :99 is open question 7.
- openbox is started through the `apps/agentum/packaging/desktop/openbox` wrapper, and `desktop-session` starts tint2 and xterm. `desktop.rs` does not start them directly.
- The cloud prompt tells agents to start graphical apps through `computer_exec`, for example `chromium https://example.com &`, and then call `desktop_screenshot` (`packages/protocol/src/attachments.ts:205-215`). So the browser is reached through `exec` as much as through the desktop ops.
- The desktop lease (`apps/web/src/server/computer-relay-core.ts:74-270`): one lease per machine, in the `MachineRelay` Durable Object. The holder is `{kind: "agent", agentId}` or `{kind: "human", userId}`.
  - `sameAgent` (`:162-165`) treats a missing agent id on either side as a match.
  - `decideForAgent` (`:189-228`) sends every non-desktop op, `exec` included, without looking at the agent hold. A human hold refuses everything except `cancel`.
  - The agent hold has a 10-minute idle timeout (`:79`). After a human hand-back, the lease clears the clipboard (`CLEAR_CLIPBOARD`, `:87-94`).
- Screenshot callers:
  - MCP computer ports: `computer-ports.ts:490`, with the agent principal.
  - Cloud Pi: `pi-run.ts:527-531` passes `{agentId, kind}`.
  - Managed: `compose.ts:1248-1251` passes `{kind: "agent"}`, with no agent and no run.
- One agent per computer:
  - The unique index `agents_computer_machine_unique` (migration `0020_burly_master_mold.sql:23`, schema `agents.ts:77-79`).
  - `attachComputer` maps the unique violation to `computerTaken` ("That computer already serves another agent", `machines.ts:211-212, 1029-1030`).
  - I found no filter in the web app. `computerChoices` (`apps/web/src/components/agent/profile/profile-logic.ts:348-368`) lists every computer, and the server error is the only block.
- Takeover:
  - `requests.ts:712-727` allows one pending takeover per agent.
  - `takeover.ts` takes and releases the lease by machine id only (`lease.take(machineId, userId)`, `lease.release(machineId)`).

### Per agent or per run, today (cloud)

| State | Isolate | linux-vm |
|---|---|---|
| Harness and transcript | per session (PiRun) | per session (PiRun) |
| Working folder | library home, per agent | `/workspace/home`, per agent |
| Task folder | per run | per run in the library, but pushed by every run's sync |
| Input files | task folder, per run | `/workspace/input`, **per agent** |
| Temp files | none | `/tmp`, **per agent** |
| Skills and skill scripts | per session | `/workspace/skills`, **per agent**, with a gap in the swap and unstaged script runs |
| Library copy and manifest | none (live) | per agent, lease for syncs |
| Snapshot | none | home, per agent, taken while other commands write |
| Egress for proxy secrets | per script call | **one per VM, intercepts only added** (before PR.4; per run since PR.11, section 4.1) |
| Desktop on the attached computer | one per machine, lease per agent | same |
| Browser Run | one per agent | one per agent |
| Memory writes | etag plus retry | same |
| Run token, secrets, masking | per run | per run |

## The design

### 1. The field

- New column `agents.live_run_limit INTEGER NOT NULL DEFAULT 1`. Migration `00xx_live_run_limit.sql`. It doesn't touch `events`.
- `MAX_LIVE_RUN_LIMIT = 20` in `packages/db/src/shared.ts`, next to `MAX_LIVE_SUBAGENTS`. The review proposed 4 because of the VM size and the spend overshoot. On 10 Dec 2026 Dom raised it to 20 and accepted the overshoot, and the agent VM moved from `standard-1` to `standard-4` (4 vCPU, 12 GiB, 20 GB disk, the largest Cloudflare instance).
- Validation in `agents.update` (`packages/services/src/agents.ts:954`). Each refusal says why:
  - The limit is 1 to 20.
  - Above 1 only for `runtime = 'cloud'`. Changing the runtime away from cloud resets it to 1.
  - A linux-vm agent with a `proxy`-mode secret may go above 1 too, since PR.11 attributes each proxied request to its run (section 4.1). Before PR.11 such an agent was held at 1, and granting it a proxy secret reset the limit.
- Raising the limit triggers a refill (section 3).

### 2. The claim

**At limit 1 the old query runs unchanged.** `claimRun` reads `agents.live_run_limit` first. At 1 it runs today's `UPDATE`, byte for byte, as `claimSerial`. That is the simplest way to guarantee identical decisions, including artifact sessions and every guard. A race with a limit change is harmless: a claim that read 1 is at least as strict as today, and a claim that read 2 checks the limit again inside its `UPDATE`.

**Above 1, `claimParallel`** keeps every guard of today's query (`currentGuestRun`, status, `pending_files`, `notHeldByPause`, both session clauses) and replaces the two agent-lane clauses with the rules below. Subagent runs of an agent without `hasComputer` skip the agent lane, as today.

Definitions, for agent `A` with limit `L`:

1. **Session head.** A run `x` is its session's head when `x.status IN ('queued','offered')` and no older `queued` or `offered` run in `x.session_id` is free of a pause hold, from any agent. This is today's session FIFO clause.
2. **Eligible.** `x` is eligible when all of these hold:
   - It is a session head.
   - Its session has no live run of any agent.
   - `x.pending_files IS NULL`.
   - `notHeldByPause(x)` and `currentGuestRun(x)` hold.
   - It is in `A`'s lane: `x.agent_id = A` and (`x.subagent_level = 0` or `hasComputer`).
3. **Live.** `live(A)` is the number of `A`'s lane runs in `running` or `waiting`. A cloud run waiting on a question keeps its slot, as today.
4. **Exclusive.** A run is exclusive when `A` is a linux-vm agent and the run or an ancestor has an access scope. That covers subagents (`runs.ts:1251`), which are refused on such agents today. It stays after PR.11: a run token tells the proxy which run sent a request, but every command runs as root in one container, so a scoped run could read an unscoped run's token or env secrets from `/proc` (section 4.1).
5. **Rank.** `rank(R)` is the number of eligible runs of `A` older than `R`, by `(created_at, id)`.

Claim `R` above limit 1 when `R` is eligible and all of these hold:

```sql
-- no exclusive run of A is live
NOT EXISTS (SELECT 1 FROM runs l WHERE lane(l) AND l.status IN ('running','waiting') AND exclusive(l))
-- no older eligible exclusive run of A is waiting: younger runs stop so it can drain the lane
AND NOT EXISTS (SELECT 1 FROM runs o WHERE eligible(o) AND exclusive(o) AND (o.created_at, o.id) < (R.created_at, R.id))
-- an exclusive run starts only on an empty lane, at the front
AND (NOT exclusive(R) OR (live(A) = 0 AND rank(R) = 0))
-- the oldest eligible runs fill the free slots
AND live(A) + rank(R) < (SELECT live_run_limit FROM agents WHERE id = R.agent_id)
```

`eligible`, `exclusive` and `lane` are one SQL builder in a new `packages/services/src/runs/claim-eligibility.ts`, shared with the offers.

What this does:

- Runs start oldest eligible first, in a window of `L - live(A)` slots. An older run that can't start now, such as a follow-up behind a busy session, a download, a pause hold or another agent's run in an artifact session, takes no slot and doesn't block younger runs. That removes the head-of-line blocking from the incident. It is a deliberate change from today's strict agent FIFO, and it only applies above limit 1.
- A run that needs the VM alone is never passed. Once it is the oldest eligible run of the lane, nothing younger starts, the lane drains, and it starts.
- D1 runs one `UPDATE` as one write, so the counts and the claim can't race, the same property today's `notExists` relies on.

### 3. Offers and refill

Both offer functions use the claim's eligibility, so they never offer a run that the claim would refuse.

- `offerNextWaiting(run)` (`runs.ts:3182`):
  - If the agent's limit is 1, keep today's code.
  - Above 1, select up to `L - live(A)` eligible runs of `A`, oldest first, through `claim-eligibility.ts`, and offer each.
  - Also offer the head of the ended run's session if it is eligible. That head can belong to another agent in an artifact session, and that agent's own limit applies when it claims.
- `offerAgainIfFree(run)` (`runs.ts:3241`): above limit 1, the test is "the run's session has no live run **and** `live(A) < L`". At limit 1 keep today's OR test, which is what it does now.
- Call `offerNextWaiting` after each of these:
  - a terminal state (existing)
  - `parkRun` (`runs.ts:2242`)
  - pending files resolved (`runs.ts:~3154`, existing path through `offerAgainIfFree`)
  - spend resume (`spend.ts:434`)
  - an agent's limit raised in `agents.update`
- `expireUnclaimedRuns` (`runs.ts:3352`): above limit 1, spare a queued run only while its session has a live run or `live(A) >= L`. Otherwise an unclaimable run would be spared forever while the agent stays busy. At limit 1 keep today's clause.

### 4. Egress: runs that need their own egress run alone, and `setEgress` replaces

PR.11 replaced most of this section with section 4.1: proxy-secret agents go above 1, and `setEgress` adds a run instead of replacing, with no restart. Scoped runs still run alone.

The VM has one egress setting, and its intercepts carry one run's props. Two rules follow.

- **Who shares.** Runs of an agent with no proxy secret, and with no access scope, resolve to the same grants, so they can share the VM. Proxy-secret agents stay at limit 1 (section 1). Scoped runs are exclusive (section 2), and the drain barrier gives them the VM to themselves.
- **`setEgress` replaces.** Today `applyEgress` only adds, and an empty host list is skipped. Change `setEgress` and `applyEgress` (`vm-core.ts:405-415, 586-591`) so that the stored egress replaces the old one. Intercepts for hosts that are no longer listed are removed, and an empty list clears them all. `#routeVmEgress` (`pi-run.ts:1004-1029`) calls `setEgress` even when the run has no proxy hosts.
  - If the Sandbox container has no call that removes an intercept, the VM must restart before an exclusive run that needs other grants starts. That is a container destroy after a checkpoint. Check the `@cloudflare/sandbox` API in the task.
- A run's commands can outlive the run. Commands time out at `MAX_EXEC_TIMEOUT_MS = 600_000` (`vm-env.ts:46`). So the drain barrier waits until the VM has no command in flight (`busy === 0` in `vm-core.ts`) before the exclusive run changes egress. `VmSession` gets `idle(): Promise<void>` for that.

### 4.1 Run-attributed proxy requests (PR.11)

PR.11 lets a linux-vm agent with a proxy secret run several tasks at once. The platform's HTTPS intercept hands `SecretsOutbound` a decrypted request and the props it was registered with. Nothing in it says which process sent it. So the run has to be named inside the request.

- **Run token.** `PiRun` mints a random token for each run when it routes the VM's egress (`ag_egr_` plus 32 random bytes, `EGRESS_RUN_TOKEN` in `token-prefixes`). It keeps the token in its own storage and gives the VM only its SHA-256. The run's commands and skill scripts get it as `$AGENTUM_EGRESS_TOKEN`. No migration and no new Worker secret.
- **Carrier.** The command sends `X-Agentum-Egress-Token: $AGENTUM_EGRESS_TOKEN` to the credentialed host. No client sends that on its own, and the intercept carries no process identity, so there is no transparent way. A proxy URL with credentials doesn't work either, because HTTPS through a proxy is a `CONNECT` tunnel that a Worker never sees decrypted. The VM prompt says to send the header, and a refusal says how.
- **Registry in the VM's object.** `VmCore` stores one entry per run: its hosts and its token hash. `setEgress` adds or replaces the calling run's entry and leaves the others. `releaseEgress(runId)` drops it when the run completes. Each change registers the union of all entries' hosts again, plus the hosts already intercepted in this container, with props `{source: "vm", agentId, workspaceId, runs: [{runId, tokenHash}]}`. Registering a host again replaces its handler and props (Cloudflare containers docs, "Change policies at runtime"). A start and a wake of the object register the stored registry again, so a restarted VM and a deploy both get it back.
- **No restart.** An intercept carries no authority now: every request is checked against its own run's current grants, and a host with no matching rule passes through bare. So a host that no run needs any more stays intercepted until the container stops, and dropping a host never restarts the VM under other runs. PR.4's restart-on-drop is gone.
- **`SecretsOutbound` on VM props.** It strips the header from every request, then:
  - A token whose hash is in `props.runs` names that run. A token that isn't, or one that is malformed, is refused with 403. It never falls back to another run.
  - No token: if the agent has exactly one live run and `props.runs` names it, the request is that run's. Otherwise it is refused with 403. This keeps a serial agent working with every client, as before PR.11, and a run whose egress failed to register is never taken for another.
  - The named run must be a `running` or `waiting` run of `props.agentId` in `props.workspaceId`, read from D1 on every request. A token of an ended run is refused, so commands that outlive their run stop using credentials, and a registry entry that a crashed run left behind is harmless.
  - Then `proxyFor(workspace, agent, host, runId)` reads the grants and the run's access scope as before. A grant revoked mid-run applies to the next request.
- **Isolate props** get `source: "isolate"` and keep trusting `props.runId`: the isolate holds only the stub and can't forge them. Props without a `source` come from an intercept registered before the deploy and are refused, until the next registration replaces them.
- **What it does not isolate.** Every command runs as root in one container. A command can read another run's `AGENTUM_EGRESS_TOKEN`, and its env secrets, from `/proc/<pid>/environ` while that run has a process alive. The token stops one run's requests from being booked to another by accident. It is not a boundary against a hostile command. That is why scoped runs stay exclusive (section 2): the only runs that share the VM are unscoped runs of one agent, which hold the same grants anyway.

### 5. VM isolation per run

The shared home stays shared, as in the owner's Claude Code model. Two runs can edit one file in home, and the last write wins, as two Claude Code sessions in one repo would. Only per-run scratch moves:

- **Input files:** `/workspace/input/<runId>/` in `placeInputFiles` (`vm-workdir.ts:187-199`), and the note in the first message names that folder.
- **Temp files:** `TMPDIR=/workspace/tmp/<runId>` for every command.
  - Set it in `createVmEnv` (`vm-env.ts:51`) and in `vmSkillSandbox` (`vm-skill-sandbox.ts:47-59`), which calls `vm.exec` directly.
  - `mkdir` the folder before the first command.
  - Remove it and the input folder on every terminal state, from the same events listener as the desktop release (section 6).
  - `/workspace/tmp` is outside home, so a VM restart loses it, as today's scratch.
- **Skill scripts:** `vmSkillSandbox` stages the skill's files under `/workspace/tmp/<runId>/skill-run/<skill>/` and runs them from there. It no longer writes into `/workspace/skills/<skill>`.
- **Skills folder:** no gap in the swap. `placeSkills` writes `/workspace/skills.<runId>` and then points a symlink at it, `ln -sfn skills.<runId> /workspace/skills.next && mv -T /workspace/skills.next /workspace/skills`. `mv -T` of a symlink is one `rename(2)`. A folder that no live run points at is removed at the end of a run. This needs `/workspace/skills` to become a symlink once, on the first new-style start. The task handles the old real folder.
- **Library push:** `syncLibraryOut` (`vm-library-sync.ts`) leaves out `agents/<slug>/tasks/<otherRunId>/` for every run id but its own. So a run publishes only its own task folder, plus shared paths in home.
- **Lost lease:** `withLibraryLock` renews with `.catch(() => undefined)` (`vm-library-sync.ts:299-301`). If a renewal answers false, the sync stops before its next remote write and the run logs it.
- **Checkpoint:** `checkpoint` waits while `busy > 0`, up to a bound, then snapshots. A run-end snapshot then doesn't catch a half-written file from another run's command. While it waits it holds no turn, so other calls go on. If the bound passes, it skips. The idle snapshot takes over, and the skip is reported on the `workspace.snapshot` event.
- **Prompt:** the VM prompt says "Other tasks of yours may run in this VM at the same time. Keep scratch in `$TMPDIR` and your task folder."

### 6. The desktop lease per run

Runs take turns on the one desktop. A human hold blocks every run, and every agent, on that computer, as today.

- **Principal.** `ComputerPrincipal` of kind `agent` gets `runId`. All three screenshot callers pass `{kind: "agent", agentId, runId}`:
  - `computer-ports.ts:490`, which has `principal.runId` (`:207`)
  - `pi-run.ts:527-531`, from the stored run
  - managed `desktopScreenshot` (`managed/service.ts:182, 1266`, `compose.ts:1248-1251`), which gets the run passed in
- **Matching.** `holdsControl` stops treating a missing id as a match.
  - A holder with `runId` matches only the same `agentId` and `runId`.
  - An asker without `runId` never matches a holder that has one.
- **Old leases.** `StoredLeaseSchema` (`computer-relay-core.ts:124-138`) keeps `runId` optional, so a lease stored before the change still loads. A stored holder without `runId` matches by `agentId`, as today, until it ends or idles out.
- **`computer_exec`.** It counts as a desktop op while another run, or another agent, holds the desktop: it is refused with the busy message. When the desktop is free, `exec` runs without taking the lease, as today. That leaves a gap: a command can start Chromium while the desktop is free, and another run can then take the lease. Open question 3 asks whether `exec` should take the lease on computers with a desktop. File ops (`file_get`, `file_put`) stay outside the lease.
- **Busy message.** "Another task is using this computer's desktop. Try again in a minute." The tool result says to wait and retry.
- **Release.** One `events.onAppend` listener in `compose.ts`, next to `takeover.onEvent` (`compose.ts:1199`). On `run.finished`, `run.failed`, `run.cancelled`, `run.interrupted`, `run.limit_reached` and `run.repeat_stopped` for a run of an agent with a computer, it calls a new `relay.releaseDesktop(machineId, {agentId, runId})`. That releases only when the stored holder matches exactly. This covers Stop, `cancelOwnedRun` (`runs.ts:3026`), the reaper, repeat stops and managed runs, without giving `runs.ts` a relay dependency.
- **Idle backstop.** The agent hold idles out after 2 minutes instead of 10 (`AGENT_LEASE_IDLE_MS`).

What carries from one holder to the next:

- The desktop itself: open windows, Chromium tabs and the page each tab is on, form contents, the open-files state of any app.
- The Chromium profile: cookies, logins, history and downloads.
- The clipboard. It is cleared only after a person hands back (`CLEAR_CLIPBOARD`), not between agent runs.

The prompt tells the agent this. The next run may find the previous run's windows open, and it should not trust a page it didn't open. Whether to clear the clipboard between agent holders is open question 4.

### 7. Several agents on one computer

With the lease per run, agents take turns on the desktop exactly as runs do. So the one-agent rule can go.

- **Migration:** `DROP INDEX agents_computer_machine_unique`, and remove it from `agents.ts:77-79`. A plain index on `computer_machine_id` stays for lookups.
- **Service:** `attachComputer` (`machines.ts:969-1030`) drops the unique-violation mapping and `computerTaken`. The permission check stays as it is: `authorize(user, "machines.attach", agent)` (`machines.ts:95, 974-979`). It checks the agent and not the machine, so any member allowed to attach can put an agent on a computer another agent already uses. Open question 8 asks whether the machine's owner should also have to agree.
- **Web app:** I found no UI filter. `computerChoices` lists every computer, and the only block was the server error. The computer card says "Shared with N other agents" when others use it. The machines page lists every agent on a computer, not one. Search `computerMachineId` in `apps/web/src/components` for the spots that assume one agent (the map editor, the agent room Now panel).
- **Logins are shared.** Agents on one computer share its Chromium profile, so its cookies and logins, its downloads and its open windows. The attach dialog says so: "Agents on this computer share its browser and its logins."
- **Takeover requests.**
  - The pending takeover check moves from per agent to per computer (`requests.ts:712-727`): one pending takeover per machine. A person can only take one desktop at a time, and a second request on the same machine would point at the same screen.
  - A second request while one is pending gets "A person is already being asked to take over this computer. Wait for that to finish." The run retries after the hand-back.
  - `takeover.ts` stays keyed by machine. The hand-back releases the human hold, and the next agent run takes the desktop through the lease.
  - Needs you shows one takeover item per machine.

### 8. Routines don't overlap themselves

Prevent it at fire time in `routines.ts`, not in the claim SQL. Dreams write `dream_runs`, not `runs` (`dream/run.ts:627`), so they need nothing.

- In the routine fire path (`routines.ts:~562-603`), before `startRun`, look for a run of this routine (`actor_kind = 'trigger'`, `actor_id = routine id`) in `queued`, `offered`, `running` or `waiting`.
- If one exists and the agent's limit is above 1, skip this slot the way a paused agent's slot is skipped (`advance({})`, `result.skipped`).
- At limit 1, keep today's behaviour, where fires queue.
- HTTP triggers (`triggers.ts:643-662`) are unchanged. A webhook may fire once per item, and parallel runs are what it wants.

### 9. Slack, Stop, Needs you and the desk

No change needed. These are per run or per session already (from a code survey; re-check the lines in the task):

- Slack status and the Stop button live on the run (`runs.slack_status_*`, `runs.slack_stop_message`).
- Steer or queue is decided by session (`runningRunOf`, `runs.ts:2783`; `steerSessionRun`, `runs.ts:2810`; Slack passes `steer` at `slack.ts:587-588`). A steer needs the same delegated person, and a follow-up with files queues (`runs.ts:2759`, from a review). Those rules don't change.
- Run tokens, guest access and the library audience are per run.
- Desk lanes, the rail and the map list runs.
- Each waiting run is its own Needs you item. Takeovers become one per machine (section 7).

Needs a change:

- **Roster card** (`packages/services/src/roster.ts`):
  - `runFacts` (`:79`) keeps one run per status. Keep counts.
  - `activityFor` (`:189`) checks a failed newest run before active runs. Put active first.
  - The status line reads "Working on 3 tasks".
- **Now panel:** `activeRun` (`apps/web/src/components/agent/room/now/now-logic.ts:34`) shows one run. List each live run.
- **Profile header:** `waitingRunOf` (`agent-profile.ts:241`, `.limit(1)`) shows one waiting run. Show the count.
- **Move guard:** `assertNoLiveRun` (`agents.ts:1108`) names one run. Name the count.
- **Slack thread notes** (added 10 Dec 2026). A Slack run that has to wait posts "Queued: N tasks ahead of this one" and shows "is queued…" (`runs.queuedAhead`, `slack.ts`). N counts the agent's live lane runs plus its older waiting ones. A failed run, including a turn-limit stop, posts its error in the thread (`slack/run-failure-note.ts`).

### 10. Kept unchanged

- `refuseBusyAncestor` (`runs/subject.ts:46-67`). Relaxing it deadlocks. Two runs of A hand off synchronously to B, B hands back to A, and A's slots fill with runs that wait on A's queued children. It also runs outside the claim, so it reserves nothing.
- The subagent cap per parent run (`MAX_LIVE_SUBAGENTS = 5`). Subagents stay refused on computer and VM agents (`subagentUnavailable`, `runs.ts:~3605`).
- Pause holds and their exemptions for wakes, answers and subagents.
- Lease reaping per run (`reapExpiredLeases`, `runs.ts:3472`).
- Spend caps, checked at the end of a run. With N live runs an agent can pass its weekly cap by up to N runs, and a workspace by the sum of its agents' limits. The setting's help text says so. The cap is a soft pause.

## What stays serial

- One live run per session. Pi, Claude Code and Anthropic sessions take one turn at a time, and `PiRun`'s "newest run" keys assume it.
- Exclusive runs (scoped runs) on a linux-vm agent. Since PR.11, runs of a linux-vm agent with proxy secrets share the VM (section 4.1).
- The desktop of a computer: one run of one agent at a time, or one person.
- VM start, checkpoint and idle sleep.
- Library syncs of one working copy, under the lease.
- A routine against itself, above limit 1.
- The machine and managed runtimes, unchanged in this version.

## Deferred, with the reviewers' requirements

### Machine runtime (old PR.7)

Built in PR.10 (10 Dec 2026, branch `pr10-machine-parallel`). The client announces `parallel-runs` in its hello and its claim header. A machine agent goes above 1 only while both say so and the stored limit is above 1. The relay passes `liveRunLimit` in an offer only to a socket that announced the feature. `agents.update` allows the limit on a machine agent whose machine has the capability, and checks again on a machine change.

Drain: lowering the limit, or a client that stops announcing the feature, cancels nothing. No claim succeeds and the client starts no run until the live runs are below the new limit. An older client gets no limit in its offers and runs one run per agent.

The requirements it met:

- Announce the capability in `DaemonHello` and store it in `machines.capabilities` (`apps/agentum/src/wire.rs:47`). A per-call `X-Daemon-Features` header is not enough. Enforce it at hello, at reconnect replay (`machines.ts:1044`) and at claim.
- Re-check the limit when `machineId` changes (`agents.ts:940-942`).
- The client's per-agent slot (`runs.rs:94-118`) takes the agent's limit from the offer.
- `inbox`, `tmp` and `.claude/skills` are wiped at every start (`runs/executor.rs:129-135`). They need per-run paths.
  - `Disk` has no rename (`apps/agentum/src/files.rs:41-117`), and the agent-user sudo rules have no `mv` (`privilege/agent.rs:124-169`).
  - The prompt's tmp text (`runs/helpers.rs:129`) changes too.
- Library:
  - Syncs of one copy need a mutex and a manifest read inside it.
  - Sync-out skips other runs' task folders.
  - One watcher per agent instead of one per run (`executor.rs:155-171, 250-254`).
  - Stop writing when a lease is lost.
- `purge_private` removes the whole copy when it can't walk it (`library.rs:218-226`), which a second run would feel.
- Define the drain when a limit is lowered or a client downgrades.
- The machine claim has no `hasComputer` in its lane, so `claim-eligibility.ts` needs a machine variant.

### Managed runtime

It already runs sessions in parallel. Applying `live_run_limit` to it would serialise managed agents at the default of 1. It stays session-only. The desktop lease task covers its one real hazard.

### A display and a profile per run (old phase 2)

Only after the staging trial shows the shared desktop is the bottleneck. Requirements:

- **Allocation.** The client owns it, with a run generation. The run id goes through request, viewer, input, clipboard, takeover and release. That means `routes/desktop.ts`, `machines/lease.ts`, `takeover.ts` and the pending-takeover rule in `requests.ts:712-727`.
- **Display env.** A request's env must not override the run display's `DISPLAY` and `XAUTHORITY`. Today the desktop env is applied first (`computer/runner.rs:188-189`).
- **Desktop processes.**
  - A D-Bus session per display, with short socket paths. Agent apps use D-Bus (`desktop.rs:281-296, 472-511`), and Unix socket paths have a length limit near 100 bytes.
  - Start openbox directly. The `packaging/desktop/openbox` wrapper starts tint2 and xterm.
- **Cleanup.** `exec` children run in their own `setsid` session (`runner.rs:200`). Killing Xvfb and openbox leaves Chromium running, so kill by `--user-data-dir`.
- **Profiles.**
  - Keep one persistent profile as the default.
  - Per-run copies need the base browser closed, not a `pgrep` check, which races.
  - The copy includes `Default/Network/Cookies` with its WAL file, IndexedDB and Session Storage.
  - Promoting logins back clobbers unrelated logins, so defer it.
- **Isolation.** All displays run under one executor identity. Separate displays give routing, not isolation.
- **Capacity.** Measure Chromium memory per instance before picking the cap.

#### Design (PR.12)

The computer keeps its base desktop, as today, and can run up to N more displays, one per run. A run that uses the desktop gets its own X display, D-Bus session and Chromium profile copy. Runs stop taking turns.

**Capability and old clients.**

- The client announces `desktop_runs: N` in its computer hello, only while its desktop runs. `agentum run --desktop-runs N` sets the cap. The default is 0, which keeps one shared desktop, so nothing changes until a computer's owner opts in. 4 is the suggested cap until Chromium memory is measured.
- A run's display ends with the run, and a conversation's follow-up is a new run. So on an opted-in computer, open pages and a login a person made during a takeover don't carry to the next message. That is the main cost of opting in, and why the default is off.
- The relay uses per-run displays only when the hello carries `desktop_runs`. Without it, the relay runs today's single lease unchanged: one run at a time, and other runs get "desktop busy". The server needs no flag, and an old client keeps working.
- A new client that gets a frame without a run id uses the base display. That covers an old server and the few callers with no run.

**Who allocates.**

- The client owns allocation. The relay never names a display. It stamps `run_id` on a run's frames from the principal, never from anything the caller sent.
- Only an agent's desktop op carries `create_display: true`. A person's screenshot, input or clipboard call, and the clipboard clear after a person, never create a display or use capacity. A person asking for a run that has no display gets `desktop_unavailable`.
- `exec` carries the run id but never creates a display. A command gets the run's `DISPLAY` if the run has one, and no `DISPLAY` otherwise, never another run's. Most runs only run commands. If `exec` allocated, 20 runs at the run limit would take every display before one of them touched the desktop. So the prompt says to call `desktop_screenshot` first, which opens the run's desktop.
- Each allocation gets a generation number from a counter in the client. `desktop_release` ends the run's generation and leaves a tombstone for its run id, so a late frame can't start a new one.
- A display that sees no op for 30 minutes is reaped, with no tombstone, so a run that comes back gets a fresh display. This covers a release sent while the client was offline. It is not the 2-minute agent idle, so a run that thinks for a few minutes keeps its pages.
- When all N displays are in use, a new run's desktop op fails with `desktop_full`: "All N desktops on this computer are in use by other tasks. Try again in a minute."

**Release.** The existing run-end listener (`createDesktopRelease`) calls `relay.releaseDesktop`. On a per-run computer, that also sends `desktop_release {run_id}`. The client then:

1. kills every process whose command line has `--user-data-dir=<the run's profile>`, because `exec` children run in their own `setsid` session and outlive Xvfb;
2. stops openbox, the D-Bus daemon and Xvfb;
3. deletes the run's folder, the profile copy with it.

A client that starts sweeps the run folders the same way, so nothing leaks across a crash.

**Desktop processes.**

- Run folders are `<state>/dr/<display>`, named by display number, not run id, so the bus address `unix:path=<state>/dr/91/bus` is no longer than the base one. The 100-byte check still applies.
- Each run display gets its own `dbus-daemon --session`.
- openbox starts from `/usr/bin/openbox` when it exists, which skips the packaged wrapper that adds tint2 and xterm.
- Display numbers start 100 above the base display, clear of the base displays instances take from 90 up, and skip any with an X lock file or socket, so another instance's display is never taken.
- Run displays skip the Chromium sandbox self-test. The base desktop already ran it.
- Each desktop process is spawned on its supervisor thread. `PR_SET_PDEATHSIG` fires when the spawning thread exits, and a run display is launched from a pool thread that can end before the display does.

**Env.** `exec` applies the request's env first and the display env last. The request can't set `DISPLAY`, `XAUTHORITY`, `DBUS_SESSION_BUS_ADDRESS` or `XDG_RUNTIME_DIR` on a computer with a desktop. This is routing, not isolation. Every display runs as one user, and a command can still `export DISPLAY=:90`.

**Profiles.**

- The persistent default profile stays where the packaged `chromium` wrapper puts it: `<state>/desktop/chromium-profile`, beside the base desktop's Xauthority.
- The wrapper takes the profile folder from `dirname($XAUTHORITY)`, so a run's Chromium opens `<state>/dr/<display>/chromium-profile` with no change to the wrapper. For hosts without the wrapper, the run's env also adds `--user-data-dir` with the same path to `CHROMIUM_FLAGS`.
- The copy is made when the display is created, one launch at a time. The client reads the base profile's `SingletonLock`, Chromium's own lock, instead of running `pgrep`. If a live process on this host holds it, the base browser is open and its files are changing: the run starts with an empty profile and the client logs it. Otherwise the client takes the lock with an atomic `symlink` for the copy and removes it after. A stale lock is replaced.
- The claim does not stop a base browser that starts during the copy. The packaged wrapper deletes a lock when no Chromium uses the profile, and Chromium may treat a lock held by a non-Chromium process as stale. The residual race is a torn copy of the cookie store, for the length of the copy. It is narrow in practice: on an opted-in computer only an agent op without a run, or a person on the base desktop, would start a base browser, and while a person holds the desktop no display is created.
- The copy takes `Local State`, `Default/Preferences`, `Default/Network/Cookies` with its `-wal` and `-journal` files, `Default/IndexedDB`, `Default/Local Storage` and `Default/Session Storage`.
- Nothing is promoted back. A login a person makes during a takeover lives in that run's copy and ends with the run.
- No screen in the app gives a person input on the base desktop yet: both screens now name a run, and input needs a takeover request. So on an opted-in computer, the base profile only gains logins made before opting in, or from an agent op without a run. A way to sign in on the base desktop, or promoting logins back, is follow-up work.

**People.**

- A person's control stays machine-wide. All displays run as one user, so another run's `exec` could read the person's screen and clipboard. A person's hold still refuses every agent op on the computer except `cancel`, as today.
- One pending takeover per computer stays, for the same reason (`requests.ts`). `takeover.ts` and `machines/lease.ts` are unchanged, so one takeover pauses every run on that computer, as today.
- A takeover shows the display of the run that asked: the viewer gets the request's `runId`.
- The clipboard clear after a person carries `all_displays: true`, so every display's selections are emptied. An old client ignores the field and clears its one display.
- The viewer and the clipboard routes take `?run=<runId>`. The status route doesn't need it, because control is machine-wide. The services check that the run is in the workspace and that its agent uses this computer. The route passes it to the relay as a header, as it does the viewer's user.
- Without `?run`, the viewer shows the base desktop. The viewer pump captures each display separately and sends each frame only to the people watching that display.

**Cold start.** The first desktop op of a run launches Xvfb, the bus and openbox and copies the profile, under one launch lock, inside the relay's 5-second screenshot deadline. That first screenshot is the op the prompt asks for. Its time on a real computer is unmeasured.

**Not in this task.** Isolation between runs, promoting logins back, Chromium memory measurement (the cap stays configurable), and Browser Run per conversation.

### Browser Run per conversation

`browser_sessions.session_id` already holds the Cloudflare Browser Run session id (`agents.ts:87-96`, `browser/service.ts:114, 149`). So the key change is:

- Rename the column to `browser_session_id`, and add `conversation_session_id` with a foreign key to `sessions`.
- Move the table out of `agents.ts`. Referencing `sessions` from there would be a circular import.
- Drop old rows.
- Serial agents (limit 1) keep the per-agent row, and parallel agents get clean sessions.
- Serialise attach-launch-upsert per key, and fence URL updates by browser id.
- Plan the account quota: 200 concurrent browsers on Workers Paid, per the Browser Run limits page.

## Rollout

1. Ship the migration (`live_run_limit` and the dropped computer index) and the code with every agent at 1. Nothing changes at 1: the claim runs the old query, and the other changes are either per run (scratch paths, lease ids) or only active above 1.
2. Staging:
   - Read the CCAU agent's production run events first, to see which browser surface its runs use: desktop ops, `computer.exec`, Browser Run or none.
   - Make a staging copy of it with a computer.
   - Set the limit to 2.
   - Send 4 mentions in 4 threads, plus a follow-up in one thread. Check that 2 start, the rest refill at once, and the follow-up steers.
   - Measure queue delay, reply latency, VM CPU and memory, disk, `library.conflict` events, desktop busy refusals and spend.
   - Then try 3.
3. Production: set the limit on the CCAU agent only. The field is the flag.

## Tasks

Each task is small enough for one dispatcher round. 1 comes first; after it, 2, 3, 4, 5 and 6 can run in parallel; 7 needs 1, and 8 needs all.

| Id | Title | Size | Tests |
|---|---|---|---|
| PR.1 | `live_run_limit` column, `claimSerial` (today's query, untouched) and `claimParallel` with `claim-eligibility.ts` | M | `packages/services/src/runs-parallel-claim.test.ts` (new). Limit 1: a table of states, including an artifact session with two agents, subagent sessions, pause-exempt wakes, guest runs and pending files, gives the same decision as a frozen copy of today's query. Limit 2 and 3: oldest eligible first, a busy-session follow-up doesn't block, a pending-files run takes no slot, an artifact session head of another agent takes no slot, an exclusive run is never passed and starts on an empty lane, a live exclusive run blocks others, concurrent claims through the D1-compatible entry point never exceed the limit. |
| PR.2 | Offers and refill: `offerNextWaiting`, `offerAgainIfFree` (AND), `expireUnclaimedRuns`, refill after park, files, resume and limit raise | M | `packages/services/src/runs.test.ts`: two runs finish at once and both slots refill; a lost offer is re-offered by the next refill; ineligible heads are skipped; at limit 1 the old behaviour holds. `packages/services/src/spend.test.ts`: resume refills. |
| PR.3 | Routine overlap at fire time | S | `packages/services/src/routines.test.ts`: above limit 1 a fire skips while the last run is queued, running or waiting; at limit 1 fires queue as today; HTTP triggers unchanged (`packages/services/src/triggers.test.ts`). |
| PR.4 | Egress: exclusive runs, the proxy-secret validation, `setEgress` replaces and clears, drain on `idle()` | M | `apps/web/src/server/linux-vm/vm-core-egress.test.ts`: replace removes old hosts, an empty list clears, a restart re-applies the stored egress. `packages/services/src/agents.test.ts`: proxy secret keeps limit 1, granting one resets it. `runs-parallel-claim.test.ts` covers the barrier. |
| PR.5 | VM isolation: per-run input and `TMPDIR` in both exec paths, staged skill scripts, symlink skills swap, sync-out skips other task folders, lost-lease stop, deferred checkpoint, prompt line | M | `apps/web/src/server/linux-vm/vm-workdir.test.ts`: same-name inputs of two runs; concurrent `placeSkills` never shows a missing folder. `vm-skill-sandbox.test.ts`: two runs of one skill don't share files; `TMPDIR` is set. `vm-env.test.ts`: `TMPDIR`. `vm-library-sync.test.ts`: another run's task folder is not pushed; a lost renewal stops writes; two syncs contend. `vm-core.test.ts`: checkpoint waits for `busy` and skips after the bound. |
| PR.6 | Desktop lease per run: `runId` on all three screenshot paths and the ports, exact matching, old stored leases, `exec` refused while another holds, release listener, 2-min idle | M | `apps/web/src/server/computer-relay-core.test.ts`: a second run is refused for desktop ops and `exec`; a missing `runId` never matches; a stored lease without `runId` loads; release only for the exact holder. `apps/web/src/server/compose` listener test (new `desktop-release.test.ts`): each terminal event releases, including cancel and repeat stop. `packages/services/src/managed/managed.test.ts`: the screenshot carries the run. |
| PR.7 | Several agents per computer: drop the index, `attachComputer`, one pending takeover per machine, computer card text, the "shared logins" note | M | `packages/services/src/machines.test.ts`: two agents attach one computer. `packages/services/src/requests.test.ts`: a second takeover on the same machine is refused, on another machine it is allowed. `packages/services/src/takeover.test.ts`: hand-back frees the desktop for the other agent. `apps/web/src/components/agent/profile/profile-logic.test.ts`: the shared note. |
| PR.8 | Setting and UI: `agents.update` validation and refill, tRPC, MCP `update_agent` (`packages/mcp/src/tools/admin.ts`), the settings field with the spend note, roster, Now panel, profile header, move guard | M | `packages/services/src/agents.test.ts`: range, cloud only, runtime change resets. `packages/mcp/src/tools/admin.test.ts`. `packages/services/src/roster.test.ts`: counts, active before failed. `apps/web/src/components/agent/room/now/now-logic.test.ts`: several runs. |
| PR.9 | Staging trial (rollout step 2), go or no-go for production and for the deferred display work | S | Written up in the task log. |
| PR.11 | Run-attributed proxy requests on linux-vm (section 4.1): run token, egress registry, `SecretsOutbound` checks each request against its own live run, proxy-secret agents above limit 1 | M | `vm-core-egress.test.ts`: union of runs' hosts, release, no restart, start and wake register again. `secrets-outbound-run.test.ts`: own token, another run's token, unknown token, no token with one or two live runs, ended run. `secrets.test.ts`: two runs with different scopes, a grant revoked mid-run. `agents.test.ts`: a proxy secret no longer holds the limit at 1. |

## Open questions and risks

1. **VM size.** Four runs on 1/2 vCPU and 4 GiB. `instance` is a `container.start()` argument (`vm-session.ts:67-72`), so a parallel agent could start `standard-2`. Decide after staging.
2. **Spend overshoot.** Up to N runs past the cap per agent, and the sum of limits per workspace. Accept it at N = 4, or add a mid-run check?
3. **`exec` and the lease.** A command can start Chromium while the desktop is free, and another run can then take the lease. Should `exec` take the lease on computers with a desktop? That makes all computer work serial across runs.
4. **Clipboard between agent holders.** It is cleared after a person, not after an agent. Clear it at every hand-over?
5. **Removing intercepts.** The container can't remove an intercept, and PR.4 restarted the VM to drop one. Since PR.11 an intercept carries no authority (section 4.1), so stale intercepts stay until the container stops and nothing restarts.
6. **Shared home writes.** Two runs editing one file in home: last write wins. The prompt line helps. Whether models cope is unproven.
7. **Display number.** The prompt says `:99` (`attachments.ts:212`). The client picks from 90 up. Check that they agree on real computers.
8. **Who may share a computer.** Attaching checks the agent only. Sharing a computer shares its logins, so should attaching to a computer that already serves another agent also need that agent's owner or an admin?
9. **Unverified here:** whether Pi's `edit` sends an etag, the Chromium memory per instance, and the line numbers marked "from a code survey" or "from a review". Re-check them when a task starts.

## Review notes

What changed from the first draft:

- The scope is cloud only. Machine, managed, per-run displays and Browser Run moved to "Deferred".
- At limit 1 the old query runs unchanged. Above 1 the claim is defined as head, eligibility, then rank, with a drain barrier for exclusive runs.
- `currentGuestRun` and every guard are kept.
- Offers share the claim's eligibility, `offerAgainIfFree` uses AND, and refill covers park, files, resume and limit raise.
- `refuseBusyAncestor` is kept.
- Routine overlap moved to fire time in `routines.ts`. The dream clause is gone, because dreams don't use `runs`.
- Egress: proxy-secret agents stay at 1, `setEgress` replaces and clears, and the drain waits for in-flight commands.
- VM isolation now covers both exec paths, the skill sandbox, the skills swap gap, other runs' task folders in sync-out, the lost lease and checkpoint deferral.
- The desktop lease now covers all three screenshot callers, has no wildcard match, loads old stored leases, releases through an events listener, gates `exec`, and states what carries across holders.
- New section: several agents per computer.
- Factual fixes:
  - Sessions can span agents.
  - The machine claim has no `hasComputer`.
  - The prompt tells agents to start Chromium through `computer_exec`.
  - tint2 and xterm come from the openbox wrapper.
  - The wrapper path is `apps/agentum/packaging/desktop/chromium`.
  - `vm-workdir.ts` line numbers are corrected.
  - `browser_sessions.session_id` is the Browser Run id.
  - One pending takeover per agent.

Points I did not take, and why:

- **gpt #7, per-run writable copies of the library published with etag checks.** That is a new sync model. The owner's model is a shared home, like Claude Code sessions in one repo. I kept the shared home and closed the concrete leak instead: sync-out skips other runs' task folders, and a lost lease stops writes. Two runs editing the same home file is accepted as last-write-wins, with conflict copies against the remote (open question 6).
- **gpt #1, bind each VM request to a run identity.** That needs a per-run proxy inside the VM. I made the runs that need distinct grants run alone instead, which is enough for unscoped, proxy-free agents like the pilot. PR.11 later did bind each proxied request to its run, with a run token in a header (section 4.1).
- **gpt #2, keep parallel computer use off until it works with managed runs.** PR.6 threads the run through the managed screenshot path too. With that, the lease is correct for managed runs, so it doesn't need to wait.
- **gpt #8, a separate `HOME` per run.** Commands share `HOME=/root` and the default cwd. Installs and caches there are meant to persist across runs (`vm-core.ts` `INSTALL_PREFIX`). Per-run scratch covers the real collisions.
- **gpt #5, choose strict FIFO.** I chose oldest-eligible-first above limit 1, because strict FIFO is exactly the head-of-line blocking of the incident. Strict FIFO stays at limit 1.
- **gemini 1.3, put routine runs in the claim with FIFO.** Replaced by the fire-time skip, as the coordinator asked. It is simpler and can't strand a Slack run.
- **gemini 2.4, clean temp and input folders on every terminal state.** Taken, through the release listener. Restarts lose them anyway, since `/workspace/tmp` is outside home.
