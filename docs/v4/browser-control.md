# Browser control on Agentum computers

Revision 3, 16 Dec 2026. Revision 2 answered `docs/reviews/browser-control-spec.md`. This revision answers the council review in `docs/reviews/browser-control-council.md` and its three source reviews. Tags in brackets point to findings: [O4] is Opus finding 4, [A6] Astra finding 6, [G2] Gemini finding 2, [R1.2] the first review.

## Decision

Keep one Browser switch and one set of MCP tools. Add an explicit location choice. Keep Browser Run as the default for existing agents. Offer the agent's Linux VM or its paired computer only when available. A computer owner can offer two modes.

* **Private Chromium** runs a Chromium that belongs to the conversation, on a Linux machine, with its own profile folder. Rust owns the process. Use this for unattended work.
* **Share a Chrome tab** lets a person work with a site where they already signed in. Ship a Chrome extension and a native messaging bridge to Rust. The person picks a tab in Chrome and grants it to one run.

Keep the VM headless. Run Playwright inside it. Build the full tool set on every backend in one go, with no staged or read-only release. Report which operations a session supports through `browser_capabilities`. Never silently switch browsers when a grant expires, a VM sleeps or a driver lacks a feature.

A conversation's browser lives as long as the conversation uses it (decision 3). Tabs, cookies and storage survive the end of a run, a break and the loss of the live browser. They expire 24 hours after the last browser call.

## What changes

All repository references below use paths relative to the checkout. This table describes the starting point. The rest of the document proposes changes.

| Area | Evidence and consequence |
| --- | --- |
| Selection | The profile switch writes `runtimeConfig.browser = false` through the generic `agents.update` (`apps/web/src/components/agent/profile/browser-switch.tsx:26-31`, `profile-logic.ts:168-184`). `runtimeConfig` is free JSON, and `assertOwnerOnlyFields` checks only `subagents` and `handsTo` (`packages/services/src/agents.ts:73,202-213`). Runs get a browser unless explicitly disabled (`apps/web/src/server/mcp/ports.ts:192-204,395-401`). That default must never grant local access. |
| API | Five tools with `z.strictObject` schemas accept URLs and selectors and return summaries, snapshots and PNGs (`packages/mcp/src/tools/browser.ts:16-103`). The assistant never offers them: `ASSISTANT_EXCLUDED_TOOLS` lists them by name (`packages/mcp/src/assistant.ts:7-32`). The port and adapter bind calls to a principal (`packages/mcp/src/ports.ts:680-695`, `apps/web/src/server/mcp/browser-ports.ts:17-71`). `/mcp` is stateless per request (`apps/web/src/server/routes/mcp.ts:448-554`). |
| Session | The adapter launches or connects and acts on `pages()[0]` of `browser.contexts()[0]` (`apps/web/src/server/browser-run.ts:22-26,42-77,106-126`). `close()` ends a session made by `launch()` but only disconnects one made by `connect()` (`browser-run.ts:71-76`). Text stops at 12,000 UTF-8 bytes and links at 60 (`packages/services/src/browser/snapshot.ts:32-34`). |
| Lifetime | The service reconnects by agent, relaunches after eviction and releases after each action (`packages/services/src/browser/service.ts:58-83,98-122,187-192`). Keep-alive is 150 seconds (`packages/services/src/browser/rules.ts:13-27`). The service saves the full current URL beside the event (`service.ts:36-41,84-97,161-183`) and writes screenshots to the task library (`service.ts:234-249`). With no `dialog` listener Playwright dismisses dialogs, so a `confirm()` is silently dismissed today. |
| Approvals | Runtimes gate a call before it runs, by tool key: Claude Code through the `needs-approval` hook (`apps/agentum/src/approvals.rs:171-190`, `apps/web/src/server/routes/machine-runs.ts:179-186`), cloud runs in `pi-run-gate.ts`, managed runs in the gateway. `POST /:runId/requests` accepts only `approval` and `question` (`machine-runs.ts:191-214`). |
| Takeover | `request_human_takeover` is a runtime-side tool for cloud and managed runs (`apps/web/src/server/pi-run-computer.ts:1-6`, `apps/web/src/server/pi-run-gate.ts:316-356`, `packages/services/src/managed/gateway.ts:366-392`). The request, its dedup and the lease all key on a machine ID (`packages/protocol/src/requests.ts:66-74`, `packages/services/src/requests.ts:602-614,645-657,712-729`, `packages/services/src/takeover.ts:29-140`). |
| Machine | Rust starts Xvfb and openbox on Linux only (`apps/agentum/src/desktop.rs:377,419-453,481-491`). `RunDesktop::release` kills every browser on the run profile and deletes the display folder (`apps/agentum/src/desktop/runs.rs:54-63`). Desktop ops route by run ID (`apps/agentum/src/computer.rs:318-355`, `apps/web/src/server/computer-relay-core.ts:600-629`). `Paths::state(name)` takes an instance name (`apps/agentum/src/instance.rs:296-298`). |
| VM | The image installs Playwright 1.65.1 and Chromium as root under `/root` (`apps/web/container/Dockerfile:22-30`). The outbound intercept is registered per host for the whole container and books a tokenless request to the only live run (`apps/web/src/server/linux-vm/vm-session.ts:96-107`, `apps/web/src/server/secrets-outbound-run.ts:120-159`). A run's `TMPDIR` is removed when the run ends (`vm-port.ts:17-23`). |
| Secrets | A secret is granted per agent, is `env` (with `allowedHosts`) or `proxy` (with host rules), and is filtered by run scope (`packages/services/src/secrets.ts:154-205,789-831,847-862`, `packages/db/src/schema/secrets.ts:17-26`). |

## One service, one engine, four hosts

Follow the "Services and tRPC" and "Database" sections of `CLAUDE.md`. No MCP tool can pair, grant, widen or approve access. Leave A2A permissions and identity untouched ("Agent connections" in `CLAUDE.md`).

1. **Registry.** Put strict request, reply and capability unions in `packages/protocol`. Generate tool definitions and `ASSISTANT_EXCLUDED_TOOLS` from one registry. List the full browser tool set for every run that has a browser, whatever the driver or grant, because runtimes read `tools/list` once. Answer `unsupported` or `denied` at execution and report the live set through `browser_capabilities`.
2. **Engine.** [O12] One TypeScript package, `packages/browser-engine`, implements refs, re-resolution, actionability checks, AX flattening, paging, dialogs, event buffers, network interception, GIF encoding and storage export and restore. It talks to Chromium only through a small `{ send, on }` CDP transport. It runs in four hosts:
   * the Browser Run Durable Object, over `@cloudflare/playwright`'s `newCDPSession`;
   * the VM supervisor, over a raw CDP pipe;
   * the machine, as a sidecar binary built with `bun build --compile` and shipped in the agentum release. Rust launches Chromium with `--remote-debugging-pipe`, hands the pipe descriptors to the sidecar, and keeps process ownership and relay framing;
   * the Chrome extension, over `chrome.debugger`.
   A conformance suite runs the same fixture flows against every host in B2 and again in each later phase.
3. **Drivers.** Inject the drivers in `composeWith`. A driver has open/resume(scope), capabilities, execute(command), save, release and end. Release drops the run's connection. End destroys the conversation's live browser and its saved state. Keep artifact testing and PDF export separate, as they already open dedicated browsers (`apps/web/src/server/browser-run.ts:157-208`).
4. **Checks.** Before every call, authorize `browser.action` and verify the live run, workspace, agent, assignment, settings, grant epoch and approval. Derive location and machine or VM identity on the server. Pin location and mode on the conversation's first browser call. A change of location, mode, or the agent's machine ends the conversation's browser and drops its saved state. Return a fixed denial if the principal lacks access.
5. **Sessions.** Key sessions by workspace, agent, conversation (`runs.session_id`) and backend, plus a random generation. One conversation has at most one live run (`docs/v4/parallel-runs.md:327`). Keep a bounded queue of eight and one in-flight operation per session, except `dialog` and `takeover`, which bypass the queue so they can unblock the operation a dialog holds [A8]. Fence stale writers with the generation. The port mints one operation ID per tool call. The driver deduplicates on it and reports `outcome_unknown` if it cannot prove completion. Never replay a mutation after disconnect.
6. **Run boundaries.** Refs, cursors and dialog IDs never survive a run boundary or a generation change. A terminal run event (`run.completed`, `run.failed`, `run.cancelled`, `run.interrupted`) reaches the browser service through `events.onAppend`, the way `takeover.onEvent` subscribes in `apps/web/src/server/compose.ts:1239`. That hook saves state, releases the run's connection, cancels in-flight machine commands and ends shared-tab grants. [G9]
7. **Peers.** [A15] Peer runs never attach to, list, resume or save a member conversation's browser. A peer run gets a disposable context with no saved state. The ancestry check from `packages/services/src/requests.ts:645-652` runs before every attach, not only on restore.

**Browser Run driver.** [O3, A9, G9] A Durable Object named `workspace:agent:conversation:browser_run` owns the conversation's live browser.

* It creates the session with `acquire(binding, { keep_alive })` and attaches with `connect(binding, { sessionId })`, so closing the Playwright handle only disconnects. Keep-alive is the Browser Run maximum, as a backstop only.
* It persists `sessionId`, generation, visited origins, the dirty flag, the last call time and the last checkpoint in `ctx.storage`, so eviction or a deploy loses nothing it needs.
* It holds the connection during a run and releases it on the run-end hook, after a save.
* Its alarm is set to the last agent call plus 10 minutes. At the alarm it reconnects, exports, saves, then closes the session itself with `Browser.close`. It never relies on Browser Run's inactivity timer, because each export command would reset it.
* While a takeover or approval is pending, the object sends a heartbeat every few minutes and moves the alarm, for at most 30 minutes. After that the request expires and the normal close runs.
* A quota error (the account default is 200 concurrent browsers) answers `busy`.

## Tool contract

Every name has the prefix `browser_`. Reject unknown fields. Opaque IDs are 1 to 96 ASCII URL-safe characters. `tabId` is optional everywhere. Without it, a call acts on the conversation's current tab: the tab most recently opened or acted on. [O6] A conversation's browser holds at most eight tabs. A shared-tab grant adds its tab to the run only, never to the conversation's tabs.

| Tool | Input besides tabId | Result | Ask default |
| --- | --- | --- | --- |
| capabilities | Empty object | Location, mode, enforcement level, supported operations, limits, takeover availability, recording status, restore status, login user | never |
| tabs | Empty object | Tabs with ID, sanitized origin, bounded title, loading state, current flag | never |
| new_tab | Optional url | New tab ID and origin | no |
| close_tab | None | Closed ID. Any run of the conversation can close a tab the conversation's browser opened | no |
| navigate | url, absolute http or https up to 2,048 characters | Origin, tab ID, document ID, summary up to 300 characters | no |
| history | direction `back` or `forward` | Origin and document ID | no |
| snapshot | Optional format `ax` (default) or `text`, optional rootRef and cursor | AX page, or legacy text and links | never |
| find | role or name required, both allowed, each up to 128 characters | Up to 20 matching nodes in document order with refs | never |
| click | exactly one of ref or selector | Receipt, navigation state, pending dialog ID | no |
| hover | ref | Receipt | no |
| type | ref, text of 1 to 10,000 characters | Receipt for inserting text at the caret | no |
| press | key from a fixed list: Enter, Escape, Tab, Shift+Tab, Backspace, Delete, arrows, Home, End, PageUp, PageDown, Space. Optional ref to focus first | Receipt, navigation state, pending dialog ID | no |
| fill | exactly one of ref or selector, value up to 10,000 characters including empty | Receipt | no |
| fill_secret | ref, secret name | Receipt. The value never appears in any Agentum output | yes, never Always allow |
| scroll | ref, or the page by up to 5 viewport heights in one direction | Receipt and scroll position | no |
| wait | load state, or a ref or role and name appearing, up to 15 seconds | Receipt or `timeout` | never |
| screenshot | None | Viewport PNG up to 2 MiB and a capture handle | no |
| evaluate | expression up to 4 KiB, 2 second deadline | JSON value up to 8 KiB or fixed error | yes |
| console | Optional cursor, level, limit 1 to 50 | Time, severity, scrubbed text up to 512 bytes each, next cursor, gap flag | never |
| network | Optional cursor, method, limit 1 to 50 | Time, request ID, method, origin, resource type, status, duration, failure category. No headers, paths, bodies or queries | never |
| upload | ref, library path, optional etag | Receipt with byte count | yes |
| dialog | action `inspect`, `accept` or `dismiss`. dialogId for a decision. Optional promptText up to 512 characters for accepting a prompt | Pending type, ID, scrubbed message, or decision receipt | accept: yes (key `browser_dialog_accept`), others never |
| gif | action `start`, `stop` or `cancel`. recordingId after start | Recording ID, then a capture handle, duration and frame count, or cancellation receipt | yes |

Takeover is not a browser tool. It goes through `request_human_takeover` with a browser target (see Human handoff).

**Legacy names.** [O6, A16, G17] The five existing names keep their names and gain the new optional inputs. That is one schema per name for every backend. Selectors are CSS selectors on every host, resolved by the engine. Browser Run also accepts Playwright selector syntax, because today's agents may use it. The MCP limits drop to the service limits, 500-character selectors and 10,000-character values (`packages/mcp/src/tools/browser.ts:16,75`, `rules.ts:9-11`). Snapshot defaults to `ax`. `format: "text"` keeps the old output. There is no version negotiation. Legacy navigate keeps accepting http (`rules.ts:100-105`). The five legacy tools keep today's no-ask default.

**Result caps.** An AX snapshot page is at most 200 nodes and 24 KiB. Console and network results are at most 16 KiB. Binary results (PNG, GIF) are returned as capture handles, never inline beyond the PNG cap.

**Refs.** Read the Chromium accessibility tree through the engine's CDP session. Flatten ignored wrappers and return `{documentId, revision, nodes:[{ref,parentRef,role,name,state}], truncated, nextCursor}`. Each name is at most 256 bytes. Cut at complete nodes and code points. Omit field values. Bind each random ref to run, generation, tab, frame, document, revision and backend DOM node ID inside the engine. Treat foreign frames as opaque. Cap retained nodes at 2,000 per tab. Reject expired cursors.

Before an action, the engine resolves the node again, checks origin, attachment, role, name, editability, visibility and hit target, scrolls it into view and dispatches input through CDP. It refuses obscured or changed targets. Refs are invalid after replacement, navigation, a new snapshot revision, action, takeover, reconnect or a new run. A stale ref returns `stale_ref`. Never fall back to matching text or coordinates.

**Dialogs.** [O minor, A8] With a `dialog` listener the page waits until the dialog is handled. The engine races the action against dialog arrival. If a dialog comes first, the action returns `dialog_pending` with the dialog ID and stays open in the engine. `dialog` decisions bypass the session queue. Once decided, the original operation completes and its outcome can be read once with `browser_dialog inspect`. While a dialog is pending, mutations other than `dialog` and takeover are refused. Never auto-accept.

Between runs nothing holds Browser Run. On reconnect the engine enables the Page domain and checks for an open dialog. If one is open it dismisses it with `Page.handleJavaScriptDialog` and the next call reports `dismissed_dialog`. B1 probes that a reconnect sees the dialog. If it does not, the fallback is that the first call after reconnect may time out once with `session_lost`, and the driver restarts the session from saved state.

**Events and media.** Subscribe before navigation. Keep the latest 200 entries per feed per tab, at most 64 KiB per feed. Record one viewport per run at 2 fps for at most 15 seconds, 800 pixels wide, 5 MiB encoded, in the engine. On Browser Run set an explicit `cpu_ms` limit in `wrangler.jsonc` after measuring 30 frames. Discard partial recordings on interruption. Transfer large data in verified chunks. Cap action time at 15 seconds and navigation at 30 seconds. Errors use stable codes: `denied`, `unsupported`, `busy`, `offline`, `session_lost`, `stale_ref`, `dialog_pending`, `dismissed_dialog`, `too_large`, `timeout`, `approval_required`, `outcome_unknown`. Exclude raw exceptions.

**Capabilities and enforcement level.** `browser_capabilities` reports one of three levels. `enforced` means the platform enforces destination policy, approvals and `fill_secret` rules against the agent. `advisory` means the agent also has a shell or desktop that can bypass them: machine private mode under `RunAs::Current`, and the VM, whose root can read every context. `shared` means a person's Chrome, where network isolation of the profile is impossible.

**Feature fallback.** Where a B1 probe fails, the fallback is fixed in advance. [O minor]

| Probe fails | Fallback |
| --- | --- |
| AX session identity across Browser Run reconnect | Refs only within one held connection. Rule 6 already requires a new snapshot each run |
| Held connection in the Durable Object | No `dialog_pending`, `gif`, console or network on Browser Run. Report them unsupported |
| Reconnect sees an open dialog | `session_lost` once and a restart from saved state |
| Browser Run per-origin restore | Restore cookies only on Browser Run and report `trimmed` for every origin |
| Chromium sandbox as `agentum-browser` in the VM | Run Chromium with `--no-sandbox` as `agentum-browser`. The VM is already one trust boundary |
| NSS trust of the egress CA in the VM | Disable credentialed destinations in the VM browser and report it |
| Pinned Chromium with pipe and sandbox on Ubuntu 24.04 | Refuse private mode on that host with a fixed fault |
| `DOM.setFileInputFiles` from the extension | No upload in shared mode |
| Download denial in shared mode before disk | Cancel and delete through `chrome.downloads`, and report the residual window |
| Hidden-tab screenshot in shared mode | The extension activates the granted tab in its window before capture, or answers `unsupported` |

## Approvals and requests

[O5, G2, A13] The service never makes a run wait mid-call. Every wait happens at the runtime's existing pre-call gate.

1. **Pass the input to the gate.** Extend `needs-approval` on all three runtimes to carry the tool input alongside the tool key: the Claude Code hook (`approvals.rs:171-190`), `pi-run-gate.ts` and the managed gateway. The browser service evaluates its input-dependent rules there, with the conversation's visited origins, dialog state and grants in hand. When a rule needs a person, the gate opens a normal request, routed to Needs you, and the runtime waits as it does today.
2. **Input-dependent rules.** A top-level navigation to an origin the conversation has not visited, when the agent's "new destinations" setting is on (default off for existing agents, on for new ones). `dialog` with `accept`. `fill_secret`. A shared-tab call with no grant (see Signed-in mode).
3. **Late discovery.** A click, key press or script can navigate to a new origin the gate could not predict. The engine intercepts every top-level document request (see Destination policy). An unapproved new origin fails the request, and the tool returns `approval_required` with the blocked origin and a request ID. The agent retries with `browser_navigate` after the request is answered. Nothing is replayed automatically.
4. **Binding.** An approval is consumed once and bound to run, operation, origin and a keyed digest of the input. It does not store raw arguments. Document and tab bindings lapse if the live browser is lost. Origin, operation and digest survive. The service revalidates at dispatch.
5. **Keys and labels.** Gateable keys are the tools with an ask default other than "never", plus `browser_dialog_accept`. Display labels for "never" tools live apart from gateable keys, so the "everything" ask level does not ask about reads (`packages/services/src/agent-profile/ask-before.ts:119-150,165-176`, `requests/ask-keys.ts:112-124`). Add `browserAsksByDefault` beside `desktopAsksByDefault` (`ask-keys.ts:48-81`). Always allow on `browser_navigate` never skips the new-destination rule. `fill_secret` cannot be always allowed.
6. **Who may change a rule.** Every persistent browser rule change, from `set_agent_ask_before`, the desk API's always-allow answer or anywhere else, is refused unless the actor is a member on a browser session. Enforce it in the requests service, where rules are written (`packages/services/src/requests.ts:1345-1362,1405-1415`, `packages/services/src/desk-api.ts:131-161,270-280`), not only in the MCP setter.
7. **Who may answer.** Any member answers requests for Browser Run, VM and private mode. Requests that touch a shared tab go only to the member who granted it.

## Computer transport

Reuse the authenticated computer channel. The protocol defines a 4 MiB frame limit, 256 KiB file chunks, hello capabilities and desktop gating (`packages/protocol/src/computer.ts:39-61,434-478`). The relay strips routing fields, routes desktop and exec operations, correlates pending IDs and checks leases (`computer-relay-core.ts:598-629,651-678,851-887`). Rust has Fault, OpResult and a dispatch branch for desktop operations (`apps/agentum/src/computer.rs:25-41,197-242,318-344`).

Add an optional versioned browser capability with modes and feature bits. Absence means disabled. Add `browser_open`, `browser_command`, `browser_blob` and `browser_end` to the typed union. Each carries the server-issued operation ID, run ID, conversation ID, profile ID, generation, grant epoch, deadline and validated payload. Strip client routing fields. Validate again in Rust, use OpResult and fixed Fault codes. Use ordered chunks with total size, offset and final SHA-256. Never send CDP across the relay.

**Pending ends.** [A10, G16] The server keeps a tombstone for every `browser_end` it could not deliver and sends it when the machine reconnects, before any `browser_open`. Rust refuses to open a profile ID or generation the server has superseded.

## Private mode on a machine

Require the owner flags `--allow-browser=private` and repeatable `--browser-origin`. Private mode is Linux only. On macOS the capability is absent. [G20]

* **Profile.** Each conversation's browser has an opaque profile ID minted by the server and replaced when the browser is ended. The folder is `paths.state(&instance).join("browser").join(<profile id>)`, created 0700 and owned by the daemon's user. [A10, G16] Rust deletes other profile folders of the same conversation before launch. Never copy base-profile data into it. Before first launch, set `session.restore_on_startup = 1` in its Preferences. Before a relaunch after a kill, write `exit_type: Normal`, or Chromium shows a crash prompt instead of restoring. [O13]
* **Binary.** The Playwright-pinned Chromium build, downloaded into `paths.state_root().join("chromium-<revision>")`, not Ubuntu's snap. Run the sandbox self-test against that exact executable with the pipe flags, not the PATH Chromium that `desktop.rs:454-476` checks today. On Ubuntu 24.04 the build's AppArmor profile is needed. Installing it needs root, so `agentum setup` names the `sudo` step. If the self-test still fails, refuse private mode with a fixed fault.
* **Display.** The browser draws on its own Xvfb display, separate from the run display, and kept across runs. `RunDesktop::release` never touches it. Agent desktop ops never address it.
* **Network.** The engine sidecar runs a local forward proxy (see Destination policy). Launch Chromium with `--proxy-server`, `--proxy-bypass-list=<-loopback>` and `--force-webrtc-ip-handling-policy=disable_non_proxied_udp`.
* **Lifetime.** At run end Rust keeps the browser running and drops the run's command channel. Rust records the time of the last browser command per profile. Its sweep closes the browser and deletes the folder 24 hours after that time, whatever the folder's mtime. `browser_end` or daemon stop closes the browser with CDP `Browser.close`, waits up to 5 seconds, then kills the process group. A restart relaunches from the profile on the next call.
* **Cap.** At most four live private browsers per machine. Opening a fifth closes the least recently used one cleanly. It relaunches from its profile on its next call. [O13]
* **Who can bypass it.** Under `RunAs::Current` a machine run's shell is the profile owner. It can read cookies, since Chromium's basic password store on Linux without a keyring is not encryption, and it can drive the browser display. So enforcement is `advisory`. Under `RunAs::AgentUser` the daemon runs as `agentum-<name>-svc` (`apps/agentum/src/service.rs:210-215`), the profile and display are out of the agent user's reach, and enforcement is `enforced`. The setup recommends `AgentUser` for private mode. [O11]

## Shared tab on a machine

Require `--allow-browser=shared-tab`, an origin list, the extension and local confirmation. Shared mode works on Linux and macOS with Google Chrome. Chromium as an Ubuntu snap cannot start an outside native host, so it is out of scope.

**Same user.** Chrome starts the native host as the user who runs Chrome. Shared mode requires the daemon to run with the same uid as Chrome. Compare uids, not the `RunAs` value, because a system install under sudo records `User(<name>)` for the same uid (`apps/agentum/src/service.rs:186-198`). [O minor]

**Connection.** Chrome 136 and later ignore debugging switches for the default data directory ([Chrome's remote debugging rules](https://developer.chrome.com/blog/remote-debugging-port)). Never restart the user's Chrome, copy its data or scan ports. Use [chrome.debugger](https://developer.chrome.com/docs/extensions/reference/api/debugger) on the granted tab and [native messaging](https://developer.chrome.com/docs/extensions/develop/concepts/native-messaging) with a pinned extension ID. Pair a per-profile random key with the daemon through a user-only local socket and a one-time challenge. Bind messages to a short-lived session nonce and an increasing sequence. A message from the native host to the extension is capped at 1 MB, so chunk every payload over 512 KiB in both directions. Expose no page messaging bridge.

**Grant handshake.** [G3]

1. A browser call in a run with shared mode and no granted tab reaches the approval gate (rule 2 above). The gate opens a `browser_grant` request with the workspace, agent, run, reason and allowed origins, routed to Needs you, and the runtime waits.
2. The server pushes the pending grant over the relay to Rust, and Rust to the extension, which shows a badge and the request in its popup.
3. The person switches to the tab they want and presses Grant in the popup. That is the local gesture. The extension checks the tab's origin against the allowed origins, attaches the debugger and reports the tab and a new grant epoch.
4. The server answers the request with the grant. The run proceeds.
5. The grant ends at run end, on Stop, detach, tab replacement, a disallowed navigation or lost heartbeat. The extension then detaches, clears buffers and the server revokes the epoch. The person's tab stays open.

**Operations in shared mode.** [A12] `new_tab` and `close_tab` answer `unsupported`. `navigate` stays within the granted origins. Never attach to incognito, another profile, unrelated tabs, browser settings, extension pages, password managers or browser UI. Downloads: the engine intercepts responses with `Fetch.enable` at the Response stage on the granted tab and fails attachment and non-inline document responses. It refuses clicks on `a[download]`. A download that still starts is cancelled and deleted through `chrome.downloads`, and the residual window is documented. Upload works only if B1 shows `DOM.setFileInputFiles` works from the extension, with the file staged by Rust.

**Distribution.** The extension lives in `apps/browser-extension`, with its own build and tests. It ships unpacked with a fixed `key` in its manifest, so the ID is stable, loaded in developer mode. No Web Store listing while Dom is the only user. The Rust package installs the native host manifest for Google Chrome on Linux and macOS.

A process with shell or file access as the profile owner can bypass the extension. Dom accepts this (decision 2). The grant popup says once that a shared tab carries the account's permissions, and that a site can use the person's existing login and change server state.

## VM execution and sleep

Add a typed browser RPC alongside exec in `durableVm`, `VmSession` and `vm-core`. Extend `VmContainer.exec` to pass stdin (`vm-core.ts:132-148`), as `Container.exec` already allows. A fixed helper takes structured input over stdin and talks to the supervisor over a private Unix socket. Never interpolate arguments into shell commands or expose a debugging port. Replies larger than the exec output cap (`vm-core.ts:643-644`) come back in chunks.

**Image.** [A11, G15] Set `PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright` before `playwright install --with-deps chromium`, and `chmod -R a+rX` it. Install the supervisor and its Node dependencies in `/opt/agentum-browser`. Create the user `agentum-browser`. The supervisor launches Chromium as that user with `chromiumSandbox: true`, because Playwright's default is false, and verifies the sandbox is on.

**One process, many contexts.** One Chromium serves the VM. Each conversation gets its own context, restored from saved state. Temporary files live under `/workspace/browser`, outside the snapshotted home and outside any run's `TMPDIR`. The supervisor deletes a conversation's context on `browser_end` and everything under `/workspace/browser` on sleep. Size the number of open contexts from measured memory in B1 and answer `busy` beyond it.

**One interception client.** [O minor] The supervisor uses the engine's own CDP `Fetch` handling and never Playwright's `route`, so a paused request has one owner. It auto-attaches to iframes, popups (paused before their first request) and workers. Service workers are blocked in VM contexts.

**Trust.** The VM trusts the egress CA through `update-ca-certificates` and `NODE_EXTRA_CA_CERTS` (`vm-core.ts:99-107,637`). Chromium reads NSS. The supervisor adds the CA to `agentum-browser`'s NSS database with `certutil` at start. Treat the shared VM as one trust boundary. Root can read every context's live cookies. Never bring a personal profile here. Decision 4 allows evaluation and credentialed destinations in the shared VM.

**Credentials from the browser.** [O1, A1, G1] The container intercept cannot tell Chromium from `curl`. So the rule fails closed:

* When an agent's VM has the browser on, `SecretsOutbound` refuses every tokenless request to a credentialed host, whatever the number of live runs. Add `requireToken: true` to the VM's outbound props, set from the agent's browser setting. The VM prompt already tells commands to send the header (`vm-tools.ts:36`), so shell tools keep working.
* The engine adds the run's token, per hop, in `Fetch.requestPaused`, in two cases only. First, a top-level navigation the agent asked for in this run, bound to that one navigation and its approved destination. Second, a request whose frame's committed document origin equals the credentialed origin, tracked from `Page.frameNavigated`, because `Fetch.requestPaused` carries no initiator. It strips any token a page supplied. Between runs it adds no token.
* Anything the engine does not pause, WebSockets included, carries no token and is refused by the platform.
* The browser does not start until the outbound policy reports installed. Today VM startup can warn and continue (`vm-core.ts:510-534`).
* B4 tests: a hostile page posts to a credentialed host and is refused. A hostile page opens a WebSocket to it and is refused. A redirect to a decoy sends no token to the decoy. A background tab while another conversation owns the only live run gets nothing.

**Sleep.** Scratch disappears on sleep and the alarm coordinates idle shutdown (`vm-port.ts:7-15`, `vm-core.ts:949-981`). Real tool calls count as activity. The 30-second alarm pulls exports of dirty contexts one at a time, through `container.exec` directly, not through `active()` or `call()`, so export never bumps `lastActivity` (`vm-core.ts:564-591`). Before the idle snapshot it pulls all of them, then closes the browser. The container's own inactivity timeout (`vm-core.ts:337,522`) can kill it without the hook. That is a crash, reported as degraded durability. `VmSession` writes states through the browser-state service in `packages/services`.

## Destination policy and data

**Destination policy.** [O8, O9, A2, G5, G6] Start with the URL checks in `packages/services/src/browser/rules.ts:78-128`. Intersect workspace, agent, owner and session allowlists. Deny wins. No allowlist means any public origin, as today. Normalize scheme, IDNA host, trailing dot and port. Reject userinfo, non-web schemes, private, loopback, link-local and metadata addresses.

* **Every host.** The engine intercepts every top-level document request, including redirect hops, popups (paused before their first request), `new_tab`, history, key presses and script navigation, with `Fetch.requestPaused`. It checks the origin against the allowlist and the new-destination rule before the request leaves. Playwright's `page.route` is not used, because it misses redirect hops.
* **VM and private mode.** Chromium's only way out is a local forward proxy in the supervisor or the sidecar, bound to loopback with a per-launch credential. The proxy resolves names, filters the resolved address against the private, loopback, link-local and metadata ranges, then connects to that address. That defeats DNS rebinding. It also enforces the hostname allowlist for subresources, WebSockets and every other connection.
* **Browser Run.** When the conversation has an allowlist, the session is acquired with Browser Run [Guardrails](https://developers.cloudflare.com/browser-run/features/guardrails/) built from it, which restrict every request to the allowed hostnames. Guardrails are fixed per session, so an allowlist change ends the live browser and restores into a new one. A Worker does not resolve DNS (`rules.ts:69-77`), so Browser Run checks hostnames, not addresses. It runs on Cloudflare's network and has no private network to reach.
* **Shared tabs.** Top-level checks as above, plus origin and document checks before dispatch and before returning results. The profile's network cannot be isolated.

**Downloads.** Denied by default. VM and private mode deny with `Browser.setDownloadBehavior`. Browser Run has no file system to write to. Shared mode is described above.

**Data access.** Treat CDP as full control of the browser. Never offer arbitrary protocol, cookie, storage, password manager, autofill, browser permission or file chooser access. Evaluation can read page secrets and send authenticated requests. It goes through ask-before and ends the session on timeout.

**fill_secret.** [O4, A3, G8]

* The secret must be granted to the agent and allowed under the run's scope, through the same check as `packages/services/src/secrets.ts:789-831,847-862`.
* It must be an `env` secret with a non-empty `allowedHosts`. Proxy secrets are refused, because typing them would put them where today they never go.
* The engine checks at dispatch, and again right before inserting text, that the target is an editable input in a frame whose committed origin is HTTPS and matches `allowedHosts`.
* Screenshots, recording and console capture pause while the value is typed. Known secret values are scrubbed from every Agentum output. The site itself receives the value and may show it. That is the point, and it is why the host check matters.
* On the VM the value passes through a process root can read, so the VM's enforcement stays `advisory`.
* There is no rule that sensitive fields need `fill_secret`. Plain `fill` still works on any field, as today. `fill_secret` is the way to use a stored secret without the model ever seeing it.

**Uploads.** [G14] `upload` takes a library path, with or without the `/library/` prefix, and an optional etag, the way the library tools address files (`packages/mcp/src/tools/library.ts:67`). The server checks `canReadAt`, resolves the current version's SHA-256 and blob, binds that digest into the approval, checks MIME allowlist, a 10 MiB cap and that the target is a file input, then streams those exact bytes to the engine. The engine stages them under a random name and deletes them after use.

**Outside input.** Apply the provenance rule from "Agent connections" in `CLAUDE.md`. Wrap all page-derived material, including images, labels, logs, URLs, dialog text and evaluation results, as untrusted browser tool data with origin and tab ID. Never promote it to a member message, peer identity, instruction or approval.

**Audit.** Keep `browser.action` with actor, workspace, agent, run, action, host and outcome (`service.ts:84-97`). Add mode and fixed reason codes. Record grant, denial, takeover, revocation, restore, save failure and end. Never log titles, text, selectors, values, scripts, refs, file names, paths, queries, tokens, headers, images or driver errors. Remove full `currentUrl` writes. The Rust audit logger excludes browser payloads (`apps/agentum/src/computer.rs:200-308`). Apply the same redaction to request rows, traces, crash logs and persisted tool transcripts.

**Captures.** [A14, G13] Screenshots and GIFs are not library files. They go to the `BROWSER_STATE` bucket under `captures/`, with a row in a new `browser_captures` table holding workspace, agent, conversation, run, kind, size, SHA-256 and `expires_at` 24 hours out (decision 5). An authorized route serves them to members who can read the conversation, and refuses past `expires_at` whether or not the sweep has run. "Keep" copies the capture into the library at `agents/<slug>/browser-captures/<file>` as a normal file, with normal retention, then lets the capture expire. The legacy `browser_screenshot` uses the same path, so it stops writing to the task library.

## Human handoff

[O10, A4, A5, G2] Takeover reuses `request_human_takeover`. The request gains a discriminated target: `{ kind: "computer", machineId }` as today, or `{ kind: "browser", conversationId, backend }`. Change the protocol schema, dedup (by conversation for browser targets), the lease and the stream to use the target (`requests.ts:66-74`, `packages/services/src/requests.ts:645-657,712-729`, `packages/services/src/takeover.ts:29-140`). Agents without a computer can then ask for a browser takeover.

Every runtime gets the tool and waits:

* Cloud and managed runs already suspend on it (`pi-run-gate.ts:316-356`, `managed/gateway.ts:366-392`).
* Claude Code machine runs: `POST /:runId/requests` accepts `kind: "takeover"` (`machine-runs.ts:191-214`), and the agentum client long-polls the request the way it waits on approvals.

A member claims the pending request atomically before any control opens. The claim binds conversation, generation and target. Hand back is accepted only from the same member, and the request completes only after access is revoked.

* **Browser Run.** After the claim, the server mints a Live View link with a short `expiresInMs` ([Live View](https://developers.cloudflare.com/browser-run/features/live-view/)) and shows it on an Agentum page only to the claiming member. The link is a bearer credential to full DevTools while it lives, including cookies. On hand back, cancel or expiry, the object saves state, closes that target and continues in a fresh target restored from the save, so any open viewer, copied or not, sees a dead target.
* **Machine private mode.** The desktop route gains a `browserProfile` viewer target, authorized only against an active browser takeover lease held by the signed-in member. The relay stamps a server-only routing field, stripping any client copy, and Rust dispatches `desktop_screenshot`, `desktop_input` and clipboard ops to that profile's display. Agent principals can never set it. (`apps/web/src/server/routes/desktop.ts:55-58,223-245`, `computer-relay-core.ts:600-629`, `computer.rs:318-355`.)
* **Shared tab.** The person already has the tab. The extension detaches, the person acts in Chrome, and a regrant follows the grant handshake.
* **VM.** No takeover. Logins on the VM use `fill_secret`. A login that needs a person belongs on Browser Run or a machine.

For all of them: freeze agent operations before showing control, drain or cancel in-flight actions, discard pending captures, and pause listeners and recording. On hand back, rotate the generation, recheck the destination and require a new snapshot. Never resume on a timer. A takeover sets the saved state's login user to the claiming member.

## Saved browser state

A conversation's browser must survive a coffee break (decision 3). The platform never puts saved state in events, logs, the library or tool results, and stores it only encrypted. An agent with `evaluate`, a shell or desktop input on the same host can still reach live session secrets. That is the real boundary, and `browser_capabilities` reports it as the enforcement level.

| Backend | Where the state lives | Who can read it |
| --- | --- | --- |
| Browser Run | Encrypted blob in the `BROWSER_STATE` R2 bucket, its key wrapped in D1 | The Worker, with `SECRETS_KEY` |
| Linux VM | Same store. The live context sits in the supervisor | The Worker. Root in the VM while the context is live |
| Machine, private mode | The profile folder on that machine. D1 keeps a metadata-only row | The daemon's user |
| Machine, shared tab | The person's own Chrome. Agentum saves nothing | The person |

**Whose login.** [O minor, G8] `browser_states.login_user_id` is the member who last claimed a takeover, or who approved a `fill_secret`, or the run's `onBehalfOfUserId` when `fill_secret` ran without asking. It may be null. `browser_capabilities` shows it. Any run of the conversation restores the state. Peer runs never do.

**What a saved state holds.** Cookies (HttpOnly included), localStorage and IndexedDB per origin, the list of origins, the open tabs (URL and order) and the current tab. sessionStorage, open forms, history and scroll position are lost when the live browser goes. URLs and origins live only inside the encrypted blob. That retires `browser_sessions.current_url` (`packages/db/src/schema/agents.ts:98`).

**Format.** Use Playwright's storage state format and its value serializer for IndexedDB, which keeps database versions, object store key paths, `autoIncrement`, indexes and typed values. Port the serializer into the engine, since `@cloudflare/playwright` 1.3.5 has `storageState({ indexedDB })` but no `setStorageState`. Skip non-extractable `CryptoKey` records and mark their origin in `trimmed`.

**Export and restore.** [O2, A7, G4] Both follow Playwright's own implementation ([browserContext.ts](https://github.com/microsoft/playwright/blob/main/packages/playwright-core/src/server/browserContext.ts)):

* For each saved origin, open a hidden page, intercept a request to that origin with a locally served blank HTML document so no request leaves, navigate to it, run the storage read or write with `Runtime.evaluate` and await every IndexedDB transaction, then close the page. Restore does this for every origin before reopening any real tab. No init script is used.
* Cookies go through `Network.getAllCookies` and `Network.setCookies`.
* Export builds the blob origin by origin with a running byte count. The cap is 8 MiB for the whole serialized state, cookies and localStorage included. An origin whose storage would pass the cap is left out and listed in `trimmed`, and cookies always come first.
* The origins list is stored inside the blob and seeded from it on restore, so an origin the restored browser did not visit stays in the next export.
* On the VM, Playwright 1.65.1 can restore with `newContext({ storageState })`. The engine path is still used so both backends share one format and one cap.

**When it saves.** Saves happen on navigation, tab close, run end (before release), hand back, a 30-second dirty timer during a run, and at the idle alarm before close. The dirty flag comes from a cheap hash of cookies and localStorage, not only from agent writes, so token rotations by the page are caught. Exports run one at a time per host. The last successful checkpoint time is stored. A failed save is recorded in the audit log, and `browser_capabilities` reports degraded durability until the next success. [A9]

**Encryption.** Reuse `packages/services/src/crypto.ts`: AES-GCM 256 under `SECRETS_KEY`, with workspace, table, row and field as additional data in that order, and `SECRETS_KEY_PREVIOUS` for rotation (`crypto.ts:1-18,95-103`). Envelope encryption, because the blob is large:

1. Each save makes a fresh random 32-byte data key and a fresh 12-byte IV. The object is `IV || ciphertext`.
2. The blob's additional data is `[workspaceId, "browser_states", rowId, String(version)]`.
3. The data key is wrapped with `encryptSecret` under `{ workspaceId, table: "browser_states", rowId, field: "data_key:<version>" }`.

**Versions.** [O7, A6, G19] Store each version as an immutable row in `browser_state_versions`: row ID, version, wrapped key, the ID of the `SECRETS_KEY` that wrapped it, byte size, SHA-256, R2 key, generation and created time. `browser_states` holds the current version pointer, the generation, `trimmed`, `login_user_id`, last call, last checkpoint, `updated_at` and `expires_at`. A save:

1. inserts the new version row, marked pending;
2. puts the object in R2;
3. promotes the pointer with a conditional update that succeeds only if the row's generation is unchanged and the pending version is the one expected;
4. then deletes older versions and their objects.

A crash at any step leaves the previous version current. "Forget browser" bumps the generation, so a late save cannot promote. The sweep deletes pending versions older than an hour and R2 objects with no version row.

Reads: if the current version fails authentication or its hash, try the previous version. Delete the state only when every version fails authentication. A transient R2 or D1 error answers `session_lost` and deletes nothing.

**Rotation.** Rotation does not re-encrypt blobs. When a browser call extends `expires_at` and the current version's data key was wrapped under the previous `SECRETS_KEY`, the service re-wraps that small key under the current one. So `SECRETS_KEY_PREVIOUS` can be retired 24 hours after a rotation.

**Deletion.** Deleting the version rows stops Agentum from reading the state at once. D1 Time Travel and any `wrangler d1 export` backup keep the wrapped keys for their retention window, and with the R2 object and `SECRETS_KEY` a state could be recovered until then. Dom accepts that window.

**Machine, private mode.** The profile folder holds everything, and Chromium's own session restore brings tabs and session cookies back. Nothing travels to the Worker. The D1 row holds only metadata: profile ID, generation, login user, last call. Protection is file permissions plus the machine's disk encryption, the same as the existing base profile.

**Lifetime.** `expires_at` is the last browser call plus 24 hours. A tick job registered in `apps/web/src/server/tick/registry.ts` and `tick/jobs.ts` deletes expired states, their versions and objects, abandoned pending versions, orphaned objects and expired captures, and queues `browser_end` tombstones for machines. Crons run only in production (`apps/web/wrangler.jsonc:81-83,146`), so every read refuses a state or capture past `expires_at`, and staging relies on that. Archiving the conversation (`packages/services/src/sessions.ts:1062-1077`), archiving the agent, revoking the computer, changing location, mode or machine, or "Forget browser" ends the browser and deletes at once. No MCP tool can read, export or keep a saved state.

**Tests.** Unit: round trip, tampered ciphertext, wrong row, replayed version, wrapped key from another version, rotation re-wrap, 8 MiB cap across cookies and storage, typed IndexedDB values, crash after each save step, Forget racing a save, previous-version fallback, transient error keeps the state, expiry on read with the cron off, no state field in events or tool results. Rust: profile path under the instance, survival across run end, kill and relaunch restores a session cookie and two tabs, sweep by last-command time, LRU cap, tombstone on reconnect. End to end: log in to a fixture site that keeps its token in IndexedDB, with `fill_secret`. Let the Browser Run idle alarm close the session and the VM sleep. Send another message and check the agent is still logged in on the same tabs. On Browser Run, also log in through a Live View takeover.

## Settings and build pieces

* **Settings.** [O14, G12] Add `browserLocation` (`browser_run`, `vm`, `machine`), `browserMode` (`private`, `shared_tab`) and `browserNewDestinations` to runtime config. `assertRuntimeConfig` refuses any change to `browser*` keys through the generic `agents.update`. A new `agents.browserSettings` procedure, open to the agent's owner or an org admin on a browser session, validates them against the agent's VM and machine and ends the conversation browsers when location or mode changes. `BrowserSwitch` moves to that procedure. A `machineId` change on a machine-located agent, including through `update_agent` (`packages/mcp/src/tools/admin.ts:207-229`), ends its browsers too.
* **Durable Object.** [G7] Register the Browser Run conversation class in the top-level `exports` map of `apps/web/wrangler.jsonc` (`{ "type": "durable-object", "storage": "sqlite" }`). Do not add a `migrations` array, which cannot coexist with `exports` (`wrangler.jsonc:57-58`). Add its binding to `durable_objects.bindings` at top level, `env.staging` and `env.staging.previews`. The `BROWSER_STATE` R2 binding goes in the same three places.
* **Schema.** Add `browser_states`, `browser_state_versions` and `browser_captures` in `packages/db/src/schema/browser.ts`, because a foreign key to `sessions` from `agents.ts` is a circular import (`docs/v4/parallel-runs.md:446-453`). Drop `browser_sessions`. Run `bun run generate` and commit `migrations/` with `meta/`. This supersedes the per-agent browser row in `parallel-runs.md`.
* **UI.** The profile gets a location picker. The conversation gets a "Forget browser" control and a capability line. Grant, takeover and approval items reach Needs you through `desk.railSources`. No new page.
* **Packaging.** The container image gets `/opt/ms-playwright`, `/opt/agentum-browser`, the `agentum-browser` user and `certutil`, then a rebuild. The agentum release gets the engine sidecar binary, the Chromium download, the AppArmor profile and native host manifests. `apps/agentum/Cargo.toml` needs no `gif` feature, because the engine encodes GIFs. The extension builds from `apps/browser-extension`.
* **End-to-end scripts.** `scripts/e2e/browser-vm.ts` drives the VM supervisor against fixture sites. `scripts/e2e/browser-extension.ts` drives Chrome for Testing with a throwaway profile on a virtual display, because branded Chrome 137 and later ignore `--load-extension`. `scripts/e2e/browser-conformance.ts` runs the engine suite against every host.

## Delivery and acceptance

The whole design ships as one build. The rows are build phases, each one task file under `docs/tasks`, not separate releases. Run `bun run test` from the root and `cargo test` in `apps/agentum` as applicable. Use synthetic sites and throwaway profiles.

| Task | Deliverable | Checks |
| --- | --- | --- |
| B1 | Probes that settle the fallback table | Browser Run: AX identity across reconnect, held connection, dialog on reconnect, Live View mint and target close, Guardrails, per-origin export and restore of a Firebase-style IndexedDB login. VM: sandbox as `agentum-browser`, NSS trust, memory per context, proxy with WebSocket. Extension: native framing, wrong IDs, `DOM.setFileInputFiles`, download interception, hidden-tab capture. Machine: pinned Chromium with pipe and sandbox on Ubuntu 24.04 |
| B2 | Contracts, registry, engine core and conformance suite, approvals through the gate, session fencing, settings procedure | Unit-test legacy schemas, current-tab rule, deny precedence, gate input rules, approval binding, rule-change refusal over OAuth and desk keys, assistant exclusion. Conformance suite on a local Chromium. Rust-test shared wire fixtures |
| B3 | Browser Run object, Guardrails, saved state and versions, Live View takeover | Unit-test the idle alarm close, eviction, save versions and crash steps. Run legacy flows and a two-tab form across runs, idle close and a modal. Verify artifact and PDF isolation |
| B4 | VM supervisor, proxy, fail-closed tokens, lifecycle and saved state | Run Chromium in the built image with concurrent conversations, denied hosts, the hostile page and WebSocket tests, redirect to decoy, sleep, wake and cleanup |
| B5 | Machine sidecar, private Chromium, proxy, display takeover, tombstones | Rust-test flags, profile paths, survival across run end, LRU cap, sweep, tombstones, chunk digest, cancellation. Take over one browser and verify no agent input or capture during the hold |
| B6 | Shared tab with grant handshake | Rust-test pairing, replay, uid check, 1 MB chunking, lost heartbeat. Verify real Chrome sign-in reuse, the grant flow from Needs you, Stop, origin change, hidden unrelated tabs, no access from a second run, approvals routed to the granting member |
| B7 | Input-dependent rules, late `approval_required`, press, hover, scroll, history, wait, diagnostics on every host | Conformance suite on all hosts. Hostile page instructions, changed forms, denied download, console, network and dialog decisions |
| B8 | Uploads, GIF, evaluation, `fill_secret`, captures | Unit-test upload by path and digest, `fill_secret` grant, scope, mode and host checks, value scrubbing, capture expiry on read and Keep. Verify a reflecting fixture and absence of sensitive content from durable logs |

## Decisions (Dom, 16 Dec 2026)

1. Build everything in one go. No first release, no read-only phase. Phases B1 to B8 are build order only.
2. No OS account separation and no browser-only client on personal machines. Shared-tab mode runs on a same-user machine.
3. Browser state belongs to the conversation, not the run or the agent. Today `browser_sessions` is keyed by agent (`packages/db/src/schema/agents.ts:93-102`) and Browser Run drops the tab 150 seconds after the last call (`packages/services/src/browser/rules.ts:13-20`). The new design keeps a conversation's tabs, logins and storage across follow-up messages and breaks, restores them when the live browser has gone, and keeps parallel conversations of one agent apart.
4. No separate VM per run for sensitive browser jobs. Everything runs in the agent's shared VM.
5. Saved screenshots and GIFs expire after 24 hours unless kept explicitly.

## Choices made in the revisions

The reviews left these open. Each picks one answer in line with decisions 1 to 4. Dom can overturn any of them.

1. Logins: `fill_secret` with grant, scope and host checks on every backend. Live View takeover on Browser Run, display takeover on Linux machines, Chrome itself for shared tabs. No human takeover on the VM.
2. Any run of the conversation may use a saved login. The state records whose login it is. Peer runs never attach.
3. Existing Browser Run agents keep today's no-ask behaviour for the five legacy tools.
4. Machine private mode is `enforced` only under `RunAs::AgentUser`. Under `RunAs::Current` it works and reports `advisory`.
5. The VM runs one Chromium with a context per conversation.
6. A dedicated R2 bucket for saved state and captures. Captures are not library files until kept.
7. Deleted states stay recoverable from D1 Time Travel and backups for their retention window.
8. The extension ships unpacked with a fixed key, for Google Chrome on Linux and macOS.
9. One TypeScript engine in four hosts. The machine runs it as a compiled sidecar, not a Rust port.
10. A VM agent with the browser on requires the egress token on every credentialed request, including from its shell.
11. Live View links are bearer credentials while they live. Closing the target on hand back is the revocation.
12. Snapshot defaults to `ax` with no version negotiation.
