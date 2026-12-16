# Browser control on Agentum computers

Revised 16 Dec 2026 after the review in `docs/reviews/browser-control-spec.md`. Section numbers in brackets, such as [R1.2], point to the review finding a passage answers.

## Decision

Keep one Browser switch and one set of MCP tools. Add an explicit location choice. Keep Browser Run as the default for existing agents. Offer the agent's Linux VM or its paired computer only when available. A computer owner can offer two modes.

* **Private Chromium** runs a Chromium that belongs to the conversation, on the machine, with its own profile folder. Rust owns a debugging pipe and the child process. Use this for unattended work.
* **Share a Chrome tab** lets a person work with a site where they already signed in. Ship a Chrome extension and a native messaging bridge to Rust. The person chooses a tab in that profile and grants access for one run. A private Chromium alone cannot deliver this feature.

Keep the VM headless. Run Playwright inside it. Build the full tool set on every backend in one go, with no staged or read-only release. Report which operations a session supports through `browser_capabilities`. Never silently switch browsers when a grant expires, a VM sleeps or a driver lacks a feature.

A conversation's browser lives as long as the conversation uses it (decision 3). Tabs, cookies and storage survive the end of a run, a break and the loss of the live browser. They expire 24 hours after the last browser call.

## What changes

All repository references below use paths relative to the checkout. The following observations describe the starting point. The rest of the document proposes changes.

| Area | Evidence and consequence |
| --- | --- |
| Selection | The profile switch writes runtime config (`apps/web/src/components/agent/profile/browser-switch.tsx:9-47`). It writes only `runtimeConfig.browser = false` (`profile-logic.ts:168-183`). Runs get a browser unless explicitly disabled (`apps/web/src/server/mcp/ports.ts:192-204,395-401`). That default must never grant local access. |
| API | Five tools accept URLs and selectors, return summaries, snapshots and PNGs (`packages/mcp/src/tools/browser.ts:25-103`). The assistant never offers them: `ASSISTANT_EXCLUDED_TOOLS` lists them by name (`packages/mcp/src/assistant.ts:7-32`). The port and adapter bind calls to a principal (`packages/mcp/src/ports.ts:680-695`, `apps/web/src/server/mcp/browser-ports.ts:17-71`). |
| Session | The driver launches or connects to a page (`packages/services/src/browser/types.ts:3-20`). Composition injects the BROWSER binding (`apps/web/src/server/compose.ts:939-945,1701`). Browser Run reuses the first page of `browser.contexts()[0]`, reads innerText and links, and reconnects with persistent mode. Other contexts are unreachable after a reconnect (`apps/web/src/server/browser-run.ts:22-26,42-77,106-126`). Text stops at 12,000 UTF-8 bytes and links at 60 (`packages/services/src/browser/snapshot.ts:32-34`). |
| Lifetime | The service checks a run principal, workspace and agent, reconnects by agent, relaunches after eviction and releases after each action (`packages/services/src/browser/service.ts:58-83,98-122,187-192`). Keep-alive is 150 seconds (`packages/services/src/browser/rules.ts:13-27`). The service snapshots even after an action and saves the full current URL separately from the minimal event (`service.ts:36-41,84-97,161-183`). That persists sensitive URLs. With no `dialog` listener, Playwright dismisses every dialog, so today a `confirm()` is silently dismissed. A dialog opened while no client is connected hangs the page until the next connect. [R2.10] |
| Machine | Rust starts Xvfb and openbox (`apps/agentum/src/desktop.rs:419-453,481-491`). A run display sets a profile directory and copies base logins and site data (`apps/agentum/src/desktop/runs.rs:21-58,144-160`, `apps/agentum/src/desktop/profile.rs:1-35`). `RunDesktop::release` kills every browser on that profile and deletes the display folder at run end (`runs.rs:54-63`). The app action path checks the owner's allowed apps and headed permission (`apps/agentum/src/desktop/apps.rs:120-148,215-220`). |
| VM | The image installs Playwright 1.65.1 and Chromium (`apps/web/container/Dockerfile:22-30`). Commands run as root. The prompt describes root commands, persistent home, scratch, concurrent tasks and idle sleep (`apps/web/src/server/linux-vm/vm-tools.ts:36,57`). The Durable Object uses agent ID, so runs share a VM and disk (`apps/web/src/server/linux-vm/durable-vm.ts:14-40`). A run's `TMPDIR` is removed when the run ends (`vm-port.ts:17-23`). |

## One service and three drivers

Follow the "Services and tRPC" and "Database" sections of `CLAUDE.md`. Put settings behind a thin workspace tRPC procedure and a service that checks the browser session and owner. Require the machine owner's separate local grant. Keep bearer MCP calls on the principal-bound service path. No MCP tool can pair, grant, widen or approve access, and that includes ask-before for browser keys (see Ask before). Leave A2A permissions and identity untouched ("Agent connections" in `CLAUDE.md`).

1. Put strict request, reply and capability unions in packages/protocol. Extend BrowserPort with typed operations and keep the five existing entry points as permanent wrappers with their current schemas. Generate tool definitions and `ASSISTANT_EXCLUDED_TOOLS` from one registry. List the full browser tool set for every run that has a browser, whatever the driver or grant. Runtimes read `tools/list` once, so a grant made mid-run could not add a tool. Answer `unsupported` or `denied` at execution and report the live set through `browser_capabilities`. [R2.2, R2.13]
2. Inject three BrowserDriver implementations in composeWith. Replace the single BrowserPage assumption with open/resume(scope), capabilities, execute(command), save, release and end. Release drops the caller's connection. End destroys the conversation's live browser and its saved state. Pass only plain data across service boundaries. Keep artifact testing and PDF export separate, as they already open dedicated browsers (`apps/web/src/server/browser-run.ts:157-208`).
3. Before every call, authorize browser.action, verify the live run, workspace, agent, current assignment, settings, grant epoch and approval. Derive location and machine or VM identity on the server. Pin location and mode on the conversation's first browser call. A change of location ends the conversation's browser and drops its saved state, never redirects a pending action. Return a fixed denial if the principal lacks access.
4. Key sessions by workspace, agent, conversation session (`runs.session_id`) and backend, plus a random generation. Every run of one conversation sees the same tabs. One conversation has at most one live run (`docs/v4/parallel-runs.md:327`), so the browser has one writer at a time. Still keep a bounded queue of eight and one in-flight operation per session, because a run can issue parallel tool calls. Fence stale writers with the generation. Recheck policy after queueing. Store only opaque handles, epoch and expiry in service storage. Use atomic writes for related rows and events. Never replay a mutation after disconnect. The port mints one operation ID per tool call and passes it down. The driver deduplicates on it and reports `outcome_unknown` if it cannot prove completion. [R2.13]
5. Refs, cursors and dialog IDs never survive a run boundary or a generation change. The first snapshot of a new run starts a new revision. [R1.5]

**Browser Run driver.** A Durable Object named `workspace:agent:conversation:browser_run` serializes calls and holds the Playwright connection between tool calls of a run. It owns the conversation's live browser, its event buffers, its visited origins and the dirty flag for saved state. Set keep-alive to 10 minutes, within Browser Run's 20-minute ceiling, so a short break needs no restore. The object's alarm fires 30 seconds before keep-alive ends and saves dirty state, then lets the browser close. [R1.2, R3] Release the held connection when the run ends. Between runs, the alarm keeps the save, and the next run reconnects or restores. If a quota error comes back (the account default is 200 concurrent browsers), answer `busy`.

## Tool contract

Every name below has the prefix `browser_`. Reject unknown fields. Opaque IDs are 1 to 96 ASCII URL-safe characters. A tab operation takes `tabId`. Allow omission for the original five calls only when exactly one tab exists. With zero tabs, navigate may create the first tab. Never infer the user's focused tab. A conversation's browser holds at most eight tabs. A shared-tab grant adds its tabs to the run only, never to the conversation's tabs. [R1.5]

| Tool | Input besides tabId | Result | Ask key default |
| --- | --- | --- | --- |
| capabilities | No tab. Empty object | Location, mode, supported operations, limits, handoff availability, recording status, whether state was restored and whose login it holds | never |
| tabs | No tab. Empty object | Tabs with ID, sanitized origin, bounded title and loading state | never |
| new_tab | No tab. Optional url | New tab ID and origin | no |
| close_tab | None | Closed ID. Any run of the conversation can close a tab the conversation's browser opened. Never closes a shared person's tab | no |
| navigate | url, absolute http or https up to 2,048 characters | Origin, tab ID, document ID and up to 300 characters of summary | no, plus the new-destination check |
| history | direction `back` or `forward` | Origin and document ID | no |
| snapshot | Optional format `ax` or `text`, optional rootRef and cursor | Versioned tree or legacy text and links, truncation and next cursor | never |
| find | role or name required, both allowed, each up to 128 characters | Up to 20 matching nodes in document order with refs. Exact role and case-insensitive literal name substring | never |
| click | ref | Action receipt, navigation state and any pending dialog ID | no |
| hover | ref | Receipt | no |
| type | ref, text of 1 to 10,000 characters | Receipt for inserting text at the caret | no |
| press | key from a fixed list: Enter, Escape, Tab, Shift+Tab, Backspace, Delete, arrows, Home, End, PageUp, PageDown, Space. Optional ref to focus first | Receipt, navigation state and any pending dialog ID | no |
| fill | ref, value up to 10,000 characters including empty | Receipt for replacing a field or selecting one option | no |
| fill_secret | ref, workspace secret name | Receipt. The value never appears in any result, event or log | yes |
| scroll | ref, or the page by up to 5 viewport heights in one direction | Receipt and new scroll position | no |
| wait | load state, or a ref or role/name appearing, up to 15 seconds | Receipt or `timeout` | never |
| screenshot | None | Viewport PNG up to 2 MiB and optional authorized file handle | no |
| evaluate | expression up to 4 KiB, 2 second deadline | JSON value up to 8 KiB or fixed error | yes |
| console | Optional cursor, level and limit from 1 to 50 | Time, severity and scrubbed text up to 512 bytes each, next cursor and gap flag | never |
| network | Optional cursor, method and limit from 1 to 50 | Time, request ID, method, origin, resource type, status, duration and failure category. No headers, paths, bodies or query strings | never |
| upload | ref and one versioned library file ID | Receipt with byte count. No host path | yes |
| dialog | action `inspect`, `accept` or `dismiss`. Require dialogId for a decision. Optional promptText up to 512 characters only for accepting a prompt | Pending type, ID and scrubbed message or decision receipt | accept: yes, others never |
| gif | action `start`, `stop` or `cancel`. Require recordingId after start | Recording ID, then authorized GIF file handle, duration and frame count, or cancellation receipt | yes |
| takeover | reason | Request ID. The run waits for a person (see Human handoff) | never |

The ask column is the default for new agents and for agents that already have Browser Run. "never" means the tool has no ask key. The five legacy tools keep today's behaviour, which is no ask, so existing unattended agents keep working. [R2.1] Press, hover, scroll, history and wait cover what Claude in Chrome does with keys, hover and scrolling. Coordinate clicks stay out. [R2.9]

Use the current service limits for the legacy wrappers, 500-character selectors and 10,000-character values (`packages/services/src/browser/rules.ts:9-11`), and lower the MCP schema limits to match (`packages/mcp/src/tools/browser.ts:16,75`, today 4,000 and 500,000). Legacy navigate keeps accepting http, as `rules.ts:100-105` does today. [R2.8, R3] On Browser Run, click and fill accept exactly one of selector or ref, permanently. Keep text as the snapshot default for old clients, and advertise AX as the new default through a negotiated version. Preserve legacy summary, image and URL field shapes with sanitized URLs.

**Refs.** Read the Chromium accessibility tree through a driver-owned CDP session. Flatten ignored wrappers and return `{documentId, revision, nodes:[{ref,parentRef,role,name,state}], truncated, nextCursor}`. Limit each page to 200 nodes and 24 KiB of serialized UTF-8, each name to 256 bytes. Cut at complete nodes and code points. Omit field values and sensitive labels. Bind each random ref to run, generation, tab, frame, document, revision and backend DOM node ID inside the driver. Return inert text without an actionable ref when no node exists. Treat foreign frames as opaque. Find searches the same bounded tree with paging. Cap retained nodes at 2,000 per tab. Reject expired cursors.

Resolve the exact node again immediately before action. Check origin, attachment, role, name, editability where relevant, visibility and hit target. Refuse obscured or changed targets. Invalidate on replacement, navigation, new snapshot revision, action, handoff, reconnect or a new run. Return `stale_ref` and require a new snapshot. Never fall back to matching text or coordinates.

**Dialogs.** A `dialog` listener makes Playwright hold the page until the dialog is handled, so `dialog_pending` works only while a connection holds the page. On Browser Run the Durable Object holds it during a run. On the VM and the machine the supervisor or Rust holds it. When a dialog opens and no holder is present (between runs on Browser Run), the driver dismisses it and records `dismissed_dialog` for the next call to report. While a dialog is pending, allow only inspection, decision or takeover. Never auto-accept. [R2.10]

**Events and media.** Subscribe before navigation. Keep the latest 200 entries per feed per tab, capped at 64 KiB each. Bound each result to 16 KiB. Record one viewport per run at 2 fps for at most 15 seconds, 800 pixels wide, 5 MiB encoded. Encode near the browser: in the VM supervisor, in Rust, in the extension's host. On Browser Run, encode in the Durable Object and set an explicit `cpu_ms` limit in `wrangler.jsonc` after measuring 30 frames. Discard partial recordings on interruption. Transfer large data in verified chunks. Cap action time at 15 seconds and navigation at 30 seconds. Map errors to stable codes including denied, unsupported, busy, offline, session_lost, stale_ref, dialog_pending, dismissed_dialog, too_large, timeout and outcome_unknown. Exclude raw exceptions.

**Feature fallback.** Decision 1 wants every operation on every backend. Where a B1 probe fails, the fallback is fixed in advance, so `browser_capabilities` reports it and the build does not stall. [R3]

| Probe fails | Fallback |
| --- | --- |
| Browser Run CDP accessibility session survives reconnect | AX refs only within one held connection. Between runs, the first call snapshots again, which rule 5 already requires |
| Browser Run held connection in a Durable Object | No `dialog_pending`, no `gif`, no console or network buffers on Browser Run. Report them unsupported |
| Browser Run Live View for a named member | Logins on Browser Run use `fill_secret` only |
| `DOM.setFileInputFiles` from the extension | Upload in shared mode through a `DataTransfer` built in the page |

## Computer transport and profile consent

Reuse the authenticated computer channel. The protocol defines a 4 MiB frame limit, 256 KiB file chunks, hello capabilities and desktop gating (`packages/protocol/src/computer.ts:39-61,434-478`). The relay strips routing fields, routes desktop and exec operations, correlates pending IDs and checks leases (`apps/web/src/server/computer-relay-core.ts:598-629,651-678,851-887`). Rust has Fault, OpResult and a dispatch branch for desktop operations (`apps/agentum/src/computer.rs:25-41,197-242,318-344`).

Add an optional versioned browser capability with modes and feature bits. Absence means disabled. Add browser_open, browser_command, browser_blob, browser_save and browser_end to the typed union. Include server-issued operation ID, run ID, conversation ID, generation, grant epoch, deadline and validated payload. Strip client routing fields. Validate again in Rust, use OpResult and fixed Fault codes, cancel in-flight commands on run end. Use ordered chunks with total size, offset and final SHA-256. Never send CDP commands or WebSocket endpoints across the relay.

**Private mode.** [R1.1] Require new owner flags `--allow-browser=private` and repeatable `--browser-origin`.

* Rust launches the conversation's Chromium with `--user-data-dir=state("browser")/<conversation id>/chromium-profile` (`apps/agentum/src/instance.rs:296`) and an inherited `--remote-debugging-pipe`. No listening port, no process discovery. Create the folder 0700, owned by the daemon's user. Never copy base-profile data into it. `runs.rs:144-156` copies base logins only into the display folder, and that stays as it is for desktop apps.
* Before first launch, set `session.restore_on_startup = 1` in the profile's Preferences, so Chromium keeps session cookies and reopens tabs.
* The browser draws on its own Xvfb display, separate from the run display, allocated per conversation and kept across runs. `RunDesktop::release` never touches it. That display also serves takeover.
* At run end, Rust keeps the browser running and drops the run's command channel. When the Worker sends `browser_end`, or the 24-hour sweep fires, or the daemon stops, Rust closes the browser with CDP `Browser.close`, waits up to 5 seconds, then kills the process group. A restart of the daemon or machine relaunches the browser from the profile folder on the next call.
* The binary is the Playwright-pinned Chromium build downloaded into `state("browser")/chromium-<revision>`, not Ubuntu's snap, because snaps restrict inherited pipe descriptors. Reuse the sandbox self-test (`apps/agentum/src/desktop.rs:454-476`). On Ubuntu 24.04, where unprivileged user namespaces are restricted for unconfined binaries, ship the AppArmor profile the Chromium build documents, and refuse private mode with a fixed fault if the self-test still fails.
* Commands run as the daemon's user by default (`RunAs::Current`, `instance.rs:13-17`), so `computer_exec` can read the profile. Desktop operations (`desktop_screenshot`, `desktop_input`, `desktop_act`) target the run display, not the browser display, so they cannot drive the browser around browser policy. [R2.3]

**Signed-in mode.** Require `--allow-browser=shared-tab`, an origin list, extension installation and local confirmation. The daemon must run as `RunAs::Current` under the person's own login, the same uid as Chrome. Chrome starts the native host as the user who runs Chrome, and the peer check compares against that uid. Refuse shared mode for any other `RunAs`. [R2.7]

Chrome 136 and later ignore debugging switches for the default data directory under [Chrome's remote debugging rules](https://developer.chrome.com/blog/remote-debugging-port). Never restart the user's Chrome, copy its data or scan ports. Use [chrome.debugger](https://developer.chrome.com/docs/extensions/reference/api/debugger) on the chosen tab and [native messaging](https://developer.chrome.com/docs/extensions/develop/concepts/native-messaging) with a pinned extension ID. Pair a per-profile random key with the daemon through a user-only local socket and a one-time challenge. Bind messages to a short-lived session nonce and an increasing sequence. Expose no page messaging bridge.

A message from the native host to the extension is capped at 1 MB. Chunk every payload over 512 KiB in both directions with the same chunk format as the relay. [R2.7]

Distribution: the extension lives in `apps/browser-extension`, with its own build and tests. It ships as an unpacked extension with a fixed `key` in its manifest, so the ID is stable, loaded in developer mode. A Chrome Web Store listing is out of scope while Dom is the only user. The Rust package installs the native host manifest for Chrome and Chromium on Linux and macOS. Brave and Windows are out of scope. [R2.7, R2.13]

The extension shows workspace, agent, task, site, requested rights, model visibility and expiry. Require a local gesture on the selected tab. A grant covers reads and writes for the run, with a visible indicator and Stop control. It ends when the run ends. Require fresh consent for any added tab or origin. List only granted tabs. Never attach to incognito, another profile, unrelated tabs, browser settings, extension pages, password managers or browser UI. On detach, conflicting debugger, tab replacement, disallowed navigation, loss of heartbeat or Stop, halt, detach, clear buffers and revoke the epoch. Leave the person's tabs open.

A process with shell or file access as the profile owner can bypass the extension. Dom accepts this risk: shared mode runs on a same-user machine with no OS account separation and no browser-only client. Say once in the grant prompt that a shared tab carries the account's permissions, and that a site can use the person's existing login and change server state.

## VM execution and sleep

Add a typed browser RPC alongside exec in durableVm, VmSession and vm-core. Reuse the VM start and idle accounting. Bake a small Node Playwright supervisor into the image. The object invokes a fixed helper with structured input over stdin and a private Unix socket to the supervisor. Never interpolate arguments into shell commands or expose a debugging port. Replies larger than the exec output cap (`vm-core.ts:643-644`) come back in chunks of the relay format. [R2.12]

The supervisor runs one Chromium process for the whole VM as a dedicated non-root user `agentum-browser` created in the image, because Chromium refuses its sandbox as root. Each conversation gets its own non-persistent browser context in that process, restored from saved state like Browser Run. The process keeps temporary files under `/workspace/browser`, outside the snapshotted home and outside any run's `TMPDIR`. The supervisor deletes a conversation's context on `browser_end`, and everything under `/workspace/browser` on sleep. Size the number of open contexts from measured memory in B1 and answer `busy` beyond it. One process with many contexts is cheaper than a browser per conversation, and agents run up to 20 live runs. [R1.5, R3]

The VM trusts the egress intercept CA through `update-ca-certificates` and `NODE_EXTRA_CA_CERTS` (`vm-core.ts:99-107,637`). Chromium on Linux reads trust anchors from NSS. The supervisor adds the CA to `agentum-browser`'s NSS database with `certutil` at start. B4 checks that the browser loads an intercepted host (`vm-session.ts:103`). [R2.11]

Treat the shared VM as one trust boundary. Root commands can inspect or replace the helper and read every context's live cookies. Session separation prevents accidental crossover only. Never bring a personal profile here. Dom decided against separate VMs per run, so evaluation and credential-bearing destinations are allowed in the shared VM like everywhere else.

**Credentials from the browser.** [R1.3] The platform adds an agent's credentials to HTTPS requests that carry `X-Agentum-Egress-Token` for granted hosts, and books a tokenless request to the run when the agent has exactly one live run (`apps/web/src/server/linux-vm/vm-tools.ts:36`, `apps/web/src/server/secrets-outbound-run.ts:111-118,150`). A page in the VM browser could then fire a credentialed request through a simple cross-site `fetch`. The design closes that:

* The supervisor's traffic goes out under its own egress identity, set up with the outbound policy. The platform refuses every tokenless request from that identity to a credentialed host, whatever the number of live runs.
* The supervisor intercepts with CDP `Fetch.requestPaused` for every hop, including each redirect hop. It adds the run's token only when the request is a top-level navigation the agent asked for, or its initiator origin equals the credentialed origin. It strips any token a page supplied. Never use `route.continue({ headers })`, which carries headers across redirects.
* Service workers are blocked in VM contexts, because the interception cannot see their requests reliably.
* Require positive confirmation that the outbound policy is installed before the browser starts. VM startup can today warn and continue if egress setup fails (`vm-core.ts:510-534`), and the browser must not start in that state.
* B4 tests: a hostile fixture page posts to a credentialed fixture host and is refused. A credentialed host that redirects to a decoy sends no token to the decoy. Two active runs and one active run behave the same.

**Sleep.** Scratch disappears on sleep and the alarm coordinates idle shutdown (`apps/web/src/server/linux-vm/vm-port.ts:7-15`, `vm-core.ts:949-981`). Count real calls as activity. Never keep the VM awake with browser polling. The VM alarm runs every 30 seconds while the VM is awake. On each tick it pulls the export of every dirty context and stores it. Before the idle snapshot, it pulls all of them, then closes the browser. The container's own inactivity timeout (`vm-core.ts:337,522`) can kill it without the hook, which counts as a crash and loses at most one alarm interval. On wake or supervisor loss, old refs are invalid, and the next call restores the conversation's tabs and logins. Never resubmit a form automatically. [R2.12]

`VmSession` writes states through the browser-state service in `packages/services`, composed into the object like its other services. Encryption stays in that service. [R2.12]

## Policy, data and approvals

* **Destination policy.** Start with the URL checks in `packages/services/src/browser/rules.ts:78-128`. Intersect workspace, agent, owner and session allowlists. Deny wins. Normalize scheme, IDNA host, trailing dot and port. Default to exact origins. Reject userinfo, non-web schemes including chrome, chrome-extension, file, data and javascript, private, loopback, link-local and metadata addresses. Enforcement differs by backend, and `browser_capabilities` states the level: [R2.8]
  * VM and machine private mode check DNS results at connection time and on every redirect, and enforce subresource, popup, frame, socket and download policy at the interception point.
  * Browser Run checks the origin at dispatch and uses `page.route` on top-level navigations and redirects. A Worker does not resolve DNS (`rules.ts:69-77`), so Browser Run cannot check resolved addresses or subresources. That is accepted for Browser Run, which runs on Cloudflare's network and has no private network to reach.
  * Shared tabs verify origin and document before dispatch and before returning results, and pause on unexpected changes. They cannot isolate the network of the whole Chrome profile.
* **Downloads.** Deny downloads by default on every backend. Forbid agent actions that start one unless the driver can deny before bytes reach disk.
* **Data access.** Treat CDP as full control of the browser. Never offer arbitrary protocol, cookie, storage, password manager, autofill, browser permission or file chooser access. The agent types into sensitive fields (password, one-time code, card number) only through `fill_secret`, which reads a workspace secret on the server side and never returns it. [R1.4] For uploads check library authorization, immutable digest, MIME allowlist, 10 MiB cap, destination and exact file input. Stage bytes under a random name, delete after use. Evaluation can read page secrets and issue authenticated requests even with a small result. It goes through ask-before. Terminate the session on timeout.
* **Outside input.** Apply the provenance rule from "Agent connections" in `CLAUDE.md`. Wrap all page-derived material, including images, labels, logs, URLs, dialog text and evaluation results, as untrusted browser tool data with origin and tab ID. Never promote it to a member message, peer identity, instruction or approval. Require user intent independent of page content for submissions, external sends and transfers to other tools. Deny shared tabs and saved-state restore to peer runs. A label alone cannot stop prompt injection.
* **Ask before.** [R2.1] One ask key per tool, as today (`packages/services/src/requests/ask-keys.ts:83-93`, `packages/services/src/requests.ts:562-565`). Defaults are the table's ask column. Add `browserAsksByDefault` beside `desktopAsksByDefault` (`ask-keys.ts:48-81`), and labels in `BUILTIN_ACTIONS` and `PLATFORM_TOOL_LABELS` (`packages/services/src/agent-profile/ask-before.ts:16-86`). Input-dependent checks run in the browser service and open a normal request through the existing request flow, routed to Needs you:
  * navigate or a click that leaves for an origin the conversation has not visited, when the agent's "new destinations" setting is on (default off for existing agents, on for new ones);
  * accepting a dialog.
  The service keeps a short-lived approval record for those checks, bound to run, tab, document, origin, operation and an input digest. It revalidates at dispatch and asks again if the target changed. Any member may answer, as with every request. Always allow works for browser keys like any other key. `set_agent_ask_before` refuses browser keys unless the caller is on a browser session, because OAuth clients and API keys can call it (`packages/mcp/src/tools/agent-management.ts:85-103`, `packages/services/src/admin-access.ts:61-76`). In shared mode the local grant is the owner's consent. There is no per-action local confirmation.
* **Audit and retention.** Keep browser.action with actor, workspace, agent, run, action, host and outcome (`packages/services/src/browser/service.ts:84-97`). Add only mode and fixed reason codes. Record grant, denial, takeover, revocation, restore and end. Never log titles, text, selectors, values, scripts, refs, file names, paths, queries, tokens, headers, images or driver errors. Remove full `currentUrl` writes. Apply the same redaction to request rows, traces, crash logs and persisted tool transcripts. The service writes screenshots to the task library (`service.ts:234-249`). Screenshots and GIFs go under a `browser-captures/` library prefix with an `expires_at` 24 hours out and a "Keep" control that clears it (decision 5). [R2.6]

## Human handoff

The takeover tool accepts a reason (`packages/protocol/src/requests.ts:228-240`). It exists today only for cloud and managed runtimes and is registered only for computers that report a desktop (`apps/web/src/server/pi-run-computer.ts:1-6`). `browser_takeover` is a separate browser tool, so every runtime with a browser gets it, Claude Code machine runs included. It opens the same request kind, and the run waits for a person. [R1.4, R3]

* **Browser Run.** The person opens a Live View of the tab through an authenticated Agentum page. Only the member who answers the request can open it, and the link expires when they hand back. B1 probes Live View for this.
* **Machine private mode.** Stream the conversation's browser display through the existing live stream and controls (`apps/web/src/components/computer/desktop-screen.tsx:410-436`).
* **Shared tab.** The person already has the tab. Detach the debugger, let them act in Chrome, and require an explicit regrant.
* **VM.** No interactive takeover. Logins on the VM use `fill_secret`. A login that needs a person (a one-time code sent to a phone, a captcha) belongs on Browser Run or a machine.

For all of them: freeze agent operations before showing control, drain or cancel in-flight actions and discard pending captures. Pause listeners, recording and model screenshots during human control. On explicit handback, rotate the generation, recheck the destination and require a new snapshot. Cancel or expiry ends access. Never resume on a timer. A takeover marks the saved state as holding that member's login (see below).

## Saved browser state

A conversation's browser must survive a coffee break (decision 3). Each backend keeps it in a different place. [R2.3] The platform never puts saved state in events, logs, the library or tool results, and stores it only encrypted. An agent with `evaluate`, a shell or desktop input on the same host can still reach live session secrets. That is the real boundary.

| Backend | Where the state lives | Who can read it |
| --- | --- | --- |
| Browser Run | Encrypted blob in R2, its key wrapped in D1 | The Worker, with `SECRETS_KEY` |
| Linux VM | Same store as Browser Run. The live context sits in the supervisor, never in the snapshotted home | The Worker, with `SECRETS_KEY`. Root in the VM while the context is live |
| Rust machine, private mode | The conversation's Chromium profile folder on that machine | The daemon's user on that machine |
| Rust machine, shared tab | The person's own Chrome. Agentum saves nothing | The person |

**Whose login.** [R2.4] The `browser_states` row records `login_user_id`: the member who last took over or whose `fill_secret` call logged in. `browser_capabilities` shows it. Any run of the conversation restores the state, because conversations are already workspace-scoped and Dom accepts that. Peer runs never restore.

**What a saved state holds.** Cookies (HttpOnly included), localStorage and IndexedDB per origin, the open tabs (URL and order) and the active tab. sessionStorage, open forms, history and scroll position are lost when the live browser goes. Tab URLs go inside the encrypted blob, never in a D1 column, because URLs carry tokens. That retires `browser_sessions.current_url` (`packages/db/src/schema/agents.ts:98`).

The export is built in pieces, not with one `storageState({ indexedDB: true })` call, which would pull a Gmail-class IndexedDB of hundreds of MB into a 128 MB Worker before any cap applies. [R1.2]

1. Cookies through `context.cookies()`.
2. localStorage per origin, for every origin in the conversation's visited-origins list, which the driver keeps (the Durable Object on Browser Run, the supervisor on the VM). Playwright only exports origins its context has seen, and a reconnected context has seen nothing.
3. IndexedDB per origin, read in the page through a bounded script, origin by origin, while the running total stays under 8 MiB. Skip an origin that would pass the cap and record it in `trimmed`.

**Restore.** On Browser Run a reconnect only reaches `contexts()[0]` (`browser-run.ts:22-26`), so restore goes into the default context: `addCookies`, then for each origin an init script that writes localStorage and IndexedDB before page scripts run, then reopen the saved tabs. The VM restores the same way into a fresh context. The model gets only `restored: true`, the tab list, `trimmed` and the login user, never cookies or storage.

**Encryption.** Reuse `packages/services/src/crypto.ts`: AES-GCM 256 under `SECRETS_KEY`, with workspace, table, row and field as additional data, and `SECRETS_KEY_PREVIOUS` for rotation (`crypto.ts:1-18`). Use envelope encryption because the blob is large and lives in R2:

1. Each save makes a fresh random 32-byte data key and a fresh 12-byte IV.
2. Encrypt the state JSON with AES-GCM under the data key. The additional data is `["browser_states", workspaceId, rowId, version]`, so a blob copied to another row, or an older version replayed into this row, fails to decrypt.
3. Wrap the data key with `encryptSecret` under `{ workspaceId, table: "browser_states", rowId, field: "data_key:<version>" }`, so a wrapped key pairs with only one version. [R2.5]
4. Write the D1 row through `atomic` with the new version marked `pending`. Put the ciphertext in a dedicated R2 bucket, binding `BROWSER_STATE`, at `<workspaceId>/<rowId>/<version>`. Then mark the version current and delete the previous object. A separate bucket makes "the library never serves it" structural. The binding goes in all three wrangler places. [R2.5, R3]

The D1 row `browser_states` holds workspace, agent, conversation (`runs.session_id`), backend, version, pending version, wrapped data key, byte size, SHA-256 of the ciphertext, `trimmed`, `login_user_id`, `updated_at` and `expires_at`. A D1 dump alone gives wrapped keys. An R2 dump alone gives ciphertext. Reading a state needs both plus `SECRETS_KEY`, the same bar as workspace secrets today. This is not end-to-end encryption: a compromised Worker can read every state, just as it can read every secret.

Deleting the row stops Agentum from reading the state at once. It does not destroy the wrapped key everywhere: D1 Time Travel and any `wrangler d1 export` backup keep it for their retention window, and with the R2 object and `SECRETS_KEY` the state could be recovered until then. Dom accepts that window. [R2.5] Rotation does not re-wrap. Keep `SECRETS_KEY_PREVIOUS` for 24 hours after a rotation, after which every older state has expired.

**When it saves.** Browser Run saves after every write that changes the state hash, and the Durable Object alarm saves a dirty state 30 seconds before keep-alive ends. The VM saves on each 30-second alarm tick and before sleep. A Browser Run crash loses the last write at most. A VM crash loses at most one alarm interval. A decrypt authentication failure or a hash mismatch deletes the row and starts an empty browser with `restored: false`. A transient R2 or D1 error answers `session_lost` and keeps the row. [R1.2, R2.5]

**Rust machine, private mode.** The profile folder from "Private mode" holds everything, and Chromium's own session restore brings tabs and session cookies back. Nothing travels to the Worker. On Linux without a keyring Chromium uses its basic password store, which is not real encryption, so the protection is file permissions plus the machine's disk encryption. That is the same as the existing base profile (`apps/agentum/src/desktop/profile.rs:1-35`). The client deletes a folder when the Worker sends `browser_end`, and its own sweep deletes any folder untouched for 24 hours, so a machine that was offline still cleans up.

**Lifetime.** [R2.6] `expires_at` is the last browser call plus 24 hours. A tick job registered in `apps/web/src/server/tick/registry.ts` and `tick/jobs.ts` deletes expired rows, their objects, orphaned objects older than an hour with no current or pending row, and expired captures. Crons run only in production (`apps/web/wrangler.jsonc:81-83,146`), so every read also refuses a row past `expires_at`, and staging and previews rely on that. Archiving the conversation (`packages/services/src/sessions.ts:1062-1077`), archiving the agent, revoking the computer, changing the location, or the "Forget browser" control on the conversation ends the browser and deletes at once. No MCP tool can read, export or keep a saved state.

**Tests.** Unit: round trip, tampered ciphertext, wrong row, replayed old version, wrapped key from another version, rotation with the previous key, per-origin trim at 8 MiB, orphan sweep, expiry on read, transient R2 error keeps the row, no state field in events or tool results. Rust: profile folder mode, browser survives run end, kill and relaunch restores a session cookie and two tabs, 24-hour sweep. End to end: log in to a fixture site with `fill_secret`, let Browser Run keep-alive lapse and the VM sleep, send another message, and check the agent is still logged in on the same tabs. On Browser Run, also log in through Live View takeover.

## Build pieces

[R2.13]

* **Durable Object.** The Browser Run conversation object is a new class. Export it and bind it at top level, `env.staging` and `env.staging.previews` in `apps/web/wrangler.jsonc`, with a migration entry. The same three places get `BROWSER_STATE`.
* **Schema.** Add `browser_states` in its own schema file, `packages/db/src/schema/browser.ts`, because a foreign key to `sessions` from `agents.ts` is a circular import (`docs/v4/parallel-runs.md:446-453`). Replace `browser_sessions` with a conversation-keyed table there and drop the old one. Run `bun run generate` and commit `migrations/` with `meta/`. This supersedes the per-agent browser row in `parallel-runs.md`.
* **Runtime config and UI.** Add `browserLocation` (`browser_run`, `vm`, `machine`) and `browserMode` (`private`, `shared_tab`) to runtime config, validated against the agent's VM and paired computer. The profile gets a location picker, the conversation a "Forget browser" control and a capability line, and grant, takeover and approval items reach Needs you through `desk.railSources`. No new page.
* **Packaging.** The container image gets the supervisor, the `agentum-browser` user and `certutil`, then a rebuild. The Rust package gets the Chromium download, the AppArmor profile and the native host manifests. The extension builds from `apps/browser-extension`.
* **End-to-end scripts.** `scripts/e2e/browser-vm.ts` drives the VM supervisor against fixture sites. `scripts/e2e/browser-extension.ts` drives a real Chrome with the unpacked extension on a virtual display.

## Delivery and acceptance

The whole design ships as one build. The rows are build phases, each one task file under docs/tasks, not separate releases. Run `bun run test` from the root and `cargo test` in `apps/agentum` as applicable. Use synthetic sites and throwaway profiles for end-to-end tests.

| Task | Deliverable | Unit, Rust and end-to-end checks |
| --- | --- | --- |
| B1 | Probes that fix the fallbacks above | Browser Run: AX identity across reconnect, held connection in a Durable Object, dialogs, Live View for one member, per-origin export and restore into the default context. VM: Chromium sandbox as `agentum-browser`, NSS trust, memory per context. Extension: native framing, wrong extension IDs, `DOM.setFileInputFiles`, a signed-in fixture tab beside a decoy and detach. Machine: pinned Chromium with pipe and sandbox on Ubuntu 24.04 |
| B2 | Versioned contracts, registry, selection, approvals and session fencing | Unit-test legacy schemas, invalid IDs, deny precedence, expiry, audit, assistant exclusion from the registry, `set_agent_ask_before` refusing browser keys over OAuth. Rust-test shared wire fixtures. Exercise switch off, absent capability, revoked grants and parallel calls through MCP |
| B3 | Browser Run conversation object, tabs, AX, ref actions, saved state | Unit-test truncation, paging, stale refs across runs and the keep-alive alarm save. Run old five-tool flows and a two-tab form across runs, keep-alive lapse and a modal. Verify artifact and PDF isolation |
| B4 | VM supervisor, egress identity, network policy, lifecycle and saved state | Unit-test fake container failure, token stripping, per-hop injection and idle alarms. Run Chromium in the built image with concurrent conversations, denied hosts, the hostile-page and redirect tests, sleep, wake and cleanup |
| B5 | Machine browser frames, conversation Chromium, takeover | Unit-test relay routing and lease races. Rust-test flags, deadlines, profile folder, survival across run end, chunk digest, process cleanup and cancellation. Take over one browser and verify no agent input or capture during the hold |
| B6 | Shared tab behind local opt-in | Unit-test scoped grants and transcript suppression. Rust-test pairing, replay, `RunAs` refusal, 1 MB chunking and lost heartbeat. Verify real Chrome sign-in reuse, local handoff, Stop, origin change, hidden unrelated tabs and no access from a second run |
| B7 | Approvals, input-aware checks, press, hover, scroll, history, wait, diagnostics on every driver | Unit-test approval binding, new-destination checks, redaction and event overflow. Rust-test exact target checks and dialog interruption. Exercise changed forms, hostile page instructions, denied download, console, network and dialog decisions |
| B8 | Uploads, GIF, evaluation, `fill_secret`, capture expiry | Unit-test file ACLs, limits, evaluation denial, `fill_secret` never echoing and capture sweep. Rust-test chunk order and cleanup. Verify upload digest, bounded GIF playback, interrupted recording, evaluation timeout and absence of sensitive content from durable logs |

## Decisions (Dom, 16 Dec 2026)

1. Build everything in one go. No first release, no read-only phase. Phases B1 to B8 are build order only.
2. No OS account separation and no browser-only client on personal machines. Shared-tab mode runs on a same-user machine.
3. Browser state belongs to the conversation, not the run or the agent. Today `browser_sessions` is keyed by agent (`packages/db/src/schema/agents.ts:93-102`) and Browser Run drops the tab 150 seconds after the last call (`packages/services/src/browser/rules.ts:13-20`). The new design keeps a conversation's tabs, logins and storage across follow-up messages and breaks, restores them when the live browser has gone, and keeps parallel conversations of one agent apart.
4. No separate VM per run for sensitive browser jobs. Everything runs in the agent's shared VM.
5. Saved screenshots and GIFs expire after 24 hours unless kept explicitly.

## Choices made in the revision

The review left these open. The revision picks one answer each, in line with decisions 1 to 4. Dom can overturn any of them.

1. Logins: `fill_secret` from workspace secrets on every backend, plus Live View takeover on Browser Run and display takeover on machines. The VM has no human takeover.
2. Any run of the conversation may use a saved login. The row records whose login it is. Peer runs never restore.
3. Existing Browser Run agents keep today's no-ask behaviour for the five legacy tools. New operations and new agents get the defaults in the tool table.
4. Desktop operations never reach the private browser, because it draws on its own display.
5. The VM runs one Chromium with a context per conversation, not a browser per run.
6. A dedicated R2 bucket for saved state.
7. Deleted states stay recoverable from D1 Time Travel and backups for their retention window.
8. The extension ships unpacked with a fixed key. No Web Store listing.
