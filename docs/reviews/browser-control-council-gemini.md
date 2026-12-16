# Review of `docs/v4/browser-control.md`

Independent technical review against commit `963e045e`, current Playwright documentation, Chrome extension APIs, and Cloudflare Workers/Containers/Browser Run APIs.

## Blockers

### 1. The VM browser's "own egress identity" does not exist on Cloudflare Containers

* **Spec section:** "VM execution and sleep" (Credentials from the browser)
* **Evidence:**
  * `apps/web/worker-configuration.d.ts:3540-3543` (`Container.interceptOutboundHttps(addr: string, binding: Fetcher)` takes only a host and a binding for the entire container, with no process, user, or socket identity).
  * `apps/web/src/server/linux-vm/vm-session.ts:96-107` (registers one container-wide `SecretsOutbound` entrypoint with `props: { source: "vm", ...props }`).
  * `apps/web/src/server/secrets-outbound-run.ts:150-158` (still injects credentials on tokenless requests whenever `live.length === 1`).
  * CDP `Fetch.requestPaused` documentation (https://chromedevtools.github.io/devtools-protocol/tot/Fetch/#event-requestPaused): `Fetch.requestPaused` carries `frameId` and `networkId`, not an `initiator` field (`initiator` lives on `Network.requestWillBeSent`, which arrives asynchronously).
* **Why it fails:** The spec relies on the VM browser supervisor going out "under its own egress identity" so `SecretsOutbound` refuses tokenless browser requests even when one run is live. Cloudflare Containers has no per-process or per-user egress identity. When one run is live, `SecretsOutbound` cannot tell a tokenless request made by Chromium (for example, a WebSocket upgrade or other request that bypasses `Fetch.requestPaused`) from a tokenless `curl` run in `bash`, so a hostile page in the VM browser can still trigger credential injection. In addition, the supervisor cannot read an initiator origin directly from `Fetch.requestPaused`.
* **Concrete fix:** Add a `requireToken: boolean` flag to `VmOutboundProps` in `apps/web/src/server/secrets-outbound-run.ts` and set it whenever the VM agent has browser control enabled in the VM, so `SecretsOutbound` refuses every tokenless request from that VM regardless of live run count (which already matches the `VM_FACTS` prompt in `apps/web/src/server/linux-vm/vm-tools.ts:36`). In the supervisor, validate the request against the committed document origin of `frameId` (and tracked top-level navigations), strip any page-supplied `X-Agentum-Egress-Token`, and attach the run token only on verified matches.

### 2. `browser_takeover` and input-dependent approvals cannot pause a run through stateless `/mcp`

* **Spec section:** "Tool contract", "Policy, data and approvals" (Ask before), "Human handoff"
* **Evidence:**
  * `apps/web/src/server/routes/mcp.ts:1-20, 448-554` (`/mcp` runs a stateless per-request Worker handler with `legacy: "stateless"`).
  * `apps/web/src/server/pi-run-gate.ts:316-356` and `packages/services/src/managed/gateway.ts:366` (`request_human_takeover` works only as a runtime-side custom tool that suspends the run inside the runner).
  * `apps/web/src/server/routes/machine-runs.ts:191-214` (`POST /:runId/requests` accepts only `kind: "approval"` and `kind: "question"`, rejecting `"takeover"` with 400).
  * `packages/services/src/requests.ts:602-614, 645-657, 712-729` (`takeoverComputer` fails when `agent.computerMachineId` is null, and `insertPending` deduplicates pending takeovers by `json_extract(display, '$.machineId')`).
  * `packages/services/src/takeover.ts:29-140` (`createTakeoverService` parses `takeoverDisplaySchema`, requires `display.machineId`, and acquires/releases the computer relay lease by `machineId`).
  * `packages/services/src/requests.ts:543-566` (`needsApproval` gates only by static `toolKey` before `/mcp` is called).
* **Why it fails:** A stateless Worker HTTP request on `/mcp` cannot stay open for minutes while a person completes a login, CAPTCHA, or Needs you approval. If `browser_takeover` or an input-dependent check (`navigate` or `click` to a new origin, `dialog(accept)`) simply opens a request row and returns `{ requestId }`, no runtime waits for the person. On Browser Run, opening `kind: "takeover"` immediately throws `Agent has no computer`. Furthermore, on a `click` that causes a cross-origin navigation or redirect, the browser service cannot know the destination origin until after the click fires, and it cannot hold a paused network request open across human think time inside a 15-second tool timeout.
* **Concrete fix:**
  1. Define a runtime wait mechanism across all three runtimes: either make `browser_takeover` a runtime-side tool (and extend `POST /:runId/requests` in `machine-runs.ts` plus `apps/agentum/src/approvals.rs` to support `kind: "takeover"` and long-poll `GET /:runId/requests/:id?wait=25`), or define a structured `pending_request` MCP error/result envelope that `PiRun`, the managed gateway, and the machine daemon intercept and wait on before re-calling or returning the outcome.
  2. Extend `takeoverDisplaySchema`, `requests.ts:645-729`, and `takeover.ts` with a discriminated target (`computer`, `browser_run`, `browser_machine`, `browser_shared_tab`) deduplicated by conversation ID instead of `machineId`.
  3. For new-destination checks triggered by `click`, abort the unapproved cross-origin navigation in the driver, return a structured denial naming the blocked origin and a pending approval request ID (or instruct the model to call `browser_navigate` after approval), rather than holding the browser or `/mcp` open mid-click.

### 3. Shared-tab grant initiation and Needs you correlation are missing

* **Spec section:** "Computer transport and profile consent" (Signed-in mode), "Tool contract", "Build pieces" (Runtime config and UI)
* **Evidence:**
  * `docs/v4/browser-control.md:10, 31, 45-70, 116, 216`.
* **Why it fails:** A shared-tab grant lasts for one run only (lines 10 and 116), and line 216 says grant items reach Needs you through `desk.railSources`. At run start, zero tabs are granted. The tool contract contains no tool to request a tab grant, line 31 forbids MCP tools from granting or widening access, and the spec never defines what opens the grant request in `run_requests` / `desk.railSources`, whether the run pauses waiting for the person to pick a tab in Chrome, how the extension learns about a pending run asking for a tab, or how the local extension gesture resolves the Needs you item and advances the server-side grant epoch.
* **Concrete fix:** Specify the full shared-tab grant handshake: define the trigger (either a dedicated `browser_request_tab` tool or an automatic pending grant request opened on the first browser call when no tab is granted), add a `browser_grant` request kind (or `takeover` variant) in `run_requests` and `desk.railSources`, send the pending grant metadata (workspace, agent, run ID, reason, allowed origins) over the computer relay to Rust and the native host so the extension popup can display it, pause the run through the runtime wait path from finding 2, and complete the request when the person clicks Grant on a chosen tab in Chrome. Also specify that `new_tab` and `close_tab` report `unsupported` in shared-tab mode.

### 4. Restoring IndexedDB and `localStorage` via `context.addInitScript` is broken

* **Spec section:** "Saved browser state" (What a saved state holds, Restore)
* **Evidence:**
  * `docs/v4/browser-control.md:183-189`.
  * Playwright `browserContext.addInitScript` documentation (https://playwright.dev/docs/api/class-browsercontext#browser-context-add-init-script): init scripts run synchronously on every navigation and frame creation in the context, and cannot await asynchronous IndexedDB transactions before page scripts execute.
* **Why it fails:**
  1. *Async race:* IndexedDB (`indexedDB.open`, transactions, object store writes) is asynchronous. An init script cannot block document scripts until IndexedDB writes finish, so apps that read auth tokens from IndexedDB on load (Firebase, Slack, Notion, Linear) race against the restore and log out.
  2. *Reload clobbering and cross-origin exposure:* `context.addInitScript` runs in every frame of every origin for the lifetime of the context. Reloading a tab re-runs the script and overwrites fresh tokens with stale snapshot data. Embedding up to 8 MiB of serialized state in a context-wide init script also compiles that payload inside every subframe and unrelated origin.
  3. *Uncapped `localStorage` and lossy JSON:* Line 187 caps only IndexedDB at 8 MiB, leaving cookies and `localStorage` uncapped across all visited origins, which can exhaust the 128 MiB Worker/DO memory budget. Plain JSON also corrupts typed IndexedDB values (`Uint8Array`, `ArrayBuffer`, `Date`, `Blob`, `Map`, `Set`, `BigInt`) and drops object store schemas (`keyPath`, `autoIncrement`, indexes).
* **Concrete fix:** Do not use `addInitScript` for storage restore. Before opening the saved tabs, restore each saved origin by intercepting a synthetic local URL (`https://<origin>/__agentum_restore__`) with a local `200 text/html` empty document (no outbound network call), awaiting the `localStorage` and IndexedDB writes (including database version, object store `keyPath`/`autoIncrement`, and indexes) via `page.evaluate`, and tearing down the synthetic route before navigating the real tabs. Enforce a single 8 MiB cap across the entire serialized state (cookies, `localStorage`, and IndexedDB combined), use a typed serialization envelope for binary/Date values, and skip non-extractable `CryptoKey` records while marking the origin in `trimmed`.

### 5. Playwright `page.route` does not intercept HTTP redirects on Browser Run

* **Spec section:** "Policy, data and approvals" (Destination policy)
* **Evidence:**
  * `docs/v4/browser-control.md:146` ("Browser Run checks the origin at dispatch and uses `page.route` on top-level navigations and redirects").
  * Playwright Network documentation (https://playwright.dev/docs/network#handle-requests): `page.route` triggers only on the initial request, and Chromium follows 301/302/307/308 redirects internally without re-invoking the route handler.
* **Why it fails:** An allowed origin that responds with a `302` redirect to a denied origin or a private/metadata IP bypasses `page.route` completely on Browser Run. The spec itself recognizes Playwright route limitations on redirects in the VM section (line 133), yet specifies `page.route` for Browser Run.
* **Concrete fix:** Use CDP `Fetch.enable` and `Fetch.requestPaused` on Browser Run (as specified for the VM) so every redirect hop fires `Fetch.requestPaused` and is checked against the destination policy before `Fetch.continueRequest` or `Fetch.failRequest`.

### 6. Connection-time DNS checks and socket policy on VM and Machine Private Mode require a local egress proxy

* **Spec section:** "Policy, data and approvals" (Destination policy), "Computer transport and profile consent" (Private mode), "VM execution and sleep"
* **Evidence:**
  * `docs/v4/browser-control.md:99-106, 122-125, 145`.
* **Why it fails:** Line 145 requires VM and Machine Private Mode to "check DNS results at connection time and on every redirect, and enforce subresource, popup, frame, socket and download policy at the interception point." Neither backend specifies a local egress proxy. CDP `Fetch.requestPaused` exposes only URLs, not resolved IP addresses, so doing a separate DNS lookup in Node or Rust before `Fetch.continueRequest` suffers from DNS rebinding (TOCTOU) when Chromium resolves the hostname again to connect. CDP `Fetch` also misses WebSockets, WebRTC non-proxied UDP/ICE probes, and browser-internal connections.
* **Concrete fix:** Add a local HTTP/CONNECT egress proxy inside both the VM supervisor and the Rust daemon (bound to loopback with a per-launch proxy credential), launch Chromium with `--proxy-server`, `--proxy-bypass-list=<-loopback>`, and `--force-webrtc-ip-handling-policy=disable_non_proxied_udp`, and perform DNS resolution and private/loopback/link-local IP filtering inside the proxy right before opening the TCP socket.

### 7. Adding a Wrangler `migrations` entry breaks deployment because `wrangler.jsonc` uses declarative `exports`

* **Spec section:** "Build pieces" (Durable Object)
* **Evidence:**
  * `docs/v4/browser-control.md:214` ("Export it and bind it at top level, `env.staging` and `env.staging.previews` in `apps/web/wrangler.jsonc`, with a migration entry").
  * `apps/web/wrangler.jsonc:57-80` (`// Durable Object classes, declared with exports (the declarative form of the legacy migrations array, which a Worker cannot use together with it).`).
* **Why it fails:** Wrangler rejects a config that combines `"exports"` and `"migrations"`. Following line 214 literally breaks production, staging, and preview deploys.
* **Concrete fix:** Register the new Browser Run Durable Object class in the top-level `"exports"` map in `apps/web/wrangler.jsonc` with `{ "type": "durable-object", "storage": "sqlite" }` (inherited by `env.staging` and `env.staging.previews`), and add its binding to `durable_objects.bindings` in all three places. Do not add a `migrations` array.

### 8. `fill_secret` omits agent-grant and `allowedHosts` checks and leaves `login_user_id` undefined

* **Spec section:** "Tool contract", "Policy, data and approvals" (Data access), "Saved browser state" (Whose login)
* **Evidence:**
  * `docs/v4/browser-control.md:60, 149, 179`.
  * `packages/services/src/secrets.ts:5-9, 154-205` (workspace secrets are granted per agent via `agent_secrets`, separated into `env` vs `proxy` modes, and `env` secrets carry `allowedHosts`).
  * `apps/agentum/src/computer.rs:200-308` (local audit logger writes frame fields unless explicitly excluded).
* **Why it fails:** Saying `fill_secret` "reads a workspace secret on the server side" omits three required checks: (1) that the secret is granted to this agent and allowed under `effectiveRunScope`, (2) that it is an `env` secret (never a `proxy` secret) with a non-empty `allowedHosts` matching the target document's current origin right before filling, and (3) that the target input is actually a sensitive field. Without `allowedHosts` enforcement, a prompt-injected agent can fill any workspace secret into an attacker-controlled origin or a visible text input. In addition, line 179 records `login_user_id` as "the member whose `fill_secret` call logged in", but `fill_secret` runs under a `run` principal against a workspace-owned secret, so there is no member ID when Always allow is active.
* **Concrete fix:** Require `fill_secret` to verify the agent's `agent_secrets` grant, `effectiveRunScope`, `mode === "env"`, and a non-empty `allowedHosts` match against the resolved target origin immediately before typing (rechecked by the driver before inserting bytes). Require the Rust audit log and computer relay never to log `fill_secret` values. Define `login_user_id` as the approving user ID when approved interactively, or `runs.onBehalfOfUserId` (nullable) when auto-allowed.

---

## Important

### 9. Browser Run DO cannot release a `launch()` handle without killing the session, and no run-end hook exists

* **Spec section:** "One service and three drivers" (Browser Run driver), "Computer transport and profile consent"
* **Evidence:**
  * `apps/web/src/server/browser-run.ts:71-76` (`close()` on a browser from `launch()` ends the remote session; `close()` on a browser from `connect()` only disconnects).
  * `apps/web/node_modules/@cloudflare/playwright/index.d.ts:126-131` (`acquire` + `connect` exist separately from `launch`).
  * `apps/web/src/server/compose.ts:1239` (shows how `takeover.onEvent` subscribes to `events.onAppend`).
* **Why it fails:** If the Browser Run DO calls `launch()` and holds the connection during a run, calling `browser.close()` at run end terminates the remote browser instead of keeping it alive for 10 minutes. Also, the spec expects run-end cleanup in four places (releasing the Browser Run held connection, cancelling in-flight machine ops, dropping Rust's run channel, ending shared-tab grants) without naming the hook that fires when a run finishes or its lease expires. Finally, if the alarm reconnects 30 seconds before `keep_alive` ends to export dirty state, running CDP commands resets Browser Run's inactivity timeout for another 10 minutes unless the alarm explicitly closes the browser, and the spec does not declare which DO fields (`browserSessionId`, `visitedOrigins`, `dirty`, `generation`) persist in `ctx.storage` across DO restarts.
* **Concrete fix:** Create Browser Run sessions with `acquire(binding, { keep_alive: 600_000 })` followed by `connect(binding, { sessionId, persistent: true })`, so `browser.close()` always disconnects without ending the session. In the pre-expiry alarm, export dirty state and then send CDP `Browser.close` so idle browsers stop billing immediately. Persist `browserSessionId`, `visitedOrigins`, `dirty`, and `generation` in DO `ctx.storage`. Register a `browser.onRunEvent` listener on `events.onAppend` in `compose.ts` for terminal run events (`run.completed`, `run.failed`, `run.cancelled`, `run.interrupted`).

### 10. Machine private-mode takeover has no display routing path in `desktop.ts`, `computer-relay-core.ts`, or `computer.rs`

* **Spec section:** "Computer transport and profile consent" (Private mode), "Human handoff"
* **Evidence:**
  * `apps/web/src/server/routes/desktop.ts:55-58, 223-245` (accepts only `?run=<runId>` and forwards `RELAY_HEADER_VIEWER_RUN`).
  * `apps/web/src/server/computer-relay-core.ts:600-629` (`routed()` strips client routing fields and routes `desktop_*` ops only by `principal.runId` or base desktop).
  * `apps/agentum/src/computer.rs:318-355` (`desktop_op` routes only to `self.runs.get(run_id)` or `self.desktop`).
* **Why it fails:** Private Chromium runs on a per-conversation Xvfb display separate from the run display (line 103), so `desktop-screen.tsx` cannot view or control it through the existing `?run=` path without new routing in `desktop.ts`, `computer-relay-core.ts`, and `computer.rs`.
* **Concrete fix:** Add a viewer target parameter (such as `?browserConversation=<sessionId>`) on `/api/machines/:id/desktop`, authorize it strictly against an active browser takeover lease held by the signed-in user, have the relay stamp a server-only `browser_conversation_id` field (stripping any client-supplied copy), and dispatch `desktop_screenshot`, `desktop_input`, and clipboard ops in `computer.rs` to that conversation's browser Xvfb display while rejecting `browser_conversation_id` for all agent principals.

### 11. `chrome.debugger` cannot block downloads before bytes hit disk in shared-tab mode

* **Spec section:** "Policy, data and approvals" (Downloads)
* **Evidence:**
  * `docs/v4/browser-control.md:148` ("Deny downloads by default on every backend. Forbid agent actions that start one unless the driver can deny before bytes reach disk").
  * Chrome DevTools Protocol / `chrome.debugger` restrictions (https://developer.chrome.com/docs/extensions/reference/api/debugger): `chrome.debugger` attaches at tab scope and rejects browser-level commands (`Browser.setDownloadBehavior`), while `Page.setDownloadBehavior` is deprecated/blocked in extension debugger sessions. `chrome.downloads.onCreated` fires after a download starts and lacks a reliable `tabId`, so it cannot safely isolate one tab from the user's other tabs.
* **Why it fails:** Enforcing line 148 literally makes `click`, `navigate`, and `evaluate` forbidden in shared-tab mode.
* **Concrete fix:** In shared-tab mode, intercept `Content-Disposition: attachment` and non-inline document responses in `Fetch.enable({ requestStage: "Response" })` on the attached tab and refuse clicks on `<a download>` links, and explicitly document the residual limitation for shared-tab mode (matching line 147's explicit carve-out for shared-tab network isolation).

### 12. `agents.update` bypasses browser-settings ownership checks and `browser.end` on location change

* **Spec section:** "One service and three drivers", "Build pieces" (Runtime config and UI)
* **Evidence:**
  * `packages/services/src/agents.ts:73, 202-213, 1027-1047` (`runtimeConfig` accepts arbitrary JSON keys; `assertOwnerOnlyFields` checks only `subagents` and `handsTo`).
  * `apps/web/src/components/agent/profile/browser-switch.tsx:26-31` (mutates `runtimeConfig.browser` through `agents.update`).
* **Why it fails:** Storing `browserLocation`, `browserMode`, and `browserNewDestinations` in `agents.runtimeConfig` while leaving `agents.update` open to any workspace member lets a non-owner overwrite browser settings through `agents.update` and change `browserLocation` without ending the conversation's live browser or deleting saved state.
* **Concrete fix:** Forbid mutating any `browser*` keys in `agents.update` (rejecting diffs on those keys so callers must use the browser-settings service) or enforce `assertOwnerOrAdmin`, validate against VM/machine availability, and invoke `browser.end` inside `agents.update` whenever browser location or mode changes. Update `BrowserSwitch` to call the new browser-settings tRPC procedure.

### 13. Capture expiry under `browser-captures/` conflicts with `library_entries` schema, run write ACLs, and `library_versions` retention

* **Spec section:** "Policy, data and approvals" (Audit and retention), "Build pieces" (Schema)
* **Evidence:**
  * `packages/db/src/schema/library.ts:26-47` (`library_entries` has no `expires_at` column).
  * `packages/db/src/schema/library.ts:50-85` (`library_versions` stores immutable blobs at `${workspaceId}/library-versions/<id>` even after a file is deleted, until `LIBRARY_VERSION_KEEP_DAYS` elapses).
  * `packages/services/src/library.ts:167-173` (`canWriteAt` permits a run to write only under `agents/<slug>/` and explicit write grants).
* **Why it fails:** Writing to a top-level `browser-captures/` path as a `run` principal is rejected by `canWriteAt`. Line 215 omits the `expires_at` schema change entirely. Deleting an expired entry via standard library delete leaves the screenshot or GIF bytes alive in `library_versions` and R2, defeating Decision 5's 24-hour expiry.
* **Concrete fix:** Place captures under `agents/<slug>/browser-captures/<runId>/...` (or add a dedicated internal `library.writeCapture` method), add an indexed nullable `expires_at` column to `library_entries` (or a `browser_captures` table) in the schema migration, bypass `library_versions` for expiring captures (or delete their `library_versions` rows and R2 blobs during the tick sweep), and expose a `keepCapture` procedure that clears `expires_at`.

### 14. `browser_upload` requires a "versioned library file ID" that VM and machine runs cannot look up

* **Spec section:** "Tool contract", "Policy, data and approvals" (Data access)
* **Evidence:**
  * `packages/db/src/schema/library.ts:26-47` (`library_entries` is keyed by `(workspaceId, path)` and has no `id` column).
  * `apps/web/src/server/mcp/ports.ts:207-230` (`resolveRunFiles` sets `libraryFiles: false` on Linux VM and synced machine runs, hiding `library_list`, `library_read`, and `library_versions`).
  * `packages/mcp/src/tools/library.ts:67, 100-165` (agents address library files by path and `etag`, not by `library_versions.id`).
* **Why it fails:** An agent on a VM or synced machine knows only the file's library path (e.g. `/library/agents/<slug>/tasks/<runId>/file.pdf`), not a database row ID from `library_versions`. Even on cloud isolate runs, `library_list` and `library_read` return `path` and `etag`, not `library_versions.id`.
* **Concrete fix:** Have `browser_upload` take `{ tabId, ref, path, etag? }` (normalizing leading `/library/` just like `packages/mcp/src/tools/library.ts:67`). On the server, verify `canReadAt`, resolve the matching `library_versions` row and its `sha256` + `blobKey`, bind that digest into the ask-before approval record, and stream those exact bytes to the driver.

### 15. VM `Dockerfile` installs Chromium under `/root`, unreadable by `agentum-browser`, and B1 lacks a sandbox fallback

* **Spec section:** "VM execution and sleep", "Tool contract" (Feature fallback), "Build pieces" (Packaging)
* **Evidence:**
  * `apps/web/container/Dockerfile:22-30` (`playwright install --with-deps chromium` runs as root with default `HOME=/root`, placing Chromium in `/root/.cache/ms-playwright` and symlinking `/root/.node_modules`).
  * `docs/v4/browser-control.md:84-91, 124, 226`.
* **Why it fails:** The non-root `agentum-browser` user cannot read Chromium under `/root/.cache/ms-playwright` or load Playwright from `/root/.node_modules`. In addition, B1 probes whether Chromium's Linux sandbox works as `agentum-browser` inside Cloudflare Containers (line 226), yet the Feature fallback table (lines 86-91) defines no fallback if Cloudflare's container runtime restricts `CLONE_NEWUSER` or SUID sandboxing.
* **Concrete fix:** Set `ENV PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright` before `playwright install --with-deps chromium` in `apps/web/container/Dockerfile`, `chmod -R a+rX /opt/ms-playwright`, install the supervisor's Node dependencies in `/opt/agentum-browser`, and add a B1 fallback entry specifying whether `--no-sandbox` inside the Firecracker microVM is accepted or whether the VM backend disables browser support when the Chromium sandbox self-test fails.

### 16. Private profile path misuses `Paths::state(name)`, and offline `browser_end` can resurrect forgotten profiles

* **Spec section:** "Computer transport and profile consent" (Private mode), "Saved browser state" (Rust machine, private mode)
* **Evidence:**
  * `apps/agentum/src/instance.rs:296-309` (`state(&self, name: &str)` returns `self.state_root.join(name)`, where `name` is the instance name, not a subdirectory name; compare `runs.rs:102` using `state.join("dr")`).
  * `docs/v4/browser-control.md:101, 105, 204-206`.
* **Why it fails:** Passing `"browser"` to `paths.state("browser")` creates a directory beside instances, breaking multi-instance isolation and colliding with an instance named `browser`. Separately, if "Forget browser", conversation archive, location change, or computer revocation happens while the machine is offline, `browser_end` is not delivered; if the machine reconnects within 24 hours and the conversation reopens private mode, Rust relaunches the stale profile folder.
* **Concrete fix:** Store conversation profiles under `paths.state(&instance).join("browser").join(conversation_id).join(generation)` (and the pinned Chromium binary under `paths.state_root().join("chromium-<revision>")`). Require Rust on `browser_open` to delete any older generation folders under `<conversation_id>/` before launching, and persist pending `browser_end` tombstones on the server to flush when the machine reconnects.

### 17. Internal contradictions in tool schemas, version negotiation, `browser_save`, and `browser_dialog` ask key

* **Spec section:** "One service and three drivers", "Tool contract", "Computer transport and profile consent", "Policy, data and approvals" (Ask before)
* **Evidence:**
  * `docs/v4/browser-control.md:33, 45-75, 97, 151-154, 176-177, 204`.
  * `apps/web/src/server/routes/mcp.ts:448-554` (no custom tool-schema version negotiation exists on `/mcp`).
  * `packages/services/src/requests/ask-keys.ts:90-125` (maps one static tool key per tool).
* **Why it fails:** Four direct contradictions block a clean implementation:
  1. Line 74 keeps `text` as the `browser_snapshot` default for "old clients" and advertises `ax` "through a negotiated version", but stateless `/mcp` has no version negotiation mechanism with Claude Code, Pi, or Managed runtimes.
  2. Line 33 keeps the five legacy tools "with their current schemas", while line 74 shrinks their schema limits (`4000` to `500`, `500_000` to `10_000`), adds `tabId`/`ref`/`format`/`rootRef`/`cursor`, and allows `selector` only on Browser Run even though `tools/list` publishes one schema for all backends.
  3. Line 97 adds `browser_save` to the machine relay op union, contradicting lines 176-177 and 204 ("Nothing travels to the Worker" in private mode, "Agentum saves nothing" in shared mode).
  4. Line 68 sets `browser_dialog` ask default to `accept: yes, others never`, while line 151 keeps "One ask key per tool, as today". Adding `harbourmaster/browser_dialog` to `askKeysOf` would gate `inspect` and `dismiss`; omitting it breaks `Always allow` and `set_agent_ask_before`.
* **Concrete fix:** Drop the undefined version negotiation and default `browser_snapshot` to `ax` (keeping `format: "text"` for explicit callers, since Dom is the only user and all runtimes update together). State explicitly that `browser_click` and `browser_fill` schemas accept optional `selector` on all backends and return `unsupported` on VM/Machine. Remove `browser_save` from the machine relay union. Define a dedicated action key `harbourmaster/browser_dialog_accept` checked inside the browser service only when `action === "accept"`, and register it in `BUILTIN_ACTIONS` and `PLATFORM_TOOL_LABELS` without placing `harbourmaster/browser_dialog` in generic pre-tool gating.

---

## Minor

### 18. Per-write state hashing on Browser Run and concurrent alarm exports on VM risk DO memory and latency failures

* **Spec section:** "VM execution and sleep" (Sleep), "Saved browser state" (What a saved state holds, When it saves)
* **Evidence:**
  * `docs/v4/browser-control.md:138, 186-188, 202`.
  * `apps/web/src/server/linux-vm/vm-core.ts:564-591, 967-981` (`active()`/`call()` bumps `lastActivity = now()`).
* **Why it fails:** Exporting cookies, all visited origins' `localStorage`, and up to 8 MiB of IndexedDB after every `click`/`type`/`fill` just to compute a state hash adds heavy latency and requires reopening tabs for previously visited origins that are no longer open. On the VM, exporting up to 20 dirty contexts in parallel inside the 30-second alarm risks OOMing the 128 MiB `VmSession` DO, and calling `active()` from the alarm would refresh `lastActivity` and prevent the VM from ever sleeping.
* **Concrete fix:** Capture an origin's storage when a tab navigates away from or closes it, mark state dirty on writes, and debounce Browser Run saves (on navigation, tab close, run end, a 15 to 30 second dirty timer, and the pre-keep-alive alarm). In `VmSession.alarm()`, invoke `container.exec` directly (bypassing `active()`/`call()` so `lastActivity` stays untouched) and export dirty contexts strictly one at a time.

### 19. Two-phase `browser_states` insert needs nullable initial columns and consistent AAD field order

* **Spec section:** "Saved browser state" (Encryption)
* **Evidence:**
  * `docs/v4/browser-control.md:191-198`.
  * `packages/services/src/crypto.ts:95-103` (encodes `[workspaceId, table, rowId, field]`).
* **Why it fails:** On the first save of a conversation, step 1 inserts a `pending` row before the R2 blob exists, so `version`, `wrapped_data_key`, `byte_size`, and `sha256` have no committed values yet. In addition, line 194 puts `"browser_states"` before `workspaceId` in the AAD array, reversing the order in `crypto.ts:97-102`.
* **Concrete fix:** Make `version`, `wrapped_data_key`, `byte_size`, and `sha256` nullable on `browser_states`, treat rows with `version IS NULL` as empty on read, and order the blob AAD as `[workspaceId, "browser_states", rowId, String(version)]`.

### 20. macOS support boundary for machine private mode is unstated

* **Spec section:** "Computer transport and profile consent" (Private mode, Signed-in mode)
* **Evidence:**
  * `docs/v4/browser-control.md:103, 114`.
  * `apps/agentum/src/desktop.rs:377` (`if !cfg!(target_os = "linux")` disables Xvfb desktop support on non-Linux hosts).
* **Why it fails:** Line 114 supports Linux and macOS for native messaging manifests, while line 103 requires Xvfb for private mode. Builders do not know whether `--allow-browser=private` should fail on macOS or launch headless without takeover.
* **Concrete fix:** State explicitly that `--allow-browser=private` is Linux-only (refusing with a fixed fault on macOS), while `--allow-browser=shared-tab` supports both Linux and macOS.

### 21. Minor code-boundary and citation fixes

* **Spec section:** "What changes", "VM execution and sleep", "Tool contract" (Events and media)
* **Evidence:**
  * `apps/web/src/components/agent/profile/profile-logic.ts:168-184` (`browserConfig` closes on line 184, not 183).
  * `apps/web/src/server/linux-vm/vm-core.ts:132-148` (`VmContainer.exec` and `VmProcess` do not yet expose `stdin`, though `Container.exec` in `apps/web/worker-configuration.d.ts:3512, 3521` supports it).
  * `apps/agentum/Cargo.toml:14` (the `image` crate currently enables only `["jpeg", "png"]`, not `"gif"`).
* **Concrete fix:** Update the `profile-logic.ts` range to `168-184`, note the `VmContainer`/`fake-vm.ts` `stdin` extension in B4, and add the `"gif"` feature (or `gif` crate) to `apps/agentum/Cargo.toml` in B8.

---

## Verdict

No. A team cannot build from this spec as it stands. The architecture has the right high-level shape, and nearly all existing codebase citations hold, but eight blockers will stop implementation or ship security holes: Cloudflare Containers has no per-process egress identity to isolate VM browser traffic from single-run tokenless credentials; stateless `/mcp` cannot pause runs for `browser_takeover` or input-dependent approvals, and the existing takeover service requires a `machineId`; the shared-tab grant handshake is missing; `addInitScript` cannot reliably restore IndexedDB; `page.route` misses HTTP redirects on Browser Run; connection-time DNS and socket enforcement on VM and Machine Private Mode require an unspecified local egress proxy; adding a Wrangler `migrations` entry breaks the declarative `exports` config; and `fill_secret` omits agent-grant and `allowedHosts` verification. Resolve those eight items and the important plumbing gaps (especially `acquire`+`connect` lifecycle, capture expiry against `library_versions`, `browser_upload` paths, and `Dockerfile` permissions) before opening B1-B8 task files.

## Disagreements with `docs/reviews/browser-control-spec.md`

Several blockers in the revised spec came directly from fixes proposed in the earlier review:

* **R1.3 (VM egress identity and `Fetch.requestPaused` initiator):** The earlier review recommended giving the VM supervisor "its own egress identity" and checking the initiator origin in `Fetch.requestPaused`. Cloudflare Containers' `interceptOutboundHttps` (`apps/web/worker-configuration.d.ts:3543`) has no per-process identity, and `Fetch.requestPaused` has no `initiator` field. The real fix requires enforcing `X-Agentum-Egress-Token` unconditionally for VMs with browser control enabled (or blocking credentialed hosts in a supervisor-owned proxy) and matching `frameId`'s committed document origin.
* **R1.2 (`addInitScript` restore, per-write hashing, and IndexedDB-only cap):** The earlier review proposed restoring `localStorage` and IndexedDB through an init script, hashing on every write, and capping only IndexedDB at 8 MiB. An init script races with page scripts on async IndexedDB, overwrites fresh tokens on reload, and exposes cross-origin state across frames; `localStorage` also needs to sit inside the total 8 MiB cap; and per-write full export/hashing is too heavy for a 128 MiB DO.
* **R2.8 (`page.route` on Browser Run):** The earlier review recommended `page.route` for Browser Run destination checks. Because Playwright's `page.route` does not fire on HTTP redirects, Browser Run needs CDP `Fetch.enable` and `Fetch.requestPaused` instead.
* **R2.1 and R1.4 (input-aware approvals and `fill_secret`):** The earlier review recommended opening input-aware requests inside the browser service without addressing how stateless `/mcp` pauses any runtime (or how `takeover.ts` handles targets without a `machineId`), and recommended `fill_secret(ref, secretName)` without requiring `agent_secrets` grant checks and `allowedHosts` origin matching.
* **Section 6 (`instance.rs:296` citation):** The earlier review marked `instance.rs:296` as OK, missing that `Paths::state(&self, name)` expects the instance name rather than `"browser"`.

