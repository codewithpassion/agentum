# Browser control council review, round 2

I reviewed revision 3 at `5473b116`. Line numbers refer to that checkout and its installed Cloudflare Playwright package. I kept all five owner decisions fixed. I checked source and upstream contracts. I did not run the proposed B1 probes.

## Round 1 disposition

| Finding | Status | Reason |
| --- | --- | --- |
| A1 VM attribution | Partly resolves | Requiring a token even for one run fixes attribution. The receiving frame still does not identify who initiated a navigation (4). |
| A2 Navigation coverage | Partly resolves | Per-hop Fetch covers redirects and the proxy pins the checked address. Browser Run loses policy on acquisition and disconnect, and shared popups lack a grant (1, 3). |
| A3 Secret filling | Partly resolves | Run scope, env-only grants and explicit HTTPS hosts cover eligibility. Focus changes and later reflected pixels still defeat the output guarantee (5). |
| A4 Browser takeover | Resolves | The discriminated target, atomic claim, lease holder check and profile routing remove the machine requirement and distinguish displays. |
| A5 Live View | Partly resolves | Target closure addresses a single attached page. The design still exposes a transferable credential and leaves the rest of the session running (6). |
| A6 Checkpoint writer | Partly resolves | Per-version keys, IV prefix, conditional promotion and rewrapping solve the original overwrite problem. Cleanup deletes the promised fallback (9). |
| A7 IndexedDB | Partly resolves | Awaited inert pages before real navigation fix the startup race. The cap still comes too late for large origins (10). |
| A8 Dialog blocking | Resolves | The race, bypass, outcome read and explicit reconnect fallback break the deadlock. Install the Playwright listener before any action as well as subscribing to CDP (3). |
| A9 Checkpoint boundary | Partly resolves | Explicit idle close and degraded status help. The terminal hook misses normal finishes, reconnect loses the persistent context and dirty detection misses IndexedDB (1, 2, 10). |
| A10 Private profile | Partly resolves | Instance paths, replacement IDs, tombstones and the independent sweep fix reuse. Disk encryption remains an assumption (12). |
| A11 VM installation | Partly resolves | Shared installation, dependencies and exact binary probes fix the path issue. The VM fallback deliberately drops the sandbox (11). |
| A12 Shared commands | Partly resolves | Tab creation and closure now fail explicitly and upload uses a staged file. Download cleanup can delete an unrelated file (7). |
| A13 Approval writers | Partly resolves | Labels and persistent writer restrictions are clear. The runtime still lacks a way to correlate a pre-call decision with the eventual authorized effect (8). |
| A14 Capture history | Resolves | Separate expiring objects and authorization on read close the version-history path. Keep deliberately creates a normal library file. |
| A15 Peer reuse | Resolves | The ancestry check covers warm attachment, listing and saving, and peers receive disposable contexts. |

## Blockers

### 1. The specified Browser Run calls drop policy and lose the live context

**Browser Run driver and Destination policy, lines 49-56, 203.** In `apps/web/node_modules/@cloudflare/playwright/index.d.ts:102-114` the launch type lacks guardrails. Its `lib/index.js:116-126` serializes only keep_alive, recording and lab. A cast silently loses the allowlist. The proposed connect also omits the persistent flag that `apps/web/src/server/browser-run.ts:22-37,106-110` requires to see existing pages. An idle export could overwrite a good login with a blank context. [Guardrails](https://developers.cloudflare.com/browser-run/features/guardrails/) covers HTTP and HTTPS hostnames, accepts up to 50 direct patterns and cannot encode scheme or port.

**Fix.** Use the native binding's `acquire({keepAlive, guardrails})` and connect through the existing persistent adapter (`apps/web/worker-configuration.d.ts:11974-11994,12286-12303`). Reject an empty policy intersection and unsupported policies before acquisition. Check origin constraints separately. Verify two tabs and a cookie after disconnect, and zero traffic to a denied host before and after reconnect. Refuse to checkpoint an unexpectedly empty context.

### 2. The run-end hook misses successful runs and listens on the wrong service

**Run boundaries, lines 45-47, 53, 167.** Success emits `run.finished`, not `run.completed` (`packages/services/src/runs.ts:2442,2558`). Runs create their own events service and expose its listener through `runs.onEvent` (lines 601, 692-708, 4395). The outer events instance is separate. Desktop release subscribes to both (`apps/web/src/server/compose.ts:777,1134,1239-1244`). Listeners catch failures without retry (`packages/services/src/events.ts:245-265`). A successful run could leave a shared debugger attached and skip the final save.

**Fix.** Subscribe to both sources with the real terminal types. Fence and revoke by run and generation before slow export, make cleanup idempotent, and reconcile missed notifications against durable run status. Renew shared heartbeats only for a live grant and run. Test completion, cancellation, duplicate delivery and a failed save just before another run starts.

### 3. No controller owns every first request for the promised lifetime

**Engine, Browser Run driver, Shared tab and Destination policy, lines 37-42, 53-55, 165-169, 201-204.** A disconnected Browser Run has no Fetch listener for timer navigations during the ten-minute gap. Guardrails cannot enforce a conversation's new-origin approvals. On attachment the pinned fork already auto-attaches and resumes targets (`lib/playwright-core/src/server/chromium/crBrowser.js:53-58`, `crPage.js:413` under the package in finding 1). A page [CDPSession](https://playwright.dev/docs/api/class-cdpsession) alone does not establish browser-wide first-request ordering. [CDP Target](https://raw.githubusercontent.com/ChromeDevTools/devtools-protocol/master/pdl/domains/Target.pdl) routes flat child sessions by session ID. [Chrome debugger](https://developer.chrome.com/docs/extensions/reference/api/debugger) attaches to a particular debuggee. A new popup tab has no local grant. The spec simultaneously requires intercepting it and forbids attaching to it.

**Fix.** Give one browser-level controller authority over target creation, child-session routing, Fetch installation and resume. Use raw browser CDP where the adapter cannot provide that ordering. Keep control until shutdown or checkpoint and close on release when enforcement needs a listener. Block service-worker bypass for controlled contexts and test history restores without a network request. In shared mode explicitly bound enforcement to the granted tab and report popup limits, or refuse unsupported operations. Test a timer after release and a popup's first request against a counting fixture. Install an actual [Playwright dialog listener](https://playwright.dev/docs/dialogs) wherever Playwright also owns the page or it can decide the dialog first.

### 4. A credentialed target frame can receive a navigation from outside

**VM credentials, lines 187-193.** A page can target a named frame or window already at a credentialed origin. Its committed origin describes the destination browsing context. It does not prove that document initiated the new request. Rule two can therefore authorize a navigation that fails rule one. [Fetch.requestPaused](https://raw.githubusercontent.com/ChromeDevTools/devtools-protocol/master/pdl/domains/Fetch.pdl) supplies a frame ID and optional network ID. Neither establishes the calling document. The outbound service trusts a valid token (`apps/web/src/server/secrets-outbound-run.ts:120-149`).

**Fix.** Exclude all document navigations from rule two, including subframes. Require a one-use navigation authorization and verify each hop. For other requests require positive initiator evidence bound to this context and active run, and deny ambiguous cases. Test an external form targeting an existing credentialed frame and verify no credential arrives.

### 5. Secret dispatch and reflected output lack a safe boundary

**Tool contract and fill_secret, lines 77, 94-96, 210-217, 321.** [CDP Input.insertText](https://raw.githubusercontent.com/ChromeDevTools/devtools-protocol/master/pdl/domains/Input.pdl) takes text without a node or document target. A separate focus check cannot bind the next command to that input. Pausing captures only during entry still lets the next screenshot or GIF show a reflected value. Scrubbing strings cannot remove pixels. The claim that the model never sees the value also conflicts with unrestricted page transformations and evaluation.

**Fix.** Recheck grant revision and scope after approval. Use a trusted isolated world and a document-bound object handle to validate and set the exact input synchronously, failing on replacement. Define the guarantee for direct Agentum disclosures. Suppress subsequent visual outputs for sensitive sessions until a defined safe reset or explicit disclosure approval. Document what the receiving site can reveal. Test focus changes, delayed reflection and revoked grants.

## Important

### 6. Target closure lacks a session revocation guarantee

**Human handoff, lines 236-243, 345.** [Live View](https://developers.cloudflare.com/browser-run/features/live-view/) documents page targets, a full mode with multiple tabs and established connections lasting for the browser session. It does not promise that closing one page revokes every viewer capability. A second person can also use a copied bearer link during the claim. B1 tests target close alone.

**Fix.** Pin the target and mode, document bearer sharing during the claim, then save and confirm `closeSession(sessionId)` before restoring into a new session. If only the claimant may connect, mediate access server-side. Test an already connected viewer, another tab and reconnect with the old link after cancellation.

### 7. Download cleanup has no reliable tab identity

**Shared tab and fallback table, lines 118, 169.** [Chrome DownloadItem](https://developer.chrome.com/docs/extensions/reference/api/downloads#type-DownloadItem) has a download ID, URL and referrer but no source tab ID. Concurrent identical downloads cannot safely be distinguished. Cancellation and deletion by URL or timing can affect the person's unrelated tab. Response interception also misses locally generated blob downloads.

**Fix.** Never delete or cancel by heuristic. Require a proven mapping to the granted target or leave ambiguous files alone and disclose the limitation. Test identical simultaneous downloads in two tabs, plus a script-generated blob.

### 8. Approval identity changes between gate and execution

**Approvals, lines 45, 123-131, 163-166, 219.** The port mints an operation ID after the runtime gate. The Claude hook currently posts a tool-use ID and possibly truncated input (`apps/agentum/src/approvals.rs:229-246`). A late click approval cannot match a new navigate operation and digest. An omitted tab can resolve differently while waiting. The grant handshake also returns an epoch without authenticating the member required for later answers. A local uid alone does not identify a workspace member.

**Fix.** Mint a server-side intent before waiting, bind the resolved tab, document, effect, grant and full digest, and carry its ID through dispatch with atomic consumption. Invalidate target-dependent approvals on loss. Make late approval authorize only a specified new navigation, or request approval on that next call. Bind the local grant to an authenticated member claim. Test direct MCP dispatch without a gate, changed current tab and two identical simultaneous calls.

### 9. Cleanup destroys the fallback and metadata escapes encryption

**Browser Run driver and Saved browser state, lines 52, 258, 278-289.** Step four deletes older versions. The subsequent read requires a previous version. A crash after promotion leaves the new pointer current. The object also persists visited origins separately and D1 stores trimmed origins despite the encrypted-blob-only rule.

**Fix.** Keep exactly current and previous committed versions for the live state, rewrap both on extension and exclude pending or revoked rows from recovery. Test both sides of promotion. Encrypt origin metadata or keep only opaque identifiers outside the blob.

### 10. IndexedDB changes and oversized records escape checkpoint controls

**Export and restore and When it saves, lines 260-270.** A cookie and localStorage hash misses IndexedDB-only token rotations. The installed fork's `lib/playwright-core/src/generated/storageScriptSource.js:1` uses `getAllKeys()` and parallel reads. Counting bytes after returning an origin cannot bound that work. The spec gives no outcome when cookies alone exceed the cap.

**Fix.** Include IndexedDB in periodic saves even without a hash change. Use bounded cursor reads, count encoded bytes before transfer, cap metadata too and define cookie overflow as a failed save that preserves the last good checkpoint. Test a large single record and an IndexedDB-only write followed by a crash.

### 11. The VM fallback removes Chromium's renderer sandbox

**Fallback table and Image, lines 114, 179-185.** The shared VM decision covers root access. It does not make web content a trusted VM process. With the sandbox off, a compromised renderer runs as the supervisor's user across conversations. The B1 failure path also conflicts with the required sandbox self-test.

**Fix.** Fail VM browser startup with an explicit capability fault if sandbox verification fails. Exercise the real launch path in the deployed container and keep the existing shared-VM model.

### 12. Machine selection and enforcement need a durable authorization binding

**Private mode and Settings, lines 151, 293, 301.** Generic updates can change machine ID (`packages/mcp/src/tools/admin.ts:207-228`, `packages/services/src/agents.ts:202-213,957-970`). Ending old sessions alone lets the next conversation inherit local access on a different machine. Creation and activation also accept runtime config (lines 239-260, 611, 818-830). A named user can own both service and run under sudo (`apps/agentum/src/service.rs:186-198,210-215`). Neither a mode name nor 0700 establishes disk encryption.

**Fix.** Bind local opt-in to the approved machine identity and clear it on reassignment. Reject local settings on every generic creation and activation path. Classify by actual uid separation, default unknown cases to advisory, and report encryption as unverified unless the host verifies it.

## Minor

### 13. Two implementation references need correction

**Private mode and Uploads, lines 146, 206, 219.** `apps/agentum/src/instance.rs:251,290-298` exposes a `state_root` field. The proposed method does not exist. Browser Run has no staging path in the design. The pinned fork distinguishes a browser-local path from an in-memory payload (`lib/playwright-core/src/server/dom.js:550-560`).

**Fix.** Use `paths.state_root.join(...)`. Specify in-memory payloads for Browser Run and test a real multipart submission with the approved digest.

VERDICT: NOT BUILDABLE 1, 2, 3, 4, 5
