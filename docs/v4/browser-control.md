# Browser control on Agentum computers

Revision 4, 16 Dec 2026. Revision 2 answered `docs/reviews/browser-control-spec.md`. Revision 3 answered the first council round (`docs/reviews/browser-control-council.md`). This revision answers the second round (`browser-control-council-{opus,astra,gemini}-r2.md`). Tags point to findings: [O4] is Opus round 1 finding 4, [A2-3] Astra round 2 finding 3, [G2-1] Gemini round 2 finding 1, [O2-N1] Opus round 2 finding N1.

## Decision

Keep one Browser switch and one set of MCP tools. Add an explicit location choice. Keep Browser Run as the default for existing agents. Offer the agent's Linux VM or its paired computer only when available. A computer owner can offer two modes.

* **Private Chromium** runs a Chromium that belongs to the conversation, on a Linux machine, with its own profile folder. Rust owns the process. Use this for unattended work.
* **Share a Chrome tab** lets a person work with a site where they already signed in. Ship a Chrome extension and a native messaging bridge to Rust. The person picks a tab in Chrome and grants it to one run.

Keep the VM headless. Build the full tool set on every backend in one go, with no staged or read-only release. Report which operations a session supports through `browser_capabilities`. Never silently switch browsers when a grant expires, a VM sleeps or a driver lacks a feature.

A conversation's browser lives as long as the conversation uses it (decision 3). Tabs, cookies and storage survive the end of a run, a break and the loss of the live browser. They expire 24 hours after the last browser call.

## What changes

All repository references below use paths relative to the checkout. This table describes the starting point.

| Area | Evidence and consequence |
| --- | --- |
| Selection | The profile switch writes `runtimeConfig.browser = false` through the generic `agents.update` (`apps/web/src/components/agent/profile/browser-switch.tsx:26-31`, `profile-logic.ts:168-184`). `runtimeConfig` is free JSON, written by `agents.create`, `agents.update` and activation, and `assertOwnerOnlyFields` checks only `subagents` and `handsTo` (`packages/services/src/agents.ts:73,91-122,202-213,1027-1075`). Runs get a browser unless explicitly disabled (`apps/web/src/server/mcp/ports.ts:192-204,395-401`). |
| API | Five tools with `z.strictObject` schemas accept URLs and selectors (`packages/mcp/src/tools/browser.ts:16-103`). `ASSISTANT_EXCLUDED_TOOLS` lists them by name (`packages/mcp/src/assistant.ts:7-32`). `/mcp` is stateless per request (`apps/web/src/server/routes/mcp.ts:448-554`). |
| Browser Run | The adapter uses `@cloudflare/playwright` 1.3.5 (`apps/web/package.json:38`), whose `acquire` sends only `keep_alive` (at most 600,000 ms), `recording` and `lab` (`index.d.ts:101-107`), and acts on `pages()[0]` of a persistent connection (`apps/web/src/server/browser-run.ts:22-37,42-77,106-126`). The native binding has `acquire({ keepAlive, guardrails, liveViewUrlExpiresInMs })`, `connectSession`, `getLiveView` and `closeSession` (`apps/web/worker-configuration.d.ts:11966-11994,12014-12019,12284-12306`). |
| Lifetime | The service reconnects by agent and releases after each action (`packages/services/src/browser/service.ts:58-83,98-122,187-192`). Keep-alive is 150 seconds (`packages/services/src/browser/rules.ts:13-27`). The service saves the full current URL (`service.ts:36-41,84-97,161-183`) and writes screenshots to the task library (`service.ts:234-249`). |
| Approvals | Claude Code calls `needs-approval`, which returns `{ required }`, then opens the request itself as `approval` or `question` with input cut at 8 KiB (`apps/agentum/src/approvals.rs:171-248`, `apps/web/src/server/routes/machine-runs.ts:173-235`). Cloud runs cache a rule per run and key for 30 seconds (`apps/web/src/server/pi-run-gate.ts:196-205,270-283`). Managed runs send a static per-tool `permission_policy` to Anthropic at session setup and route non-approval answers to `sendCustomToolResult` (`packages/services/src/managed/gateway.ts:249-265`, `managed/service.ts:1395-1452,1547-1560`). |
| Takeover | `request_human_takeover` exists for cloud and managed runs with a desktop (`apps/web/src/server/pi-run-computer.ts:1-6`, `pi-run-gate.ts:316-356`, `packages/services/src/managed/gateway.ts:366-394`). Claude Code has none. The request, dedup and lease key on a machine ID (`packages/protocol/src/requests.ts:66-74,228-240`, `packages/services/src/requests.ts:602-614,645-657,712-729`, `packages/services/src/takeover.ts:29-140`). |
| Run events | Runs write terminal events (`run.finished`, `run.failed`, `run.cancelled`, `run.interrupted`) through their own events instance (`packages/services/src/runs.ts:708,2442,2558,3130`). Desktop release listens on both `runs.onEvent` and `events.onAppend` (`apps/web/src/server/compose.ts:1240-1244`). Listeners run inside the appending request and must be quick (`packages/services/src/events.ts:240-265`). |
| Machine | Rust starts Xvfb only on Linux (`apps/agentum/src/desktop.rs:377,419-453`). `RunDesktop::release` kills browsers on the run profile (`apps/agentum/src/desktop/runs.rs:54-63`). Desktop ops route by run ID (`apps/agentum/src/computer.rs:318-355`, `computer-relay-core.ts:600-629`). `Paths` has a `state_root` field and `state(instance)` (`apps/agentum/src/instance.rs:251,290-298`). The paired computer of a cloud agent changes through `machines.assignComputer` (`packages/services/src/machines.ts:1007-1055`). |
| VM | The image installs Chromium as root under `/root` and lacks `libnss3-tools`. VM commands do not inherit Dockerfile `ENV` (`apps/web/container/Dockerfile:11-30`, `vm-core.ts:121-130,634-639`). The intercept is per host for the whole container and books a tokenless request to the only live run (`vm-session.ts:96-107`, `secrets-outbound-run.ts:120-159`). The raw egress token lives only in `PiRun`, which sends `VmSession` its hash and logs a failure instead of failing (`apps/web/src/server/pi-run.ts:1049-1071`, `vm-core.ts:487-493`). The CA file appears on the first intercept (`vm-core.ts:484-497`). |
| Secrets | A secret is granted per agent, is `env` (with `allowedHosts`) or `proxy`, and is filtered by run scope (`packages/services/src/secrets.ts:154-205,789-831,847-862`). `crypto.ts` decrypts with the previous key silently and has no key ID (`packages/services/src/crypto.ts:125,155-221`). |

## One service, one engine, four hosts

Follow the "Services and tRPC" and "Database" sections of `CLAUDE.md`. No MCP tool can pair, grant, widen or approve access. Leave A2A untouched.

1. **Registry.** Put strict request, reply and capability unions in `packages/protocol`. Generate tool definitions and `ASSISTANT_EXCLUDED_TOOLS` from one registry. List the full browser tool set for every run that has a browser. Answer `unsupported` or `denied` at execution and report the live set through `browser_capabilities`.
2. **Engine.** One TypeScript package, `packages/browser-engine`, does all page work over raw CDP: refs, actionability, AX, dialogs, event buffers, network interception, `fill_secret`, uploads, GIF encoding, storage export and restore. Its transport is `{ send, on }` for a browser-level CDP connection with flat sessions. No Playwright library touches a controlled browser, because Playwright auto-attaches and resumes targets on its own [A2-3]. Four hosts:
   * the Browser Run Durable Object, over the native binding's `connectSession`;
   * the VM supervisor, over `--remote-debugging-pipe` to a Chromium it launches itself (Playwright supplies only the binary);
   * the machine, as a sidecar built with `bun build --compile` and shipped in the agentum release. Rust launches Chromium with the pipe and passes its descriptors to the sidecar. If B1 shows the sidecar cannot adopt the inherited pipe descriptors, Rust bridges the pipe to the sidecar over a private Unix socket [G2-12];
   * the Chrome extension, over `chrome.debugger` on the granted tab.
   A conformance suite runs the same fixture flows against every host from B2 on.
3. **Controller.** [A2-3] The engine owns target creation for the whole browser. It calls `Target.setAutoAttach` with `waitForDebuggerOnStart: true` and `flatten: true`, installs `Fetch`, `Page` and `Runtime` handling on each new target, then resumes it with `Runtime.runIfWaitingForDebugger`. So no popup, iframe or worker sends a request before the engine controls it. The engine keeps that control for the browser's whole life, between runs included (see Browser Run driver). If control lapses, the engine treats the browser as uncontrolled: it saves, closes it and restores into a new one on the next call.
4. **Drivers.** A driver has open/resume(scope), capabilities, execute(command), save, release and end. Release drops a run's claim. End destroys the conversation's live browser and saved state. Artifact testing and PDF export keep their own browsers (`browser-run.ts:157-208`).
5. **Checks.** Before every call, authorize `browser.action` and verify the live run, workspace, agent, assignment, settings, grant epoch and approval. Pin location and mode on the conversation's first browser call. A change of location, mode or the agent's machine ends the conversation's browser and drops its saved state.
6. **Sessions.** Key sessions by workspace, agent, conversation (`runs.session_id`) and backend, plus a random generation. One conversation has at most one live run (`docs/v4/parallel-runs.md:327`). Keep a bounded queue of eight and one in-flight operation per session. `dialog` decisions bypass the queue so they can unblock the operation a dialog holds. Fence stale writers with the generation. Never replay a mutation after disconnect. Report `outcome_unknown` when completion cannot be proven.
7. **Run boundaries.** [O2-N4, A2-2, G2-4] Refs, cursors and dialog IDs never survive a run boundary or a generation change. The browser service listens on both `runs.onEvent` and `events.onAppend`, like desktop release, for `run.finished`, `run.failed`, `run.cancelled` and `run.interrupted`. The listener only records the run's end (bumps the run fence in D1, revokes any shared-tab grant epoch) and notifies the owner of the live browser: the Durable Object, `VmSession`, or the machine over the relay. The owner then saves and releases in its own invocation. Every step is idempotent. The tick job compares live claims with durable run status and finishes any end a listener missed.
8. **Peers.** Peer runs never attach to, list, resume or save a member conversation's browser. They get a disposable context with no saved state. The ancestry check from `packages/services/src/requests.ts:645-652` runs before every attach.

**Browser Run driver.** [O3, A2-1, G2-3, O2-N3] A Durable Object named `workspace:agent:conversation:browser_run` owns the conversation's live browser.

* It acquires with the native binding: `env.BROWSER.acquire({ keepAlive: 20 minutes, guardrails, liveViewUrlExpiresInMs })`. The engine attaches with `env.BROWSER.connectSession(sessionId)`. No `@cloudflare/playwright` call is used here, so the 1.3.5 pin does not limit it.
* It keeps the engine's connection open from the first call until it closes the session. The idle deadline is 10 minutes, below the 15 minutes an outbound WebSocket blocks eviction, so control holds across a break between runs. If the object is evicted or redeployed anyway, the next invocation finds control lapsed and follows rule 3.
* It persists `sessionId`, generation, the dirty flag, the last call time and the last checkpoint time in `ctx.storage`. Visited origins are stored encrypted (see Saved browser state).
* Its alarm is set to the last agent call plus 10 minutes. At the alarm it exports, saves, then calls `env.BROWSER.closeSession(sessionId)`. Keep-alive of 20 minutes is only a backstop and never fires first.
* While a takeover or approval is pending, the alarm moves forward, for at most 30 minutes in total.
* A quota error answers `busy`.

## Tool contract

Every name has the prefix `browser_`. Reject unknown fields. Opaque IDs are 1 to 96 ASCII URL-safe characters. `tabId` is optional everywhere. Without it, a call acts on the conversation's current tab, the tab most recently opened or acted on. The approval gate resolves and pins that tab before any wait [A2-8]. A conversation's browser holds at most eight tabs. A shared-tab grant adds its tab to the run only.

| Tool | Input besides tabId | Result | Ask default |
| --- | --- | --- | --- |
| capabilities | Empty object | Location, mode, enforcement level, supported operations, limits, takeover availability, recording status, restore status, durability, login user | never |
| tabs | Empty object | Tabs with ID, sanitized origin, bounded title, loading state, current flag | never |
| new_tab | Optional url | New tab ID and origin | no |
| close_tab | None | Closed ID | no |
| navigate | url, absolute http or https up to 2,048 characters | Origin, tab ID, document ID, summary up to 300 characters | no |
| history | direction `back` or `forward` | Origin and document ID | no |
| snapshot | Optional format `ax` (default) or `text`, optional rootRef and cursor | AX page, or legacy text and links | never |
| find | role or name required, each up to 128 characters | Up to 20 matching nodes with refs | never |
| click | exactly one of ref or CSS selector | Receipt, navigation state, pending dialog ID | no |
| hover | ref | Receipt | no |
| type | ref, text of 1 to 10,000 characters | Receipt | no |
| press | key from a fixed list: Enter, Escape, Tab, Shift+Tab, Backspace, Delete, arrows, Home, End, PageUp, PageDown, Space. Optional ref to focus first | Receipt, navigation state, pending dialog ID | no |
| fill | exactly one of ref or CSS selector, value up to 10,000 characters including empty | Receipt | no |
| fill_secret | ref, secret name | Receipt | yes, never Always allow |
| scroll | ref, or the page by up to 5 viewport heights in one direction | Receipt and scroll position | no |
| wait | load state, or a ref or role and name appearing, up to 15 seconds | Receipt or `timeout` | never |
| screenshot | None | Viewport PNG up to 2 MiB and a capture handle | no |
| evaluate | expression up to 4 KiB, 2 second deadline | JSON value up to 8 KiB or fixed error | yes |
| console | Optional cursor, level, limit 1 to 50 | Time, severity, scrubbed text up to 512 bytes each, next cursor, gap flag | never |
| network | Optional cursor, method, limit 1 to 50 | Time, request ID, method, origin, resource type, status, duration, failure category | never |
| upload | ref, library path, optional etag | Receipt with byte count | yes |
| dialog | action `inspect`, `accept` or `dismiss`. dialogId for a decision. Optional promptText up to 512 characters | Pending type, ID, scrubbed message, or decision receipt | accept: yes (input rule), others never |
| gif | action `start`, `stop` or `cancel`. recordingId after start | Recording ID, then a capture handle, or cancellation receipt | yes |

Takeover goes through `request_human_takeover` with a target (see Human handoff).

**Legacy names.** The five existing names gain the new optional inputs. One schema per name for every backend. Selectors are CSS only, resolved by the engine with the same actionability checks as refs [O2 minor]. Playwright selector syntax (`text=`, `>>`) is refused with a fixed error naming the alternative. The MCP limits drop to the service limits, 500-character selectors and 10,000-character values (`packages/mcp/src/tools/browser.ts:16,75`, `rules.ts:9-11`). Snapshot defaults to `ax`. `format: "text"` keeps the old output. Legacy navigate keeps accepting http. The five legacy tools keep today's no-ask default.

**Result caps.** An AX page is at most 200 nodes and 24 KiB. Console and network results are at most 16 KiB. Binary results come back as capture handles.

**Refs.** The engine reads the accessibility tree and returns `{documentId, revision, nodes:[{ref,parentRef,role,name,state}], truncated, nextCursor}`. Each name is at most 256 bytes. Omit field values. Bind each random ref to run, generation, tab, frame, document, revision and backend DOM node ID. Treat foreign frames as opaque. Cap retained nodes at 2,000 per tab. Before an action, resolve the node again, check origin, attachment, role, name, editability, visibility and hit target, scroll it into view and dispatch input through CDP. Refuse obscured or changed targets with `stale_ref`. Never fall back to text or coordinates.

**Dialogs.** The engine listens with `Page.javascriptDialogOpening` and races each action against dialog arrival. If a dialog comes first, the action returns `dialog_pending` and stays open in the engine. `dialog` decisions bypass the queue. Once decided, the original operation completes, and `browser_dialog inspect` reads its outcome once. While a dialog is pending, other mutations are refused. Never auto-accept. Because the engine holds the browser between runs, a dialog that opens then is seen. If nothing is decided by the idle alarm, the engine dismisses it before saving and the next call reports `dismissed_dialog`.

**Events and media.** Subscribe before navigation. Keep the latest 200 entries per feed per tab, at most 64 KiB per feed. Record one viewport per run at 2 fps for at most 15 seconds, 800 pixels wide, 5 MiB encoded. On Browser Run set an explicit `cpu_ms` limit after measuring 30 frames. Cap action time at 15 seconds and navigation at 30 seconds. Errors use stable codes: `denied`, `unsupported`, `busy`, `offline`, `session_lost`, `stale_ref`, `dialog_pending`, `dismissed_dialog`, `too_large`, `timeout`, `approval_required`, `sensitive`, `outcome_unknown`.

**Enforcement level.** `browser_capabilities` reports `enforced` when the platform enforces destination policy, approvals and `fill_secret` rules against the agent. It reports `advisory` when the agent also has a shell or desktop that can bypass them: the VM, whose root reads every context, and machine private mode unless the daemon and the agent run under different uids. Unknown cases are `advisory` [A2-12]. It reports `shared` for a person's Chrome.

**Feature fallback.** Where a B1 probe fails, the fallback is fixed in advance.

| Probe fails | Fallback |
| --- | --- |
| Holding the Browser Run connection across a break | Close the session at run end after saving. The next run restores |
| Guardrails on the native binding | Browser Run allowlists are enforced by the engine's `Fetch` only, and the level is `advisory` for subresources |
| Browser Run per-origin restore | Cookies only on Browser Run, every origin listed as trimmed |
| Chromium sandbox as `agentum-browser` in the VM | The VM browser is unavailable. No `--no-sandbox` [A2-11] |
| NSS trust of the egress CA in the VM | No credentialed destinations in the VM browser |
| Intercepted hosts reachable through the VM proxy | The proxy passes listed credentialed hosts by name without the address filter |
| Pinned Chromium with pipe and sandbox on Ubuntu 24.04 | Refuse private mode on that host |
| Sidecar adopting the pipe descriptors | Rust bridges the pipe over a Unix socket |
| `DOM.setFileInputFiles` from the extension | No upload in shared mode |
| Hidden-tab screenshot in shared mode | The extension activates the granted tab in its window before capture, or answers `unsupported` |

## Approvals and requests

[O2-N1, G2-1, A2-8] Every wait happens at a runtime's pre-call gate, and the server owns every decision. The browser service fails closed when an approval it needs is missing.

1. **One gate contract.** `needs-approval` takes `{ runId, toolKey, input }` and returns `{ action: "allow", intentId? }` or `{ action: "wait", requestId }`. The server opens the request itself, as `approval`, `browser_grant` or `takeover`, with a redacted summary, never raw input. It computes the binding digest from the full input it received. The runtime waits on the request ID with its existing wait. The full input is at most 64 KiB for browser tools, so the Claude hook sends it whole instead of cutting at 8 KiB.
2. **On each runtime.**
   * Claude Code: the Rust hook calls the new contract, waits on the returned ID and never opens its own request. A client capability flag announces it.
   * Cloud: `pi-run-gate.ts` calls the same server function and skips its 30-second rule cache for browser keys.
   * Managed: browser tools that can need a person are sent with `permission_policy: always_ask`. `managed/service.ts` `openRequest` calls the same function with the tool input. On `allow` it confirms the tool at once. Otherwise it waits on the request and confirms or denies through `gateway.confirmTool`, for `browser_grant` and `takeover` too.
3. **Rules that depend on input.** A top-level navigation to an origin the conversation has not visited, when "new destinations" is on (default off for existing agents, on for new ones). `dialog` with `accept`. `fill_secret`. Any call in shared mode without a grant. `request_human_takeover`.
4. **Intents.** When the gate allows a call that needed a person, or a rule that depended on input, it mints an intent: run, tool, resolved tab and document, effect (for example "navigate to origin X") and the input digest. `/mcp` has no tool-use ID, so the browser service finds the intent by run, tool and digest, and consumes it atomically at dispatch. Two identical calls need two intents. An input-dependent operation without a matching intent is refused with `approval_required` and a request ID. So an old client that sends no input fails closed. Intents whose tab or document no longer exists are void.
5. **Late discovery.** A click, key press or script can start a navigation to a new origin the gate could not predict. The engine fails that top-level request and the tool returns `approval_required` with the origin and a request ID. That approval is bound to run and origin only and is consumed by the next top-level navigation to that origin. While it is pending, the gate returns the same request for the same run and origin instead of opening another.
6. **Keys and labels.** Gateable keys are the tools with an ask default other than "never". Labels for "never" tools live apart from gateable keys, so the "everything" level does not ask about reads (`packages/services/src/agent-profile/ask-before.ts:119-150,165-176`, `requests/ask-keys.ts:112-124`). Add `browserAsksByDefault` beside `desktopAsksByDefault`. Always allow on `browser_navigate` never skips the new-destination rule. `fill_secret` cannot be always allowed.
7. **Who may change a rule.** Every persistent browser rule change is refused unless the actor is a member on a browser session. The requests service enforces it where rules are written (`packages/services/src/requests.ts:1345-1362,1405-1415`, `packages/services/src/desk-api.ts:131-161,270-280`).
8. **Who may answer.** Any member answers Browser Run, VM and private mode requests. Requests that touch a shared tab go only to the member who granted it.

## Computer transport

Reuse the authenticated computer channel (`packages/protocol/src/computer.ts:39-61,434-478`, `computer-relay-core.ts:598-629,651-678,851-887`, `apps/agentum/src/computer.rs:25-41,197-242,318-344`). Add an optional versioned browser capability. Add `browser_open`, `browser_command`, `browser_blob` and `browser_end` to the typed union, each carrying operation ID, run ID, conversation ID, profile ID, generation, grant epoch, deadline and payload. Strip client routing fields. Validate again in Rust. Use ordered chunks with a final SHA-256. Never send CDP across the relay. The Rust audit logger excludes browser payloads (`computer.rs:200-308`).

**Pending ends.** The server keeps a tombstone for every `browser_end` it could not deliver and sends it when the machine reconnects, before any `browser_open`. Rust refuses a profile ID or generation the server has superseded.

## Private mode on a machine

Require `--allow-browser=private` and repeatable `--browser-origin`. Linux only. On macOS the capability is absent.

* **Binding to a machine.** [A2-12, G2-10] The owner's opt-in is recorded with the approved machine ID. Reassigning the agent's machine through `agents.update`, `update_agent` (`packages/mcp/src/tools/admin.ts:207-229`) or `machines.assignComputer`, or revoking the machine, ends the agent's machine browsers, sends tombstones and clears the opt-in.
* **Profile.** Each conversation's browser has an opaque profile ID minted by the server and replaced when the browser ends. The folder is `paths.state(&instance).join("browser").join(<profile id>)`, created 0700 and owned by the daemon's user. Rust deletes other profile folders of the conversation before launch. Set `session.restore_on_startup = 1` before first launch and `exit_type: Normal` before a relaunch after a kill.
* **Binary.** The Playwright-pinned Chromium build in `paths.state_root.join("chromium-<revision>")`. Run the sandbox self-test against that exact executable with the pipe flags. On Ubuntu 24.04 install the build's AppArmor profile in a named `sudo` step of `agentum setup`. If the self-test fails, refuse private mode.
* **Display.** The browser draws on its own Xvfb display, kept across runs. Agent desktop ops never address it.
* **Network.** The sidecar runs a loopback forward proxy, one listener per browser (see Destination policy). Launch Chromium with `--proxy-server=http://127.0.0.1:<port>`, `--proxy-bypass-list=<-loopback>` and `--force-webrtc-ip-handling-policy=disable_non_proxied_udp`.
* **Lifetime.** At run end the browser keeps running. Rust records the last browser command per profile, and its sweep closes the browser and deletes the folder 24 hours after it. `browser_end` or daemon stop closes with CDP `Browser.close`, waits up to 5 seconds, then kills the process group.
* **Cap.** At most four live private browsers per machine. A fifth closes the least recently used one cleanly. It relaunches from its profile on its next call.
* **Who can bypass it.** If the agent's commands run under the same uid as the daemon, the agent's shell can read the profile and drive the display, so enforcement is `advisory`. If they run under a different uid, for example `RunAs::AgentUser` with the service as `agentum-<name>-svc` (`apps/agentum/src/service.rs:186-198,210-215`), it is `enforced`. Rust compares uids, not the `RunAs` value. Disk encryption is reported as unverified.

## Shared tab on a machine

Require `--allow-browser=shared-tab`, an origin list, the extension and local confirmation. Linux and macOS with Google Chrome. The Ubuntu Chromium snap cannot start an outside native host, so it is out of scope.

**Same user.** Chrome starts the native host as Chrome's user. Shared mode requires the daemon to run with the same uid. Compare uids.

**Connection.** Chrome 136 and later ignore debugging switches for the default data directory ([remote debugging rules](https://developer.chrome.com/blog/remote-debugging-port)). Use [chrome.debugger](https://developer.chrome.com/docs/extensions/reference/api/debugger) on the granted tab and [native messaging](https://developer.chrome.com/docs/extensions/develop/concepts/native-messaging) with a pinned extension ID. Pair a per-profile random key with the daemon over a user-only local socket and a one-time challenge. Bind messages to a session nonce and an increasing sequence. Chunk every payload over 512 KiB, because a host message is capped at 1 MB.

**Grant handshake.** [G3, A2-8]

1. A call in a run in shared mode with no grant reaches the gate, which opens a `browser_grant` request with workspace, agent, run, reason, allowed origins and a short pairing code. The runtime waits.
2. The server pushes the pending grant over the relay to Rust and the extension, which shows a badge and the request with the same code.
3. A member answers the request in Needs you. That authenticates who grants. Then, at the machine, the person switches to the tab and presses Grant in the extension popup, which shows the code. Both are needed.
4. The extension checks the tab's origin, attaches the debugger and reports the tab and a new grant epoch. The server completes the request, records the granting member and the run proceeds.
5. The grant ends at run end, on Stop, detach, tab replacement, a disallowed navigation or lost heartbeat.

**Operations in shared mode.** `new_tab` and `close_tab` answer `unsupported`. `navigate` stays within the granted origins. Enforcement covers the granted tab only. A popup the page opens belongs to the person's Chrome and is not attached, and `browser_capabilities` says so [A2-3]. Downloads: the engine fails attachment and non-inline responses at the Response stage on the granted tab and refuses clicks on `a[download]`. Downloads it cannot see, such as script-made blobs, are not cancelled or deleted by guesswork, because a download carries no tab ID. That limit is documented [A2-7]. Upload works only if B1 shows `DOM.setFileInputFiles` works from the extension.

**Distribution.** The extension lives in `apps/browser-extension`. It ships unpacked with a fixed `key` in its manifest, loaded in developer mode. The Rust package installs the native host manifest for Google Chrome on Linux and macOS.

A process with shell or file access as the profile owner can bypass the extension. Dom accepts this (decision 2). The grant popup says that a shared tab carries the account's permissions.

## VM execution and sleep

Add a typed browser RPC alongside exec in `durableVm`, `VmSession` and `vm-core`. Extend `VmContainer.exec` to pass stdin (`vm-core.ts:132-148`). A fixed helper takes structured input over stdin and talks to the supervisor over a private Unix socket. Replies larger than the exec output cap (`vm-core.ts:643-644`) come back in chunks.

**Image.** [A11, G15, G2-8] Install `libnss3-tools`. Set `PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright` before `playwright install --with-deps chromium` and `chmod -R a+rX` it. Add the same variable to `INSTALL_ENV` in `vm-core.ts`, so existing Playwright skills in the VM keep finding Chromium. Install the supervisor in `/opt/agentum-browser`. Create the user `agentum-browser`. The supervisor launches Chromium as that user with the sandbox on and verifies it.

**One process, one context per conversation.** Each conversation gets its own browser context made with `Target.createBrowserContext`, restored from saved state. Cookies use `Storage.getCookies` and `Storage.setCookies` with the `browserContextId`, and downloads are denied per context with `Browser.setDownloadBehavior` and that ID [G2-9]. Temporary files live under `/workspace/browser`. The supervisor deletes a conversation's context on `browser_end` and everything under `/workspace/browser` on sleep. Size the number of contexts from measured memory and answer `busy` beyond it.

**Trust.** The supervisor adds the egress CA to `agentum-browser`'s NSS database with `certutil` at start when the CA file exists, and `trustCa()` does the same when the CA first appears (`vm-core.ts:484-497`). Service workers are blocked in VM contexts. Treat the shared VM as one trust boundary. Root can read every context. Decision 4 allows evaluation and credentialed destinations here.

**Credentials from the browser.** [O1, A1, G1, A2-4, G2-2, O2-N2]

* **Fail closed.** When an agent's `browserLocation` is `vm`, `SecretsOutbound` refuses every tokenless request to a credentialed host, whatever the number of live runs. The VM's outbound props gain `requireToken`, set from the location and re-registered when it changes. Agents whose browser runs elsewhere keep today's tokenless booking. The VM prompt already tells commands to send the header (`vm-tools.ts:36`).
* **The browser's token.** `VmSession` mints a separate egress token per run for the browser, registers its hash with the egress registry next to the shell token's, holds the raw value only in memory, passes it to the supervisor over the socket with each command, and drops it on `releaseEgress`.
* **When the engine adds it.** The engine always strips a token a page supplied. It adds the browser token, per hop in `Fetch.requestPaused`, only when the request is HTTPS, its host is a credentialed host of this run, and one of two cases holds. First, the request is a top-level navigation the agent asked for in this run, carrying a one-use navigation authorization, with each redirect hop's host checked against the approved one. Second, the request is not a document navigation of any frame, and its own URL origin equals the committed origin of the frame that sent it. Document navigations never use the second case, because a page can target a named frame at a credentialed origin. Between runs it adds no token.
* **Everything else.** A WebSocket or any request the engine does not pause carries no token and is refused.
* **Startup.** The browser does not start until outbound setup reports success. `PiRun` and `vm-core.applyEgress` fail the setup instead of logging (`pi-run.ts:1049-1071`, `vm-core.ts:525-535`).
* **B4 tests.** A hostile page posts to a credentialed host: refused. A hostile WebSocket: refused. A credentialed page loads a third-party script: no token leaves. An outside form targets a named frame at a credentialed origin: no token. A redirect to a decoy: no token. A background tab while another conversation owns the only live run: nothing.

**Sleep.** Real tool calls count as activity. The 30-second alarm pulls exports of dirty contexts one at a time, through `container.exec` directly, not `active()` or `call()`, so export never bumps `lastActivity` (`vm-core.ts:564-591,949-981`). Before the idle snapshot it pulls all of them, then closes the browser. A kill by the container's own timeout is a crash, reported as degraded durability. `VmSession` writes states through the browser-state service in `packages/services`.

## Destination policy and data

**Destination policy.** Start with the URL checks in `packages/services/src/browser/rules.ts:78-128`. Intersect workspace, agent, owner and session allowlists. Deny wins. No allowlist means any public origin. An empty intersection refuses the call. Normalize scheme, IDNA host, trailing dot and port. Reject userinfo, non-web schemes, private, loopback, link-local and metadata addresses.

* **Every host.** The engine intercepts every top-level document request, including redirect hops, popups, `new_tab`, history, key presses and script navigation, in `Fetch.requestPaused`, and checks scheme, host, port and the new-destination rule before it leaves.
* **VM and private mode.** [G2-5] Chromium's only way out is a loopback forward proxy run by the supervisor or sidecar. It needs no credential, because it grants nothing: it only narrows egress. The VM supervisor gives each conversation's context its own listener port through `Target.createBrowserContext({ proxyServer, proxyBypassList: "<-loopback>" })`, so the proxy knows whose allowlist a connection falls under. The machine gives each browser its own port. The proxy resolves names, filters the resolved address against private, loopback, link-local and metadata ranges, then connects to that address, which defeats DNS rebinding. It also enforces the hostname allowlist for subresources and WebSockets. In the VM it passes listed credentialed hosts if Cloudflare's intercept resolves them to internal addresses (B1 probe).
* **Browser Run.** When the conversation has an allowlist, the session is acquired with [Guardrails](https://developers.cloudflare.com/browser-run/features/guardrails/) built from its hostnames. Guardrails take at most 50 patterns with one wildcard each and no scheme or port. `agents.browserSettings` refuses an allowlist that does not fit, so acquire never fails on it. Scheme and port are checked in `Fetch`. Guardrails are fixed per session, so an allowlist change ends the live browser and restores into a new one. A Worker does not resolve DNS (`rules.ts:69-77`), so Browser Run checks hostnames, not addresses.
* **Shared tabs.** Top-level checks on the granted tab, and origin and document checks before dispatch and before results.

**Downloads.** Denied by default. The VM denies per context, private mode for its browser. Browser Run has no file system. Shared mode is described above.

**Data access.** Never offer arbitrary protocol, cookie, storage, password manager, autofill, browser permission or file chooser access. Evaluation goes through ask-before and ends the session on timeout.

**fill_secret.** [O4, A3, G8, A2-5]

* The secret must be granted to the agent and allowed under the run's scope, through the check in `packages/services/src/secrets.ts:789-831,847-862`, done at the gate and again at dispatch against the grant's current revision.
* It must be an `env` secret with a non-empty `allowedHosts`. Proxy secrets are refused.
* The engine does not use `Input.insertText`, which has no target. It resolves the ref to a remote object in an isolated world (`Page.createIsolatedWorld`) and runs one `Runtime.callFunctionOn` on that handle. The function checks, in one synchronous step, that the element is a connected, editable input in a document whose origin is HTTPS and matches `allowedHosts`, then sets its value and dispatches `input` and `change`. A replaced element or a changed document fails the call.
* The guarantee covers what Agentum itself returns. Text results are scrubbed of known secret values. After a `fill_secret`, screenshots and recording of that document answer `sensitive` until the tab navigates to a new document. Evaluation can still read the page, and it asks. The receiving site gets the value and may show it. That is the point, and it is why the host check matters.
* On the VM the value passes through a process root can read, so the VM stays `advisory`.
* Plain `fill` still works on any field, as today.

**Uploads.** `upload` takes a library path, with or without `/library/`, and an optional etag (`packages/mcp/src/tools/library.ts:67`). The server checks `canReadAt`, resolves the current version's SHA-256 and blob, binds the digest into the intent, checks MIME allowlist, a 10 MiB cap and that the target is a file input, then streams the bytes to the engine. On the VM and machine the engine stages them under a random name, sets them with `DOM.setFileInputFiles` and deletes them after use. On Browser Run, which has no file system for the engine, it builds a `File` from the bytes in an isolated world and assigns it to the exact input through a `DataTransfer`, as Playwright does for remote browsers [A2-13]. B8 tests a real multipart submission against the approved digest.

**Outside input.** Wrap all page-derived material as untrusted browser tool data with origin and tab ID. Never promote it to a member message, peer identity, instruction or approval.

**Audit.** Keep `browser.action` with actor, workspace, agent, run, action, host and outcome (`service.ts:84-97`). Add mode and fixed reason codes. Record grant, denial, takeover, revocation, restore, save failure and end. Never log titles, text, selectors, values, scripts, refs, file names, paths, queries, tokens, headers, images or driver errors. Remove full `currentUrl` writes. Request rows get only the redacted summary.

**Captures.** Screenshots and GIFs go to the `BROWSER_STATE` bucket under `captures/`, with a row in `browser_captures` holding workspace, agent, conversation, run, kind, size, SHA-256 and `expires_at` 24 hours out (decision 5). An authorized route serves them to members who can read the conversation and refuses past `expires_at`. "Keep" copies the capture into the library at `agents/<slug>/browser-captures/<file>` as a normal file. The legacy `browser_screenshot` uses the same path.

## Human handoff

[O10, A4, A5, G2-6, G2-7, O2-N5] `request_human_takeover` gains an optional `target`: `computer` (today's behaviour) or `browser`. A run whose browser allows takeover gets the tool even without a desktop. The request carries a discriminated target, `{ kind: "computer", machineId }` or `{ kind: "browser", conversationId, backend }`. Change the protocol schema, dedup (by conversation for browser targets), the lease and the stream to use it (`requests.ts:66-74`, `packages/services/src/requests.ts:645-657,712-729`, `takeover.ts:29-140`).

Every runtime calls it through the gate:

* Cloud and managed runs already suspend on it (`pi-run-gate.ts:316-356`, `managed/gateway.ts:366-394`). They register it when the browser allows takeover.
* Claude Code: the MCP registry lists `request_human_takeover` for machine runs whose browser allows takeover. The Rust hook calls `needs-approval`, which opens the takeover request and returns its ID. The hook waits, then answers the call with the outcome text as the deny reason, so `/mcp` never runs it. The client already has outcome texts for takeover (`approvals.rs:70-79`).

A member claims the pending request atomically before any control opens. The claim binds conversation, generation and target. Hand back is accepted only from the same member.

* **Browser Run.** After the claim, the server mints a Live View link with `env.BROWSER.getLiveView(sessionId, { mode: "tab", targetId, expiresInMs })`, short-lived, shown on an Agentum page only to the claiming member. The link is a bearer credential while it lives. A copy works for whoever holds it until hand back. On hand back, cancel or expiry, the object saves, calls `env.BROWSER.closeSession(sessionId)` and restores into a new session on the next call. Closing the whole session ends every viewer.
* **Machine private mode.** The desktop route gains a `browserProfile` viewer target, authorized only against an active browser takeover lease held by the signed-in member. The relay stamps a server-only routing field, and Rust dispatches screenshot, input and clipboard ops to that profile's display. Agent principals can never set it (`apps/web/src/server/routes/desktop.ts:55-58,223-245`, `computer-relay-core.ts:600-629`, `computer.rs:318-355`).
* **Shared tab.** The extension detaches, the person acts in Chrome, and a regrant follows the grant handshake.
* **VM.** No takeover. Logins on the VM use `fill_secret`.

For all of them: freeze agent operations, drain or cancel in-flight actions, discard pending captures, and pause listeners and recording. On hand back, rotate the generation and require a new snapshot. Never resume on a timer. A takeover sets the saved state's login user to the claiming member.

## Saved browser state

The platform never puts saved state in events, logs, the library or tool results, and stores it only encrypted. An agent with `evaluate`, a shell or desktop input on the same host can still reach live session secrets. `browser_capabilities` reports that as the enforcement level.

| Backend | Where the state lives | Who can read it |
| --- | --- | --- |
| Browser Run | Encrypted blob in the `BROWSER_STATE` R2 bucket, its key wrapped in D1 | The Worker, with `SECRETS_KEY` |
| Linux VM | Same store. The live context sits in the supervisor | The Worker. Root in the VM while live |
| Machine, private mode | The profile folder. D1 keeps a metadata row | The daemon's user |
| Machine, shared tab | The person's Chrome. Agentum saves nothing | The person |

**Whose login.** `browser_states.login_user_id` is the member who last claimed a takeover or approved a `fill_secret`, or the run's `onBehalfOfUserId` when `fill_secret` ran without asking. It may be null. Any run of the conversation restores the state. Peer runs never do.

**What a saved state holds.** Cookies, localStorage and IndexedDB per origin, the open tabs and the current tab. sessionStorage, open forms, history and scroll position are lost when the live browser goes. URLs live only inside the blob.

**Visited origins.** [A2-9, O2 minor] The list of visited origins drives export, restore and the new-destination rule on every backend, the machine included. It is stored in `browser_states.origins_enc`, encrypted with `encryptSecret`, and inside each blob. The engine reports new origins to the server with each command result. Nothing else outside a blob names an origin. `trimmed` in D1 is a count.

**Format.** Playwright's storage state format and its IndexedDB value serializer, ported into the engine. It keeps database versions, key paths, `autoIncrement`, indexes and typed values. Non-extractable `CryptoKey` records are skipped and counted in `trimmed`.

**Export and restore.** [O2, A7, G4, A2-10] Both follow Playwright's own implementation ([browserContext.ts](https://github.com/microsoft/playwright/blob/main/packages/playwright-core/src/server/browserContext.ts)):

* For each origin, open a hidden page, answer a request to that origin with a locally served blank document so nothing leaves, navigate, run the storage read or write in an isolated world and await every IndexedDB transaction, then close the page. Restore does every origin before reopening any real tab.
* IndexedDB reads use cursors, one record at a time, counting encoded bytes before each record is sent. A single record over 1 MiB is skipped and counted. The whole blob is capped at 8 MiB: cookies first, then localStorage, then IndexedDB origin by origin. An origin that would pass the cap is left out and counted. If cookies alone pass the cap, the save fails, and the last good checkpoint stays.

**When it saves.** On navigation, tab close, run end, hand back, every 2 minutes during a run whatever the hash (so IndexedDB-only changes are caught), at the 30-second dirty timer when cookies or localStorage changed, and at the idle alarm before close. Exports run one at a time per host. A failed save is audited, and `browser_capabilities` reports degraded durability until the next success.

**Encryption.** Reuse `packages/services/src/crypto.ts`, AES-GCM 256 under `SECRETS_KEY`, additional data in its order `[workspaceId, table, rowId, field]` (`crypto.ts:95-103`). Add a key fingerprint helper, so a caller knows which key unwrapped a value [G2-11]. Envelope encryption:

1. Each save makes a fresh 32-byte data key and 12-byte IV. The object is `IV || ciphertext`.
2. The blob's additional data is `[workspaceId, "browser_states", rowId, String(version)]`.
3. The data key is wrapped with `encryptSecret` under `{ workspaceId, table: "browser_states", rowId, field: "data_key:<version>" }`.

**Versions.** [A2-9] `browser_state_versions` rows hold row ID, version, wrapped key, key fingerprint, byte size, SHA-256, R2 key, generation and created time. Only the wrapped key and fingerprint ever change, on rewrap. `browser_states` holds the current and previous committed version, generation, `trimmed`, `origins_enc`, `login_user_id`, last call, last checkpoint and `expires_at`. A save inserts the new version as pending, puts the object, then promotes with a conditional update that succeeds only if the generation is unchanged and the pending version is the expected one. The old current becomes previous. Only versions older than previous are deleted. Forget bumps the generation, so a late save cannot promote. Reads try current, then previous. Pending and revoked versions are never read. A state is deleted only when both fail authentication. A transient R2 or D1 error answers `session_lost` and deletes nothing. The sweep removes pending versions older than an hour and R2 objects with no version row.

**Rotation.** When a call extends `expires_at` and a kept version's fingerprint is the previous key's, the service rewraps that data key under the current key, for current and previous. `SECRETS_KEY_PREVIOUS` can then be retired 24 hours after a rotation.

**Deletion.** D1 Time Travel and any `wrangler d1 export` backup keep wrapped keys for their retention window. Dom accepts that window.

**Machine, private mode.** The profile folder holds everything, and Chromium's own session restore brings tabs and session cookies back. The D1 row holds profile ID, generation, login user, `origins_enc` and last call.

**Lifetime.** `expires_at` is the last browser call plus 24 hours. A tick job in `apps/web/src/server/tick/registry.ts` and `tick/jobs.ts` deletes expired states, versions, objects and captures, removes abandoned pending versions and orphans, queues machine tombstones, and finishes run ends a listener missed. Crons run only in production (`apps/web/wrangler.jsonc:81-83,146`), so every read refuses a state or capture past `expires_at`. Archiving the conversation (`packages/services/src/sessions.ts:1062-1077`), archiving the agent, revoking or reassigning the computer, changing location, mode or machine, or "Forget browser" ends the browser and deletes at once.

**Tests.** Unit: round trip, tampered ciphertext, wrong row, replayed version, wrapped key from another version, rewrap of current and previous, 8 MiB cap with cookies, localStorage and a 2 MiB IndexedDB record, cookie overflow keeps the last checkpoint, typed IndexedDB values, crash before and after promotion, Forget racing a save, previous-version fallback, transient error keeps the state, expiry on read with the cron off. Rust: profile path, survival across run end, kill and relaunch restores a session cookie and two tabs, sweep, LRU cap, tombstones. End to end: log in with `fill_secret` to a fixture that keeps its token in IndexedDB and rotates it on a timer. Let the Browser Run idle alarm close the session and the VM sleep. Send another message and check the agent is still logged in on the same tabs with the newest token. On Browser Run, also log in through a Live View takeover.

## Settings and build pieces

* **Settings.** [O14, G2-10, A2-12] Add `browserLocation` (`browser_run`, `vm`, `machine`), `browserMode` (`private`, `shared_tab`) and `browserNewDestinations` to runtime config. `assertRuntimeConfig` compares `browser*` keys with the current config and refuses a change through `agents.update`, and refuses non-default values through `agents.create` and activation. A new `agents.browserSettings` procedure, for the agent's owner or an org admin on a browser session, validates them against the agent's VM and machine and the Guardrails limits, and ends the conversation browsers when location or mode changes. `BrowserSwitch` moves to it.
* **Durable Object.** Register the Browser Run conversation class in the top-level `exports` map of `apps/web/wrangler.jsonc` with `{ "type": "durable-object", "storage": "sqlite" }`. Do not add a `migrations` array (`wrangler.jsonc:57-58`). Add its binding to `durable_objects.bindings` at top level, `env.staging` and `env.staging.previews`. `BROWSER_STATE` goes in the same three places.
* **Schema.** Add `browser_states`, `browser_state_versions`, `browser_intents` and `browser_captures` in `packages/db/src/schema/browser.ts` (a foreign key to `sessions` from `agents.ts` is a circular import, `docs/v4/parallel-runs.md:446-453`). Drop `browser_sessions`. Add request kinds `browser_grant` and the browser takeover target. Run `bun run generate` and commit `migrations/` with `meta/`.
* **UI.** A location picker on the profile, "Forget browser" and a capability line on the conversation, and grant, takeover and approval items in Needs you through `desk.railSources`. No new page.
* **Packaging.** The container gets `libnss3-tools`, `/opt/ms-playwright`, `/opt/agentum-browser` and the `agentum-browser` user. The agentum release gets the engine sidecar, the Chromium download, the AppArmor profile and native host manifests. The extension builds from `apps/browser-extension`.
* **End-to-end scripts.** `scripts/e2e/browser-vm.ts`, `scripts/e2e/browser-extension.ts` (Chrome for Testing with a throwaway profile, because branded Chrome 137 and later ignore `--load-extension`) and `scripts/e2e/browser-conformance.ts`.

## Delivery and acceptance

One build. The rows are build phases, each one task file under `docs/tasks`. Run `bun run test` from the root and `cargo test` in `apps/agentum`. Use synthetic sites and throwaway profiles.

| Task | Deliverable | Checks |
| --- | --- | --- |
| B1 | Probes that settle the fallback table | Browser Run: native acquire with Guardrails, `connectSession` held across a 10-minute idle, popup paused before its first request, Live View in tab mode and `closeSession` ending a viewer, per-origin export and restore of an IndexedDB login. VM: sandbox as `agentum-browser`, NSS trust, per-context proxy with WebSocket, intercepted hosts through the proxy, memory per context. Extension: native framing, wrong IDs, `DOM.setFileInputFiles`, Response-stage download blocking, hidden-tab capture. Machine: pinned Chromium with pipe and sandbox on Ubuntu 24.04, sidecar pipe adoption |
| B2 | Contracts, registry, engine core and controller, conformance suite, gate contract on all three runtimes, intents, settings procedure | Unit-test legacy schemas, CSS-only selectors, current-tab pinning, deny precedence, gate allow and wait, intents consumed once, old client fails closed, late-discovery reuse, rule-change refusal over OAuth and desk keys. Conformance suite on a local Chromium |
| B3 | Browser Run object, Guardrails, saved state and versions, run-end owner notice, Live View takeover | Unit-test idle close, eviction, crash at each save step, run end through the runs service. Run legacy flows and a two-tab form across runs, a break and a modal |
| B4 | VM supervisor, proxy, browser token and fail-closed rule, lifecycle and saved state | Run Chromium in the built image with concurrent conversations and every B4 credential test in "Credentials from the browser" |
| B5 | Machine sidecar, private Chromium, proxy, display takeover from a Claude Code run, tombstones, machine binding | Rust-test flags, profile paths, survival across run end, LRU cap, sweep, tombstones, uid classification. Reassign the machine and verify the old browser ends |
| B6 | Shared tab with grant handshake | Rust-test pairing, replay, uid check, chunking, lost heartbeat. Verify sign-in reuse, the two-step grant with code, Stop, origin change, popups unattached, approvals routed to the granting member |
| B7 | Input rules, late discovery, press, hover, scroll, history, wait, diagnostics | Conformance suite on all hosts. Hostile page instructions, changed forms, denied download, dialog during an action and between runs |
| B8 | Uploads, GIF, evaluation, `fill_secret`, captures | Upload by path and digest on every host, `fill_secret` grant, scope, mode and host checks, element replacement, `sensitive` captures after a fill, capture expiry on read and Keep |

## Decisions (Dom, 16 Dec 2026)

1. Build everything in one go. No first release, no read-only phase. Phases B1 to B8 are build order only.
2. No OS account separation and no browser-only client on personal machines. Shared-tab mode runs on a same-user machine.
3. Browser state belongs to the conversation, not the run or the agent. Today `browser_sessions` is keyed by agent (`packages/db/src/schema/agents.ts:93-102`) and Browser Run drops the tab 150 seconds after the last call (`packages/services/src/browser/rules.ts:13-20`). The new design keeps a conversation's tabs, logins and storage across follow-up messages and breaks, restores them when the live browser has gone, and keeps parallel conversations of one agent apart.
4. No separate VM per run for sensitive browser jobs. Everything runs in the agent's shared VM.
5. Saved screenshots and GIFs expire after 24 hours unless kept explicitly.

## Choices made in the revisions

The reviews left these open. Dom can overturn any of them.

1. Logins: `fill_secret` with grant, scope and host checks on every backend. Live View takeover on Browser Run, display takeover on Linux machines, Chrome itself for shared tabs. No human takeover on the VM.
2. Any run of the conversation may use a saved login. Peer runs never attach.
3. Existing Browser Run agents keep today's no-ask behaviour for the five legacy tools.
4. Machine private mode is `enforced` only when agent commands run under a different uid from the daemon.
5. The VM runs one Chromium with a context and a proxy port per conversation.
6. A dedicated R2 bucket for saved state and captures. Captures are not library files until kept.
7. Deleted states stay recoverable from D1 Time Travel and backups for their retention window.
8. The extension ships unpacked with a fixed key, for Google Chrome on Linux and macOS.
9. One TypeScript engine over raw CDP in four hosts. No Playwright library drives a controlled browser.
10. A VM agent whose browser runs on the VM requires the egress token on every credentialed request, including from its shell.
11. Live View links are bearer credentials while they live. Closing the session on hand back is the revocation.
12. Snapshot defaults to `ax`. Selectors are CSS only.
13. A shared-tab grant needs both a member's answer in Needs you and a local gesture in Chrome.
14. The VM browser is unavailable if Chromium's sandbox cannot start. There is no `--no-sandbox` fallback.

## Open items from council round 3

All three reviewers rated revision 4 buildable (`docs/reviews/browser-control-council-{opus,astra,gemini}-r3.md`). They raised important items a builder settles in the task files. The phase each belongs to is in brackets.

1. **Durable Object lifetime.** An outbound WebSocket keeps the object alive for at most 15 minutes from when the connection opened, not from the last call. Add a 60-second heartbeat alarm that also pings over CDP, so a break or a long approval keeps control and the session (Opus, Gemini, Astra) [B3].
2. **Waits that outlive the browser.** A pending takeover or approval can outlast control and the session. Define what happens to the wait when either is lost (Astra) [B2, B3].
3. **Control on child targets.** Apply `Target.setAutoAttach` recursively on every child session, and detect document changes without network traffic (Astra, Gemini, Opus) [B2].
4. **VM browser token.** The raw token lives only in `VmSession` memory, so an eviction mid-run loses it. Re-mint and re-register it, and let the egress registry hold more than one token hash per run. Bind the token to the actual HTTPS intercept (Opus, Gemini, Astra) [B4].
5. **VM Chromium flags.** Add the WebRTC proxy flag, and give the default context a proxy too (Opus, Gemini) [B4].
6. **Gate compatibility.** Keep `required` in the `needs-approval` reply and send the new shape only to clients that set the capability flag, or older binaries deny every tool (Opus). Carry `toolUseId` and `kind` through the gate for managed runs (Gemini) [B2].
7. **Managed takeover.** Takeover on managed runs is a custom tool, answered with `sendCustomToolResult`, not `confirmTool` (Astra, Gemini) [B2].
8. **Approvals binding.** Bind approvals to the grant, define how several waits combine, and say how approval summaries name an origin without breaking the "no origin outside a blob" rule (Astra, Opus) [B2].
9. **Takeover and new destinations.** During a takeover the member's own SSO hops must not hit the new-destination rule. Say which engine handlers stay live during a takeover. Use Live View in `full` mode, because `tab` mode cannot show login popups (Opus) [B3].
10. **Settings paths.** `agents.changeRuntime` and unrelated agent updates must not restore revoked browser settings or keep a machine opt-in. The runtime config check belongs in `assertAgentPatch`, which knows the current config (Gemini, Astra, Opus) [B2].
11. **Origins and rotation.** Rewrap `origins_enc` on rotation like the data keys, and bound its size (Gemini, Astra) [B3].
12. **Sensitive output.** Mark the document sensitive before sending a secret value, not after (Astra) [B8].
13. **Smaller items.** Guardrails coverage of WebSockets (B1 probe), the native WebSocket upgrade, clipboard clearing after a display takeover, intent expiry, `sessionStorage` lost on hand back, and the VM prompt text. See the minor findings in the three reviews.
