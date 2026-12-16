# Council review (round 2) of `docs/v4/browser-control.md`

Independent review of revision 3 at commit `5473b116` against the codebase, `@cloudflare/playwright` 1.3.5, Cloudflare Worker/Container/Browser Run APIs, Chrome DevTools Protocol, and Chrome extension APIs.

## Part 1: Round 1 finding status

### Blockers

1. **VM browser "own egress identity" does not exist on Cloudflare Containers: Partly resolved.**
   Revision 3 drops the nonexistent per-process egress identity, adds `requireToken: true` to `VmOutboundProps`, fails closed when outbound registration has not completed, and switches from `Fetch.requestPaused`'s nonexistent `initiator` to `Page.frameNavigated` origin tracking (lines 187-193). Two defects remain in the replacement: Rule 2 on line 190 does not require the request URL's own origin to match the credentialed origin (leaking `X-Agentum-Egress-Token` to third-party hosts that `SecretsOutbound` does not intercept), and neither `/mcp` nor `VmSession` holds the raw run token (`pi-run.ts:1051-1064` sends only `tokenHash` to `VmSession`). See new blocker 2.

2. **`browser_takeover` and input-dependent approvals cannot pause a run through stateless `/mcp`: Partly resolved.**
   Revision 3 moves takeover onto `request_human_takeover` with a discriminated target keyed by conversation, moves pre-call input rules to the runtime gate, and uses fail-fast `approval_required` for late discoveries (lines 123-128, 229-235). However, the Managed runtime has no `needs-approval` call (`managed/gateway.ts:249-394`), `pi-run-gate.ts:196-205` caches `isRuled` without input, `approvals.rs` and `pi-run-gate.ts` hard-code `kind: "approval"` and the raw `toolKey` (breaking `browser_dialog_accept` and `browser_grant` while logging raw browser inputs), and Claude Code machine runs still have no path to expose `request_human_takeover`. See new blocker 1 and important 7.

3. **Shared-tab grant initiation and Needs you correlation are missing: Partly resolved.**
   Revision 3 defines the five-step grant handshake from the gate through Needs you, the relay, Rust, and the extension popup back to the grant epoch (lines 161-167). The runtime gate plumbing for `kind: "browser_grant"` is still missing across `machine-runs.ts:191-214`, `approvals.rs:243`, `pi-run-gate.ts:69-90, 275`, and `managed/service.ts:1441, 1547-1560`, and `needs-approval` returns only `{ required: boolean }`. See new blocker 1.

4. **Restoring IndexedDB and `localStorage` via `context.addInitScript` is broken: Resolved.**
   Revision 3 drops `addInitScript`, adopts Playwright's hidden blank-page per-origin restore before reopening real tabs, ports Playwright's typed value and schema serializer, persists the origins list inside the encrypted blob, skips non-extractable `CryptoKey` records into `trimmed`, and applies one 8 MiB cap across cookies, `localStorage`, and IndexedDB (lines 258-268).

5. **Playwright `page.route` does not intercept HTTP redirects on Browser Run: Resolved.**
   Revision 3 removes `page.route` on every host, uses CDP `Fetch.requestPaused` for top-level document requests and redirect hops everywhere, and adds Browser Run Guardrails for hostname restrictions (lines 201, 203). (Guardrails API wiring has a new issue in blocker 3.)

6. **Connection-time DNS checks and socket policy on VM and Machine Private Mode require a local egress proxy: Resolved.**
   Revision 3 adds a loopback forward proxy in the VM supervisor and machine sidecar that resolves DNS, filters private/loopback/link-local/metadata IPs before connecting, enforces allowlists on subresources and WebSockets, and sets `--proxy-server`, `--proxy-bypass-list=<-loopback>`, and `--force-webrtc-ip-handling-policy=disable_non_proxied_udp` (lines 148, 202). (Chromium proxy auth and multi-context routing have a new issue in blocker 5.)

7. **Adding a Wrangler `migrations` entry breaks deployment because `wrangler.jsonc` uses declarative `exports`: Resolved.**
   Revision 3 registers the new Durable Object class in the top-level `exports` map with `{ "type": "durable-object", "storage": "sqlite" }` and forbids adding `migrations` (line 302).

8. **`fill_secret` omits agent-grant and `allowedHosts` checks and leaves `login_user_id` undefined: Resolved.**
   Revision 3 reuses `packages/services/src/secrets.ts:789-831, 847-862` for grant and run-scope checks, restricts `fill_secret` to `env` secrets with non-empty `allowedHosts`, verifies HTTPS and `allowedHosts` at dispatch and right before typing, excludes payloads from Rust audit logs, forbids Always allow on `fill_secret`, and defines `login_user_id` from the approver or nullable `onBehalfOfUserId` (lines 77, 129, 210-217, 223, 256).

### Important

9. **Browser Run DO cannot release a `launch()` handle without killing the session, and no run-end hook exists: Partly resolved.**
   Revision 3 switches to `acquire` plus `connect`, persists `sessionId`, generation, visited origins, dirty flag, last call, and checkpoint in `ctx.storage`, and has the idle alarm export and close the session directly (lines 49-56). Two defects remain: line 51 omits `persistent: true` on `connect`, which drops contexts on reconnect (`browser-run.ts:22-26`), and line 46 subscribes the run-end hook only to `events.onAppend`, missing terminal run events emitted through `runs.onEvent` (`compose.ts:1240-1244`). See new blockers 3 and 4.

10. **Machine private-mode takeover has no display routing path in `desktop.ts`, `computer-relay-core.ts`, or `computer.rs`: Resolved.**
    Revision 3 adds a `browserProfile` viewer target on the desktop route checked against an active browser takeover lease held by the signed-in member, strips client copies in the relay, stamps a server-only field rejected for agent principals, and routes desktop and clipboard ops to that profile's Xvfb display in Rust (line 239).

11. **`chrome.debugger` cannot block downloads before bytes hit disk in shared-tab mode: Resolved.**
    Revision 3 drops the blanket forbid rule, uses `Fetch.enable` at the Response stage for attachment and non-inline document responses plus refusing `a[download]` clicks, and falls back to `chrome.downloads` cancel and delete with the residual window documented (lines 118, 169, 206).

12. **`agents.update` bypasses browser-settings ownership checks and `browser.end` on location change: Partly resolved.**
    Revision 3 adds `agents.browserSettings` (owner or admin on a browser session), refuses `browser*` changes through `agents.update`, moves `BrowserSwitch` to it, and triggers `browser.end` on `machineId` changes (line 301). However, `assertRuntimeConfig` only inspects the incoming config (`agents.ts:91-122`), `agents.create` is not guarded against unauthorized `browser*` keys, and cloud/managed computer reassignments change `agents.computerMachineId` in `packages/services/src/machines.ts:1041-1051`, not `agents.machineId`. See new important 10.

13. **Capture expiry under `browser-captures/` conflicts with `library_entries` schema, run write ACLs, and `library_versions` retention: Resolved.**
    Revision 3 stores captures in the dedicated `BROWSER_STATE` R2 bucket under `captures/` with a `browser_captures` table carrying `expires_at` 24 hours out, refuses expired reads regardless of cron, and copies to `agents/<slug>/browser-captures/<file>` only when the user clicks Keep (lines 225, 295, 303).

14. **`browser_upload` requires a "versioned library file ID" that VM and machine runs cannot look up: Resolved.**
    Revision 3 changes `browser_upload` to accept a library path (with or without `/library/`) and optional `etag`, checks `canReadAt`, resolves the current version's SHA-256 and blob on the server, binds the digest into the approval, and streams those exact bytes to the engine (lines 84, 219).

15. **VM `Dockerfile` installs Chromium under `/root`, unreadable by `agentum-browser`, and B1 lacks a sandbox fallback: Partly resolved.**
    Revision 3 sets `PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright` with `chmod -R a+rX`, puts supervisor dependencies in `/opt/agentum-browser`, and defines the `--no-sandbox` fallback in the table (lines 114, 179, 305). However, `Dockerfile:23-26` and `vm-core.ts:121-130, 634-639` do not propagate Dockerfile `ENV` to commands, so moving Chromium without adding `PLAYWRIGHT_BROWSERS_PATH` to `INSTALL_ENV` breaks existing Playwright skills in the VM. See new important 8.

16. **Private profile path misuses `Paths::state(name)`, and offline `browser_end` can resurrect forgotten profiles: Resolved.**
    Revision 3 puts conversation profiles under `paths.state(&instance).join("browser").join(<profile id>)` and the pinned Chromium binary under `paths.state_root().join("chromium-<revision>")`, deletes older folders of the same conversation before launch, persists server-side `browser_end` tombstones delivered before any `browser_open` on reconnect, and sweeps by last-command time rather than mtime (lines 139, 145-146, 149).

17. **Internal contradictions in tool schemas, version negotiation, `browser_save`, and `browser_dialog` ask key: Resolved.**
    Revision 3 removes version negotiation, defaults `browser_snapshot` to `ax` while keeping `format: "text"`, unifies legacy tool schemas with CSS selectors everywhere (plus Playwright selectors on Browser Run), removes `browser_save` from the machine transport, separates display labels for "never" tools from gateable keys, and adds `browser_dialog_accept` (lines 85, 90, 129, 137).

---

## Part 2: New findings and remaining gaps in revision 3

## Blockers

### 1. Input-dependent pre-call approvals and `browser_grant` do not work on the Managed runtime and break across Cloud and Machine gates

* **Spec section:** "Approvals and requests" (lines 123-130), "Shared tab on a machine" (lines 161-167).
* **Evidence:**
  * `packages/services/src/managed/gateway.ts:249-265, 368-394` and `packages/services/src/managed/service.ts:1395-1452, 1547-1560`: The Managed runtime has no `needs-approval` call. Anthropic's Managed Agents API evaluates a static per-tool-name `permission_policy` (`always_allow` or `always_ask`) sent in `mcpToolset` at session setup. Any tool with `always_allow` (such as `browser_navigate`, `browser_dialog`, or read/click tools in shared-tab mode) calls `/mcp` directly from Anthropic's servers without ever hitting `managed/service.ts:openRequest`. Even if those tools are set to `always_ask`, `openRequest` has no path to auto-confirm when an input-dependent check passes, always opens `kind: "approval"`, and `deliverAnswers` (`managed/service.ts:1547-1560`) routes every kind other than `"approval"` to `gateway.sendCustomToolResult` instead of `gateway.confirmTool` (which fails for MCP tool uses).
  * `apps/web/src/server/pi-run-gate.ts:196-205, 270-283`: `isRuled(runId, key)` caches `{ ruled: true }` keyed only by `${runId}\0${key}` for 30 seconds (`RULE_CACHE_MS`) without tool input, and `beforeTool` opens `kind: "approval"` with the raw `toolKey: key` (`harbourmaster/browser_dialog`), never `harbourmaster/browser_dialog_accept` or `kind: "browser_grant"`.
  * `apps/agentum/src/approvals.rs:171-248` and `apps/web/src/server/routes/machine-runs.ts:173-235`: `needs-approval` returns only `{ required: boolean }`; `approvals.rs` falls back to static `self.asking` when `!self.current`, always opens `kind: "approval"` with raw `tool_input` (violating line 128 "does not store raw arguments" and line 223 redaction) and the raw `toolKey`, and `machine-runs.ts:191-214` rejects `kind: "browser_grant"` (the spec only adds `kind: "takeover"` at line 234).
  * `packages/services/src/requests.ts:615-635, 658-671, 1736-1773`: `/mcp` receives standard MCP `{ name, arguments }` with no `toolUseId`, so `requests.open` and the browser service must share a canonical keyed `effectBinding` while keeping raw browser inputs out of `run_requests.display`.
* **Why it fails:** Implementing line 125 as written fails completely on Managed runs (input-dependent rules for new destinations, `browser_dialog(accept)`, and shared-tab grants never fire), breaks `browser_dialog_accept` and `browser_grant` on Cloud and Machine runs, and persists raw browser arguments (URLs with queries, scripts, typed values) into `run_requests.display`.
* **Concrete fix:**
  1. Extend `needsApproval` to take `{ runId, toolKey, input }` and return a structured decision: `{ action: "allow" } | { action: "ask", kind: "approval" | "browser_grant", effectiveToolKey: string, redactedSummary: string, binding: string }`. Bypass `pi-run-gate.ts`'s 30-second `rules` cache and `approvals.rs`'s `!self.current` fallback for all `harbourmaster/browser_*` keys.
  2. For Managed runs, set `permission_policy: { type: "always_ask" }` in `mcpToolset` for `browser_dialog`, for `browser_navigate` when `browserNewDestinations` is on, and for all browser tools when the agent uses `shared_tab` mode. In `managed/service.ts:openRequest`, evaluate `needsApproval` with `tool.input`; if it returns `allow`, call `gateway.confirmTool(..., "allow")` immediately and return `"answered"`; otherwise open `kind: "approval"` or `kind: "browser_grant"`. In `deliverAnswers`, route closed `browser_grant` rows to `gateway.confirmTool` rather than `sendCustomToolResult`.
  3. Add `kind: "browser_grant"` to `POST /:runId/requests` (`machine-runs.ts:191-214`), `OpenRequest` (`pi-run-gate.ts:69-90`), `approvals.rs`, and `outcomeText`. In `requests.ts:658-671`, store only `redactedSummary` and the keyed `effectBinding` (no raw `input`) for browser approval rows, and consume that `effectBinding` atomically via `consumeApprovedEffect` (`requests.ts:1736-1773`) when `/mcp` dispatches the call.

### 2. VM `Fetch.requestPaused` token rule leaks `X-Agentum-Egress-Token` to third-party origins, and the VM supervisor never receives the raw token

* **Spec section:** "VM execution and sleep" (Credentials from the browser, lines 187-193).
* **Evidence:**
  * Spec line 190 injects the run token in `Fetch.requestPaused` on "a request whose frame's committed document origin equals the credentialed origin, tracked from `Page.frameNavigated`" without requiring the request URL's own origin to match that credentialed origin.
  * `apps/web/src/server/linux-vm/vm-session.ts:96-107` and `apps/web/src/server/secrets-outbound-run.ts:92-97`: `container.interceptOutboundHttps` registers intercepts only for credentialed hosts, so `SecretsOutbound` strips `X-Agentum-Egress-Token` only on requests to those hosts.
  * `apps/web/src/server/pi-run.ts:1051-1064` and `apps/web/src/server/linux-vm/vm-core.ts:487-493`: `PiRun` mints the raw egress token and stores it only in `PiRun`'s `ctx.storage` (`EGRESS_TOKEN_KEY`), sending only `tokenHash` to `VmSession.setEgress`. Browser calls enter through stateless `/mcp` and `VmSession`, so neither `/mcp` nor the VM supervisor holds the raw token. In addition, `pi-run.ts:1049-1071` catches and logs `setEgress` errors instead of marking outbound setup failed.
* **Why it fails:** First, if a credentialed page (for example `https://app.example.com`) loads any third-party image, script, beacon, or XHR from `https://attacker.com`, its frame's committed document origin equals the credentialed origin; because `attacker.com` is not intercepted by `SecretsOutbound`, the raw `X-Agentum-Egress-Token` leaves the platform to `attacker.com`. If the agent holds two credentialed hosts, a page on host A also injects the token into cross-origin requests to host B. Second, the VM supervisor cannot inject any token because `VmSession` never receives the raw token.
* **Concrete fix:**
  1. In `Fetch.requestPaused`, always strip any page-supplied `X-Agentum-Egress-Token`. Inject the run's token only when `requestUrl.protocol === "https:"`, `requestUrl.hostname` is in this run's credentialed hosts, AND either (a) it is the agent-requested top-level navigation whose hop target matches the approved credentialed origin, or (b) `requestUrl.origin === frameCommittedOrigin`.
  2. Have `VmSession` mint a dedicated per-run browser egress token (recording its `tokenHash` in `EgressRegistry` alongside the shell token's hash, holding the raw token only in `VmSession` memory and passing it to the supervisor over the Unix socket per command, and clearing it on `releaseEgress`). Refuse VM browser start if outbound policy installation failed in either `PiRun.#routeVmEgress` (`pi-run.ts:1049-1071`) or `vm-core.applyEgress` (`vm-core.ts:525-535`).

### 3. `@cloudflare/playwright`'s `acquire` cannot pass Guardrails, and `connect` without `persistent: true` breaks Browser Run reconnects

* **Spec section:** "One service, one engine, four hosts" (Browser Run driver, lines 49-56), "Destination policy and data" (line 203).
* **Evidence:**
  * `apps/web/node_modules/@cloudflare/playwright/lib/index.js:116-126` and `apps/web/node_modules/@cloudflare/playwright/index.d.ts:102-131`: `@cloudflare/playwright` 1.3.5's `acquire(endpoint, options)` serializes only `keep_alive`, `recording`, and `lab` onto `/v1/acquire`. It ignores `guardrails`.
  * `apps/web/worker-configuration.d.ts:11966-11989, 12287-12306`: Guardrails (`guardrails: { allowedDomains, allowedDomainSets }`, with camelCase `keepAlive`) live on the native `BrowserRun` binding method `env.BROWSER.acquire(options)`. The binding also exposes `env.BROWSER.connectSession(sessionId)` (returning a raw CDP WebSocket `Fetcher`) and `env.BROWSER.closeSession(sessionId)`.
  * `apps/web/src/server/browser-run.ts:22-26, 108` and `apps/web/node_modules/@cloudflare/playwright/lib/index.js:32-33, 76-77`: Calling `@cloudflare/playwright`'s `connect(binding, { sessionId })` (Spec line 51) without `persistent: true` causes reconnected browsers to report zero contexts and makes existing tabs unreachable.
  * Cloudflare Browser Run Guardrails documentation: `allowedDomains` accepts at most 50 hostname patterns (no scheme, port, or path, and at most one `*` wildcard) and rejects invalid lists with HTTP 400.
* **Why it fails:** Implementing lines 51 and 203 as written fails to enforce Guardrails at all and breaks every Browser Run reconnect after release.
* **Concrete fix:** Call `env.BROWSER.acquire({ keepAlive, guardrails })` on the native binding (`worker-configuration.d.ts:12287`), then attach either via `@cloudflare/playwright`'s `connect(binding, { sessionId, persistent: true })` or directly over `env.BROWSER.connectSession(sessionId)` (since `packages/browser-engine` already speaks raw CDP). Close idle or revoked sessions via `env.BROWSER.closeSession(sessionId)`. Validate allowlists against the 50-domain Guardrails limit (failing closed if exceeded) and enforce scheme and port restrictions in `Fetch.requestPaused`.

### 4. The run-end cleanup hook subscribes only to `events.onAppend`, missing terminal run events from `runs.onEvent`

* **Spec section:** "One service, one engine, four hosts" (Run boundaries, line 46).
* **Evidence:**
  * Spec line 46 specifies subscribing the browser run-end hook only to `events.onAppend`, citing `takeover.onEvent` at `apps/web/src/server/compose.ts:1239`.
  * `apps/web/src/server/compose.ts:1238-1245`: `takeover.onEvent` only listens for `request.expired` and `request.cancelled` (`packages/services/src/takeover.ts:115-140`). Terminal run events (`run.completed`, `run.failed`, `run.cancelled`, `run.interrupted`) come through the runs service's own events instance, so `desktopRelease` (`compose.ts:1242-1244`), `a2aTasks` (`compose.ts:1251-1252`), and `onStreamEvent` (`compose.ts:1287-1288`) subscribe to both `runs.onEvent` and `events.onAppend`.
* **Why it fails:** Subscribing only to `events.onAppend` misses terminal run events written by `runs`, so Browser Run connections stay open without saving or releasing, in-flight machine commands are not cancelled, and shared-tab Chrome grants stay attached and active after the run ends.
* **Concrete fix:** Subscribe the browser service's run-end hook to both `runs.onEvent` and `events.onAppend` in `apps/web/src/server/compose.ts`, matching `desktopRelease` at lines 1242-1244.

### 5. Chromium ignores credentials in `--proxy-server`, and the VM's single Chromium process cannot enforce per-session allowlists through one shared proxy

* **Spec section:** "Private mode on a machine" (line 148), "VM execution and sleep" (line 181), "Destination policy and data" (lines 199, 202).
* **Evidence:**
  * Spec lines 148 and 202 bind a local forward proxy to loopback "with a per-launch credential" and launch Chromium with `--proxy-server` and `--proxy-bypass-list=<-loopback>` to enforce intersected "workspace, agent, owner and session allowlists" (line 199) on subresources and WebSockets.
  * Chromium drops embedded `username:password@` credentials from `--proxy-server` (and from `Target.createBrowserContext.proxyServer`) and instead triggers `407 Proxy Authentication Required`. Answering 407 through CDP `Fetch.enable({ handleAuthRequests: true })` + `Fetch.authRequired` is unspecified in the doc and has known failure modes on WebSocket `CONNECT` tunnels and pre-attach requests.
  * On the VM, one Chromium process hosts multiple conversation contexts (`Target.createBrowserContext`, line 181). A single process-wide `--proxy-server` cannot identify which conversation context initiated a `CONNECT` tunnel and therefore cannot enforce per-session allowlists.
  * Cloudflare Containers `interceptOutboundHttps` intercepts by SNI and supports non-public hostnames; if the container's DNS returns a synthetic private or CGNAT address for an intercepted host, the proxy's private-IP filter (line 202) blocks credentialed destinations.
* **Concrete fix:** On the VM, bind a dedicated loopback listener port per conversation context inside the supervisor and pass it to `Target.createBrowserContext({ proxyServer: "http://127.0.0.1:<port>", proxyBypassList: "<-loopback>" })` so the proxy maps each socket directly to that conversation's intersected allowlist. Do not rely on credentials embedded in `--proxy-server`: either bind an unauthenticated loopback proxy (the proxy only restricts egress to allowed public hostnames and grants no privilege) or explicitly specify `Fetch.authRequired`, and add both WebSocket proxy auth and `interceptOutboundHttps`-through-proxy checks to B1's VM probe.

---

## Important

### 6. Browser Run Live View revocation closes only one target instead of the session and defaults to `mode: "devtools"`

* **Spec section:** "Human handoff" (Browser Run, line 238), "Choices made in the revisions" (choice 11, line 345).
* **Evidence:** `apps/web/worker-configuration.d.ts:12008-12029, 12293, 12303` and `apps/web/node_modules/@cloudflare/playwright/cloudflare-cdp.d.ts:36, 175-210`. `getLiveView` defaults `mode` to `"devtools"`. Closing only the target while keeping the same Browser Run session leaves the browser context's cookies and other targets alive in that session, and "continuing in a fresh target restored from the save" is redundant inside an existing context that already shares state.
* **Concrete fix:** Pass `mode: "tab"` when minting Live View, and on hand back, cancel, or expiry, save state, close the entire Browser Run session with `env.BROWSER.closeSession(sessionId)`, and acquire a fresh session restored from the save on the next call.

### 7. `request_human_takeover` has no tool path for Claude Code machine runs and no target discriminator for agents with both desktop and browser

* **Spec section:** "Tool contract" (line 88), "Human handoff" (lines 229-235).
* **Evidence:** `packages/protocol/src/requests.ts:228-239`, `packages/mcp/src/server.test.ts:384`, `apps/web/src/server/pi-run-computer.ts:1-6`, `packages/services/src/managed/gateway.ts:368-393`. `request_human_takeover` is excluded from `/mcp`, is absent from Claude Code machine runs (Claude Code has no built-in takeover tool), is registered on Cloud and Managed runs only when `desktop` is true, and accepts only `{ reason }` with no `target` field when an agent has both a desktop computer and a takeover-capable browser.
* **Concrete fix:** Add an optional `target: "computer" | "browser"` field to `REQUEST_TAKEOVER_TOOL`. Register `request_human_takeover` on Cloud and Managed runs whenever the agent has either a desktop or a takeover-capable browser. On Claude Code machine runs, expose `request_human_takeover` through a local stdio MCP server hosted by `apps/agentum` that calls `POST /:runId/requests` (`kind: "takeover"`) and long-polls until completion.

### 8. Moving VM Chromium to `/opt/ms-playwright` breaks existing VM Playwright skills, and `libnss3-tools` plus late CA trust are missed

* **Spec section:** "VM execution and sleep" (lines 179, 185), "Settings and build pieces" (line 305).
* **Evidence:** `apps/web/container/Dockerfile:11-30` lacks `libnss3-tools` (which provides `certutil`) and notes at lines 23-26 that `vm-core.ts` commands do not inherit Dockerfile `ENV` lines. `apps/web/src/server/linux-vm/vm-core.ts:121-130, 634-639` passes `INSTALL_ENV` without `PLAYWRIGHT_BROWSERS_PATH`, so moving Chromium out of `/root/.cache/ms-playwright` breaks existing Playwright skills in the VM. In addition, `vm-core.ts:484-497` creates `CA_PATH` only on the first `interceptOutboundHttps` call (`trustCa`), so running `certutil` only at supervisor start misses a CA added later in the same VM lifetime.
* **Concrete fix:** Install `libnss3-tools` in `apps/web/container/Dockerfile`, add `PLAYWRIGHT_BROWSERS_PATH: "/opt/ms-playwright"` to `INSTALL_ENV` in `vm-core.ts` and the supervisor environment, and run `certutil` for `agentum-browser`'s NSS database inside `trustCa()` as well as on supervisor start when `CA_PATH` exists.

### 9. `Network.getAllCookies` is deprecated and unscoped on multi-context VM Chromium

* **Spec section:** "Saved browser state" (Export and restore, line 265), "Destination policy and data" (Downloads, line 206), "VM execution and sleep" (line 181).
* **Evidence:** CDP `Network.getAllCookies` is deprecated and accepts no `browserContextId`, whereas the VM runs multiple conversation contexts inside one Chromium process (`Target.createBrowserContext`). On a browser-level CDP session it reads only the default context; similarly `Browser.setDownloadBehavior` must target each `browserContextId` (or apply browser-wide).
* **Concrete fix:** Use `Storage.getCookies` and `Storage.setCookies` (passing `browserContextId` on VM contexts) instead of `Network.getAllCookies` and `Network.setCookies`, and pass `browserContextId` to `Browser.setDownloadBehavior` per VM context.

### 10. `agents.create` and `machines.assignComputer` (`computerMachineId`) bypass browser-settings and machine-change guards

* **Spec section:** "One service, one engine, four hosts" (line 44), "Saved browser state" (line 295), "Settings and build pieces" (line 301).
* **Evidence:** `packages/services/src/agents.ts:91-122, 146, 155, 1027-1075` (`assertRuntimeConfig` receives only the incoming config, not `current.runtimeConfig`, and `agents.create` also writes `runtimeConfig`) and `packages/services/src/machines.ts:1007-1055` (cloud and managed agents store their paired computer in `agents.computerMachineId`, updated by `machines.assignComputer`, not `agents.update`). Line 301 guards only `agents.update` and `machineId`.
* **Concrete fix:** Diff `browser*` keys against `current.runtimeConfig` in `agents.update`, reject non-default `browser*` keys in `agents.create` unless validated by the same owner and availability rules, and call `browser.end` inside `machines.assignComputer` (`packages/services/src/machines.ts:1041-1051`) as well as on `agents.update` (`machineId`) and `machines.revoke`.

---

## Minor

### 11. `crypto.ts` lacks key-ID or previous-key metadata for rotation re-wrap

* **Spec section:** "Saved browser state" (Versions, Rotation, lines 278, 289).
* **Evidence:** `packages/services/src/crypto.ts:125, 155-162, 185-221` imports non-extractable `CryptoKey`s with no key ID, and `decryptSecret` falls back silently to `previousKeys` without indicating which key succeeded. Line 278 also calls `browser_state_versions` rows immutable while line 289 re-wraps the current version's data key on `expires_at` extension.
* **Concrete fix:** Add a `decryptSecretWithMeta` helper (returning `{ plaintext, usedPrevious }`) or a deterministic key fingerprint helper in `packages/services/src/crypto.ts`, and state whether rotation updates `(wrapped_data_key, key_id)` in place on the current row or inserts a new version row referencing the same R2 object (keeping the orphan sweep safe).

### 12. B1 does not probe the compiled Bun sidecar adopting Chromium's `--remote-debugging-pipe` descriptors

* **Spec section:** "One service, one engine, four hosts" (line 40), "Delivery and acceptance" (B1, line 314).
* **Evidence:** Bun 1.3.11 (pinned in `apps/web/container/Dockerfile:8`) has known issues adopting raw inherited stdio/pipe file descriptors (`fd 3` / `fd 4`) with Node stream APIs, and B1 line 314 probes "pinned Chromium with pipe and sandbox" without testing the Rust-to-Bun-sidecar descriptor handoff.
* **Concrete fix:** Include the Rust to `bun build --compile` sidecar to Chromium fd 3/4 pipe handoff in B1's Machine probe; if Bun 1.3.11 fails on raw inherited pipes, have Rust bridge Chromium's fd 3/4 pipe to the sidecar over a private Unix socket or stdin/stdout.

---

VERDICT: NOT BUILDABLE: 1, 2, 3, 4, 5
