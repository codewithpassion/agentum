# Browser control council review, round 3

I reviewed revision 4 at `30eb56bd` on main. Line numbers refer to that checkout. I held Dom's five decisions fixed. I checked the source and platform contracts. I did not run the B1 probes.

## Round 2 disposition

| Finding | Status | Reason |
| --- | --- | --- |
| A2-1 Browser Run acquisition and reconnect | Resolves | Lines 51-58 use native Guardrails and reconnect to the browser itself. The adapter can enumerate existing targets without creating a Playwright context. The binding exposes both operations in `apps/web/worker-configuration.d.ts:11966-12006,12287-12294`. |
| A2-2 Run termination | Resolves | Line 48 matches both subscriptions in `apps/web/src/server/compose.ts:1239-1244` and the success event in `packages/services/src/runs.ts:2442,2558`. It fences before export and reconciles missed ends. |
| A2-3 First requests | Partly resolves | Lines 38-44 remove competing controllers and line 170 bounds the extension to one tab. Child attachment, control loss and navigations without a request still need explicit handling (1, 2). |
| A2-4 VM request attribution | Partly resolves | Line 190 excludes every document from the subresource rule, closing the named-frame case. It still needs a positive match to an active sending document and an intercepted endpoint (3). |
| A2-5 Secret dispatch and output | Partly resolves | Lines 212-216 bind the write to an isolated object and explain what the site can disclose. They leave a running recording and an uncertain write outcome unspecified (4). |
| A2-6 Live View revocation | Resolves | Line 238 pins the tab, discloses bearer access and closes the whole session. [Live View](https://developers.cloudflare.com/browser-run/features/live-view/) ties established connections to session lifetime. B1 tests viewer termination. |
| A2-7 Shared downloads | Resolves | Line 170 leaves ambiguous downloads alone and discloses the limit. No cleanup guesses which tab owns a file. |
| A2-8 Approval identity | Partly resolves | Lines 123-130 and 164-168 add full input, atomic consumption, tab pinning and member authentication. They leave old grants and simultaneous identical calls ambiguous (5). |
| A2-9 Checkpoint fallback and metadata | Partly resolves | Lines 260 and 277 retain two committed versions and encrypt origins. Rotation misses the separate origins field (7). |
| A2-10 IndexedDB | Resolves | Lines 267-269 require cursor reads, pre-transfer limits, cookie overflow failure and unconditional two-minute saves. The VM alarm must honor that deadline even when the dirty flag stays clear. |
| A2-11 Sandbox | Resolves | Lines 111 and 180 require verification and disable the VM browser on failure. |
| A2-12 Machine authorization | Partly resolves | Lines 145, 152 and 291 cover reassignment, actual uids, unknown encryption and generic writes. The existing update path can still restore stale settings under concurrency (8). |

## Blockers

None. The remaining gaps have concrete fixes within B1 through B8. The build should include the checks below before it advertises enforcement.

## Important

### 1. Apply control recursively and check document changes without network traffic

**Controller, Shared tab and Destination policy, lines 44, 168-170, 201-204, 304.** [CDP Target](https://raw.githubusercontent.com/ChromeDevTools/devtools-protocol/master/pdl/domains/Target.pdl) and [Chrome debugger](https://developer.chrome.com/docs/extensions/reference/api/debugger) describe nonrecursive auto-attachment. A browser-level call alone cannot establish coverage for nested targets. A worker also lacks a page to initialize. [Page](https://raw.githubusercontent.com/ChromeDevTools/devtools-protocol/master/pdl/domains/Page.pdl) distinguishes back-forward cache restores. A granted tab can return to a document from before the grant without a new Fetch pause.

**Fix.** In B2 install child attachment before resuming each applicable session. Initialize domains by target type and explicitly bypass service workers for controlled page loads where needed via [Network.setBypassServiceWorker](https://raw.githubusercontent.com/ChromeDevTools/devtools-protocol/master/pdl/domains/Network.pdl). Check history destinations before agent dispatch and invalidate grants, refs and buffered results on disallowed commits including cache restores. Test nested cross-origin frames, a worker and Back to a pre-grant document. If the popup probe fails, block uncontrolled popup creation or refuse that capability.

### 2. A pending wait can outlive both control and the session

**Browser Run driver and Human handoff, lines 44, 54-57, 108, 238-243.** A 30-minute wait exceeds both the [15-minute outbound socket eviction protection](https://developers.cloudflare.com/durable-objects/best-practices/websockets/) and the [20-minute inactivity limit](https://developers.cloudflare.com/browser-run/limits/). Moving the alarm alone sends no CDP command. Pausing all listeners also stops Fetch decisions during login. Saving after control loss can promote changes the engine never authorized. [Guardrails](https://developers.cloudflare.com/browser-run/features/guardrails/) enforce HTTP and HTTPS hostnames only.

**Fix.** In B3 keep policy listeners active and pause agent-visible feeds. Schedule an earlier alarm for a bounded CDP health check during waits. Persist the absolute deadline. On a control gap close the old session without promoting its contents, invalidate dependent intents and recover the last trusted checkpoint. Confirm closure even if hand-back export fails. Test a quiet 25-minute wait, an object restart and an export exception during hand back.

### 3. Bind the browser token to the actual HTTPS intercept

**VM credentials and Destination policy, lines 188-193, 199-202.** The rule checks a credentialed hostname. `apps/web/src/server/linux-vm/vm-session.ts:96-107` registers HTTPS intercepts by host. [Cloudflare Containers](https://developers.cloudflare.com/containers/configuration/outbound-traffic/) documents HTTPS interception on 443 and direct traffic on other ports with Internet access enabled. A host match alone does not prove the stripping handler will receive the header. That handler accepts the token by hash and live run in `apps/web/src/server/secrets-outbound-run.ts:100-149`. [Fetch.requestPaused](https://raw.githubusercontent.com/ChromeDevTools/devtools-protocol/master/pdl/domains/Fetch.pdl) gives a frame ID and optional network ID, without a document generation.

**Fix.** In B4 restrict token insertion to confirmed intercepted HTTPS endpoints on effective port 443. Require a current context, run, frame and document match. Withhold the token for ambiguous worker or stale frame events. Bind one-use navigation permission to the initiating tab and request chain. Test a second HTTPS port on the same fixture host and a frame replacement during a pause. Verify no raw token reaches either fixture.

### 4. Mark sensitive output before sending the value

**Events and media and fill_secret, lines 100, 214-215, 311.** A GIF can already be recording when the fill begins. A timeout after the synchronous write can also leave the engine without a success receipt. Refusing future capture calls alone misses both cases.

**Fix.** In B8 mark the document sensitive before dispatch, stop and discard active frames and reject late capture completions. Keep the mark on unknown outcomes and across same-document navigation. Test a recording in progress and a dropped reply after the write.

### 5. Bind approvals to a grant and define how multiple waits compose

**Approvals and Shared tab, lines 123-133, 164-170, 212, 219.** A first upload can require both a tab grant and file approval. The gate cannot pin a shared document before the person chooses it. Stop and regrant can leave the same tab and document alive. A run, tool and input digest can then match an old intent, or two approvals made on different current tabs. The late origin permission also allows a background tab to consume the next navigation. The service currently deduplicates by run and tool-use ID in `packages/services/src/requests.ts:699-726,762`.

**Fix.** In B2 finish the grant, resolve the target, then rerun outstanding rules before releasing the call. Create the immutable intent before the action approval wait. Include generation, grant epoch, target, effect and applicable secret or file version. Revoke on detach or replacement. Serialize indistinguishable calls or reject ambiguous matches. Bind late approval to an explicit retry on the original target. Test a first-call upload, regrant of the same tab and simultaneous equal inputs on different tabs.

### 6. Managed takeover still needs a custom tool result

**Approvals and Human handoff, lines 127, 231-234.** Line 127 sends takeover answers to `confirmTool`. The gateway registers `request_human_takeover` as a custom tool in `packages/services/src/managed/gateway.ts:366-394`. The service handles its custom event separately and returns text through `sendCustomToolResult` in `packages/services/src/managed/service.ts:1405-1427,1547-1560`. Confirming a permission cannot deliver that result.

**Fix.** In B2 persist the originating event type and tool-use ID. Confirm MCP permission requests, including those waiting for a tab grant. Return custom takeover outcomes through the custom result path. Test completion and cancellation for a managed browser without a desktop.

### 7. Rotate and bound the encrypted origin list

**Saved browser state, lines 260, 277-283.** Rotation rewraps version keys only. A private machine has no version key and may keep extending its state without visiting a new origin. Once the previous key retires, `origins_enc` can become unreadable. `packages/services/src/crypto.ts:155-221` tries the previous key without rewriting ciphertext. The list also has no bound despite [D1's 2,000,000-byte row limit](https://developers.cloudflare.com/d1/platform/limits/).

**Fix.** In B3 re-encrypt the origin field on extension under the current key with a conditional write. Cap encoded metadata and treat omitted destinations as unvisited for approval. Test a machine profile with no origin changes across rotation and retirement, plus overflow.

### 8. Prevent an unrelated agent update from restoring revoked settings

**Private mode and Settings, lines 145, 291.** `packages/services/src/agents.ts:1056-1076` writes both machine ID and runtime config from a previously read record even for a name edit. Only the patch option supplies an expected config to the conditional update at lines 915-926. Comparing browser keys at validation time cannot prevent an older edit from writing back an opt-in after revocation.

**Fix.** In B2 update only supplied columns and compare the expected assignment and settings revision on writes touching either. Fence existing sessions in the same durable change. Race a rename and a full config edit against revocation and reassignment. Check that neither restores local access.

## Minor

### 9. Spell out the native WebSocket upgrade

**Engine and Browser Run driver, lines 38-39, 53.** `apps/web/worker-configuration.d.ts:11995-12006` types the connection's `webSocket` as a Fetcher. The engine cannot send CDP frames on that object directly.

**Fix.** In B1 perform the WebSocket upgrade through the returned Fetcher, accept the response socket and verify browser-level target enumeration before handing the transport to the engine.

VERDICT: BUILDABLE
