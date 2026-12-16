# Council review (round 3) of `docs/v4/browser-control.md`

Independent review of revision 4 at commit `30eb56bd` against the codebase, Cloudflare Browser Run, Durable Objects and Containers documentation, Chrome DevTools Protocol, and Chrome extension APIs. All five owner decisions remain fixed.

## Part 1: Round 2 finding status

### Blockers

1. **Input-dependent pre-call approvals and `browser_grant` on Managed, Cloud, and Machine gates: Partly resolved.**
   Revision 4 unifies every runtime behind one server-owned `needs-approval` gate that accepts full input up to 64 KiB, opens `approval`, `browser_grant`, or `takeover` requests with redacted summaries, mints single-use `browser_intents` consumed atomically at dispatch, bypasses the 30-second Cloud rule cache, fails closed for old clients, and puts Managed browser tools behind `permission_policy: always_ask` with immediate auto-confirm on `allow` (lines 121-133). Three wiring defects remain on the Managed and gate contract paths: line 127 routes Managed `takeover` through `gateway.confirmTool` instead of `gateway.sendCustomToolResult`, line 123 omits `toolUseId` from the gate input and `kind` from the wait response, and late-discovery requests opened inside `/mcp` lack detached-approval and rebind handling in `managed/service.ts`. A builder can settle all three inside B2 without changing the design (see Important 1).

2. **VM `Fetch.requestPaused` token leak to third-party origins and missing raw token in `VmSession`: Resolved.**
   Revision 4 adds `requireToken` to `VmOutboundProps` when `browserLocation` is `vm`, has `VmSession` mint a separate in-memory per-run browser token and register its hash in `EgressRegistry`, strips any page-supplied token in `Fetch.requestPaused`, requires HTTPS and a credentialed host plus either a one-use top-level navigation authorization with per-hop host verification or a non-document request whose own URL origin equals the frame's committed origin, refuses WebSockets and unpaused requests, and fails startup closed in `PiRun` and `vm-core.applyEgress` (lines 186-193). Two follow-up build details remain around DO eviction recovery and same-origin clicks on credentialed pages (see Important 5).

3. **`@cloudflare/playwright` Guardrails gap and reconnect without `persistent: true`: Resolved.**
   Revision 4 removes `@cloudflare/playwright` from every controlled browser, acquires Browser Run sessions via the native `env.BROWSER.acquire({ keepAlive: 20 minutes, guardrails, liveViewUrlExpiresInMs })` binding (`apps/web/worker-configuration.d.ts:11974-11994, 12287`), attaches raw CDP through `env.BROWSER.connectSession(sessionId)`, validates the 50-domain single-wildcard Guardrails limit in `agents.browserSettings`, checks scheme and port in `Fetch`, and closes via `env.BROWSER.closeSession(sessionId)` (lines 38-39, 51-58, 203). Holding the outbound WebSocket across long breaks introduces a new timing detail (see Important 2).

4. **Run-end cleanup hook subscribed only to `events.onAppend`: Resolved.**
   Revision 4 registers the browser run-end listener on both `runs.onEvent` and `events.onAppend` for the real terminal events (`run.finished`, `run.failed`, `run.cancelled`, `run.interrupted`, verified in `packages/services/src/runs.ts:708, 2442, 2558, 3130`), limits the synchronous listener to fencing and notifying the browser owner so exports run asynchronously, and reconciles missed ends in the tick job (line 48).

5. **Chromium proxy credentials and per-context VM allowlists: Resolved.**
   Revision 4 drops proxy credentials on the loopback forward proxy, gives each VM conversation context its own loopback listener port through `Target.createBrowserContext({ proxyServer, proxyBypassList: "<-loopback>" })` (matching Playwright's `crBrowser.js:75-79`), gives each machine browser its own port, resolves and filters private/loopback/link-local/metadata addresses before connecting, and probes intercepted VM hosts through the proxy in B1 with a fixed fallback (lines 113, 149, 202, 304).

### Important

6. **Browser Run Live View mode and session revocation: Resolved.**
   Revision 4 mints Live View with `mode: "tab"`, documents its bearer-credential scope during the claim, and saves then closes the entire Browser Run session via `env.BROWSER.closeSession(sessionId)` on hand-back, cancel, or expiry before restoring into a new session on the next call (lines 238, 304, 335).

7. **`request_human_takeover` for Claude Code machine runs and target discriminator: Resolved.**
   Revision 4 adds the optional `target: "computer" | "browser"` discriminator and `{ kind: "browser", conversationId, backend }` target payload, registers `request_human_takeover` on Cloud and Managed runs whenever the browser allows takeover even without a desktop, and exposes it in `/mcp` for machine runs while handling the wait in the Rust PreToolUse hook so `/mcp` never runs it (lines 229-235).

8. **VM `PLAYWRIGHT_BROWSERS_PATH`, `libnss3-tools`, and late CA trust: Resolved.**
   Revision 4 installs `libnss3-tools`, moves Chromium to `/opt/ms-playwright`, adds `PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright` to `INSTALL_ENV` in `vm-core.ts`, and runs `certutil` for `agentum-browser` both on supervisor start and inside `trustCa()` when the CA file first appears (lines 180, 184, 295).

9. **Deprecated unscoped `Network.getAllCookies` on multi-context VM Chromium: Resolved.**
   Revision 4 switches VM cookie export/restore to `Storage.getCookies` and `Storage.setCookies` scoped by `browserContextId`, and scopes `Browser.setDownloadBehavior` by `browserContextId` (line 182).

10. **`agents.create` and `machines.assignComputer` bypassing browser-settings and machine-change guards: Resolved.**
    Revision 4 diffs `browser*` keys against the current config on `agents.update`, rejects non-default `browser*` keys on `agents.create` and activation, records the owner opt-in with the approved machine ID, and ends machine browsers plus clears the opt-in on `agents.update`, `update_agent`, `machines.assignComputer`, and machine revocation (lines 145, 291). One remaining runtime-move path (`agents.changeRuntime`) still needs the same handling (see Important 4).

(Both Round 2 minors, `crypto.ts` key fingerprints and the B1 compiled-sidecar pipe-adoption probe with Unix-socket fallback, are also resolved on lines 41, 115, 271, and 304.)

---

## Part 2: New findings and remaining gaps in revision 4

### Blockers

None. Every issue below can be settled in the B2 to B5 task files without changing the architecture or leaving a security hole.

### Important

#### 1. Managed `takeover` uses `sendCustomToolResult`, the gate contract lacks `toolUseId` and `kind`, and Managed late-discovery rows need detached-approval handling

* **Section:** "Approvals and requests" (lines 123, 127, 130).
* **Evidence:**
  * `packages/services/src/managed/gateway.ts:390-393` and `packages/services/src/managed/service.ts:1405-1426, 1546-1560`: On Managed, `request_human_takeover` is a `custom` tool (`agent.custom_tool_use`), not an MCP tool. `deliverAnswers` sends `gateway.confirmTool` (`user.tool_confirmation`) only for `approval`, and sends `gateway.sendCustomToolResult` (`user.custom_tool_result`) for `question` and `takeover`. Line 127 states that Managed "confirms or denies through `gateway.confirmTool`, for `browser_grant` and `takeover` too", which contradicts line 233 and fails against Anthropic's Managed Agents API for custom tool uses.
  * `packages/services/src/requests.ts:698-700, 707-709, 725-727`, `packages/services/src/managed/service.ts:1550`, and `apps/agentum/src/approvals.rs:245, 263`: `run_requests` enforces uniqueness on `(run_id, tool_use_id)` for retry idempotency, and Managed uses `row.toolUseId` in `gateway.confirmTool`. In addition, `approvals.rs:263` calls `outcome_text(kind, &outcome)` to decide whether an answered request allows the tool (`approval`, `browser_grant`) or denies with an outcome message so `/mcp` never runs it (`takeover`). Line 123 defines `needs-approval` as `{ runId, toolKey, input }` returning `{ action: "wait", requestId }` without `toolUseId`, `toolName`, or `kind`.
  * `packages/services/src/mail/approval.ts:75` and `packages/services/src/managed/service.ts:1520-1521, 1586`: Late discovery (line 130) opens a pending request inside `/mcp`, which has no runtime `tool_use_id`. Unless late-discovery requests match `notDetachedApproval`, `deliverAnswers` tries to call `gateway.confirmTool` with a synthetic `toolUseId` and fails the Managed run. Conversely, when the agent retries with `browser_navigate` (which carries a real Anthropic `tool_use_id`) and the gate reuses that pending request, Managed stays stuck unless the gate attaches the retrying call's `toolUseId` to that request before waiting.
* **Concrete fix:**
  1. In `managed/service.ts:deliverAnswers`, route `approval` and `browser_grant` to `gateway.confirmTool`, and keep `takeover` and `question` on `gateway.sendCustomToolResult`. Split `toolsFor`'s `desktop` flag into `desktop` and `takeover` so Managed registers `request_human_takeover` without `desktop_screenshot` when a browser allows takeover on an agent with no desktop.
  2. Pass `toolUseId` and `toolName` in `needs-approval` and return `kind` (`"approval" | "browser_grant" | "takeover"`) alongside `requestId` in `{ action: "wait", requestId, kind }`.
  3. Give `/mcp`-opened late-discovery and old-client `approval_required` rows a detached `toolUseId` prefix excluded by `notDetachedApproval`, and when the Managed gate reuses a pending late-discovery request for a retrying `browser_navigate`, rebind its `toolUseId` to the retrying call's real `tool_use_id` (or deliver a confirmation as soon as that request resolves).

#### 2. Durable Object outbound WebSockets block eviction for 15 minutes from open, not 15 minutes of idle time

* **Section:** "One service, one engine, four hosts" (rule 3, line 44; Browser Run driver, lines 54-57), "Saved browser state" (line 269).
* **Evidence:** Cloudflare Durable Objects documentation states that an outbound WebSocket prevents eviction for at most 15 minutes from when the connection starts, after which normal 70 to 140 second inactivity eviction resumes. Line 54 assumes a 10-minute idle deadline sits safely below the 15-minute window, and line 57 extends pending takeovers or approvals up to 30 minutes. Any conversation active for more than 5 minutes before a break, or any takeover crossing minute 15 from session open, loses eviction protection and drops the engine's WebSocket mid-break or mid-takeover. In addition, a Durable Object has one `ctx.storage.setAlarm` slot, while line 269 requires 30-second dirty saves, 2-minute periodic saves, and the 10-minute idle close. Finally, rule 3 saves state after control lapses, which during an unexpected idle eviction could save cookies written by an unintercepted timer navigation when `browserNewDestinations` is on.
* **Concrete fix:** Multiplex the Browser Run Durable Object's single alarm so it ticks periodically (for example every 60 seconds while a live session is open) to drive the dirty and periodic saves, check the 10-minute idle deadline, and keep the object active across breaks and takeovers beyond the 15-minute WebSocket ceiling. If the object still evicts unexpectedly outside a human takeover and `browserNewDestinations` is on, close the uncontrolled session and restore from the last controlled checkpoint instead of saving uncontrolled post-eviction state.

#### 3. `SECRETS_KEY` rotation rewraps version data keys but leaves `origins_enc` on the previous key

* **Section:** "Browser Run driver" (line 55), "Saved browser state" (Visited origins, line 260; Rotation, line 279; Machine, private mode, line 283).
* **Evidence:** Line 260 stores visited origins in `browser_states.origins_enc` encrypted directly with `encryptSecret` (using `SECRETS_KEY`), and line 55 stores encrypted visited origins in Browser Run Durable Object `ctx.storage`. Line 279 rewraps only `browser_state_versions` data keys when a call extends `expires_at`, then states that `SECRETS_KEY_PREVIOUS` can be retired 24 hours after a rotation. Active conversations that keep extending `expires_at` without visiting a new origin, and every active Machine private-mode conversation (which has no `browser_state_versions` rows at all per line 283), still hold `origins_enc` encrypted under `SECRETS_KEY_PREVIOUS` and fail decryption with `CryptoError` once the previous key is removed.
* **Concrete fix:** On every `expires_at` extension, decrypt `browser_states.origins_enc` (and the Browser Run DO's cached origins) with the key-metadata helper (`usedPrevious`) and re-encrypt under the current `SECRETS_KEY` whenever the previous key was used. Add a rotation unit test covering both a long-lived conversation with no new origins and a machine private-mode row.

#### 4. `agents.changeRuntime` moves machines and runtimes without clearing machine browser opt-in or ending browsers

* **Section:** "Private mode on a machine" (line 145), "Settings and build pieces" (line 291).
* **Evidence:** `packages/services/src/agents.ts:1145-1188, 1269-1340`: `changeRuntime` can reassign a machine agent to a different `machineId`, move a `cloud` VM agent to `managed` or `machine` (dropping `cloudEnvironment` while leaving `browserLocation: "vm"` in `runtimeConfig`), or move a `cloud`/`managed` agent to `machine` (clearing `computerMachineId: null` at line 1317). Moreover, `validatedMove` calls `validateRuntime` (`agents.ts:1167`), which invokes `assertRuntimeConfig`; rejecting non-default `browser*` keys unconditionally inside `assertRuntimeConfig` would block `changeRuntime` on agents that already have valid browser settings.
* **Concrete fix:** Update `agents.changeRuntime` to end the agent's conversation browsers (emitting tombstones if leaving a machine), clear the machine browser opt-in whenever `machineId` or `computerMachineId` changes, and reset `browserLocation` and `browserMode` to defaults when the target runtime can no longer support them. Keep the create/activate non-default `browser*` rejection scoped to creation and activation rather than `validatedMove`.

#### 5. VM browser token recovery after `VmSession` eviction and same-origin link/form navigations on credentialed sites

* **Section:** "VM execution and sleep" (Credentials from the browser, lines 189-190).
* **Evidence:**
  * `apps/web/src/server/linux-vm/vm-session.ts:123-133` and `apps/web/src/server/linux-vm/vm-core.ts:989-1000`: `VmSession` is designed to survive Durable Object eviction and redeploy while the container keeps running. Line 189 stores the raw browser egress token only in `VmSession` memory. After a mid-run eviction, `VmSession` has no raw token to pass to the supervisor, breaking credentialed browser calls for the rest of that run unless it re-mints one.
  * Line 190 restricts token injection on document navigations to Case 1 ("a top-level navigation the agent asked for in this run, carrying a one-use navigation authorization, with each redirect hop's host checked against the approved one"). On a credentialed multi-page web app, clicking a same-origin link (`browser_click`), pressing Enter to submit a form (`browser_press`), or navigating via `browser_history` triggers a top-level document navigation. If only `browser_navigate` mints that one-use authorization, every link click and form submission on a credentialed VM site fails with 403.
* **Concrete fix:** Have `VmSession` re-mint a browser token for a live run when its in-memory map misses after a DO restart, update that run's browser token hash in `EgressRegistry`, and call `applyEgress` before forwarding the command. In the engine, allow `browser_click`, `browser_press`, and `browser_history` on a credentialed page to issue a one-use top-level navigation authorization scoped strictly to the clicked/current document's committed origin (so same-origin links and form submits succeed, while cross-origin links and external forms targeting named frames still receive no token).

### Minor

#### 6. Managed `always_ask` tool list omits `browser_new_tab` and `shared_tab` coverage

* **Section:** "Tool contract" (line 68), "Approvals and requests" (lines 127-128).
* **Evidence:** `browser_new_tab` takes an optional `url` (a top-level navigation subject to `browserNewDestinations`), and in `shared_tab` mode any `browser_*` call without a grant must open `browser_grant` at the gate. Because `managed/gateway.ts:249-260` applies a static per-tool `permission_policy` synced at agent setup/update, omitting `browser_new_tab` when `browserNewDestinations` is on or omitting read/click tools when `browserMode` is `shared_tab` skips `managed/service.ts:openRequest`.
* **Concrete fix:** Include `browser_new_tab` in the Managed `always_ask` set whenever `browserNewDestinations` is on, include every `browser_*` tool whenever `browserMode` is `shared_tab`, and trigger Managed agent sync when `agents.browserSettings` changes either setting.

#### 7. VM Chromium launch should match Machine private mode's WebRTC and default-context proxy flags

* **Section:** "Private mode on a machine" (line 149), "VM execution and sleep" (line 182), "Destination policy and data" (line 202).
* **Evidence:** Line 149 passes `--force-webrtc-ip-handling-policy=disable_non_proxied_udp` when launching Chromium in Machine private mode, while lines 180-182 and 202 specify only per-context `Target.createBrowserContext({ proxyServer, proxyBypassList: "<-loopback>" })` on the VM. Without the WebRTC flag (and a deny-all default `--proxy-server` on the process for the unused default context), WebRTC UDP or any accidental default-context request bypasses the per-context proxy.
* **Concrete fix:** Launch VM Chromium with `--force-webrtc-ip-handling-policy=disable_non_proxied_udp` and a loopback deny-all `--proxy-server` for the default context, while each conversation context overrides `proxyServer` via `Target.createBrowserContext`.

#### 8. `Target.setAutoAttach` is non-recursive across nested targets

* **Section:** "One service, one engine, four hosts" (rule 3, line 44).
* **Evidence:** Both Playwright (`apps/web/node_modules/@cloudflare/playwright/lib/playwright-core/src/server/chromium/crBrowser.js:53`, `crPage.js:374, 573`) and the Chrome `chrome.debugger` documentation note that `Target.setAutoAttach` attaches only immediate children; nested OOPIFs and dedicated workers spawned by a page require calling `Target.setAutoAttach` on each newly attached page/frame session as well.
* **Concrete fix:** Call `Target.setAutoAttach({ autoAttach: true, waitForDebuggerOnStart: true, flatten: true })` on every attached page and frame session before sending `Runtime.runIfWaitingForDebugger`.

#### 9. Clear the `browserProfile` Xvfb clipboard after Machine private-mode takeover

* **Section:** "Human handoff" (Machine private mode, line 239).
* **Evidence:** `apps/agentum/src/computer.rs:342-355` clears the clipboard on run displays after a human desktop takeover (`all_displays: true`), preventing pasted passwords from lingering in the X11 clipboard. `browserProfile` displays are separate from `RunDesktop`.
* **Concrete fix:** Include the target `browserProfile` Xvfb display in the post-takeover clipboard clear on hand-back, cancel, or expiry.

---

VERDICT: BUILDABLE
