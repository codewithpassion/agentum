# Browser control build review

I checked the repository references in `docs/v4/browser-control.md` at `963e045e`, including the shortened paths relative to their modules. Line numbers below refer to that checkout. I treated all five owner decisions as fixed. This is a source and API review. I did not run the proposed B1 experiments.

## Blocker

### 1. The VM cannot distinguish browser traffic as specified

**VM execution and sleep, lines 127-135.** [Cloudflare outbound interception](https://developers.cloudflare.com/containers/configuration/outbound-traffic/) selects rules by container and destination. The VM registers one handler per host with the same VM identity for every process (`apps/web/src/server/linux-vm/vm-session.ts:97-105`, `vm-core.ts:470-493`). A Unix account gives that handler no new signal. For a tokenless request the code still assigns the sole live run at `apps/web/src/server/secrets-outbound-run.ts:150-159`. Also, a paused request's frame can already belong to the destination after a navigation. A frame ID alone cannot establish the initiator or user intent.

**Fix.** Require a valid run token for every credential injection in a browser-enabled VM, including the one-run case. Update the shell contract accordingly or route the browser through a mandatory separately authenticated proxy. Bind top-level permission to one navigation and its approved destination, recompute it per hop, and deny injection on unknown initiators or between runs. Test a background tab while a different conversation owns the only live run, including a change in grants while Chromium stays open.

### 2. The proposed navigation checks miss actual requests

**Destination policy and Ask before, lines 144-154.** [Playwright page.route](https://playwright.dev/docs/api/class-page#page-route) only calls the handler for the first URL in a redirect chain, misses a popup's first request and cannot see requests handled by service workers. The installed Cloudflare fork also continues redirected requests internally (`@cloudflare/playwright/lib/playwright-core/src/server/chromium/crNetworkManager.js:282-294`). A check after navigation comes too late. The new-destination rule also omits explicit `new_tab(url)`, history, keyboard submission and script-driven destinations. The private drivers promise connection-time IP checks without naming a component that controls Chromium's actual connections.

**Fix.** Gate top-level requests before transmission across all initiating tools. Probe per-hop CDP interception with new targets paused before their first request, block service workers where required, and define how to suspend or abort for approval without repeating the original action. For VM and private Chromium require a connection-enforcing proxy or equivalent that validates the address it actually connects to and prevents direct fallback. Test a redirect, popup and DNS change against denied fixture destinations. Verify the destination received zero requests.

### 3. A workspace secret name does not establish permission to fill it

**Tool contract and Data access, lines 60 and 149.** The secret service distinguishes proxy-only credentials from granted environment secrets, filters by run scope and carries per-secret host rules (`packages/services/src/secrets.ts:789-831,847-862`). The spec checks browser access and asks for approval but never requires these secret checks. A one-time approval cannot establish that the agent owns the grant. A page that receives the value can also render it in text or pixels. The absolute no-echo guarantee conflicts with snapshot, recording and evaluation.

**Fix.** Resolve only an eligible run-scoped grant on the server. Require explicit HTTPS host permission for the actual target frame, reject empty host lists and proxy secrets, and recheck the grant revision, document and field at dispatch. Define the guarantee for Agentum-controlled outputs, scrub known values and suspend captures around sensitive entry. Treat the receiving site as a recipient of the secret. Test revoked grants, a changed frame and a fixture that reflects the input. Record the approving member separately from any claim about which site account signed in.

### 4. Existing takeover requests cannot represent Browser Run

**Human handoff, lines 159-166.** `packages/protocol/src/requests.ts:66-74` requires a machine ID. `packages/services/src/requests.ts:602-614,645-656,713-724` rejects agents without computers and serializes by computer. `packages/services/src/takeover.ts:55-87` leases that machine and answers at handback. Thus a cloud-only agent cannot open the request. A paired agent could lease an unrelated desktop. The member who answers is also unknown when the viewer must first open. The stream routes by run display at `apps/web/src/server/computer-relay-core.ts:598-629`.

**Fix.** Add a discriminated browser target to the request, lease, stream and input protocols. Claim the pending request atomically for a member before opening control. Bind the claim to the conversation, generation and target, verify the same holder at handback, and complete the request only after revocation. Keep VM takeover unsupported. Test a cloud-only agent and two simultaneous private displays on one machine.

### 5. A hosted Live View link survives handback

**Human handoff, line 161 and B1.** [Cloudflare Live View](https://developers.cloudflare.com/browser-run/features/live-view/) grants access to anyone holding the signed URL. Expiry limits connection starts. An established connection can stay active for the browser session's lifetime. Authenticating the enclosing Agentum page and rotating an Agentum generation cannot disconnect that viewer.

**Fix.** Keep upstream credentials server-side and mediate the interactive connection through a member-bound gateway that closes every stream at handback, cancellation or expiry. Verify that a second client with a copied URL cannot join and an already open client cannot send input after handback. If mediation fails B1, select the stated secret-only fallback.

### 6. The state writer can lose the last good checkpoint

**Saved browser state, lines 191-202.** Each version needs a separate wrapped key, IV, digest and metadata. The row has two version numbers and only one key and digest. Replacing them at pending time strands the current ciphertext if the put fails. Waiting until promotion leaves no durable pending key after a crash. The blob format never says where to recover its IV. A late save can also undo Forget unless promotion checks the session generation. Finally a call at hour 23 can extend an unchanged checkpoint past the previous encryption key's retirement.

**Fix.** Store immutable per-version metadata, including an IV or a specified IV prefix, and a current pointer. Conditionally promote only the expected pending version under the still-live generation, retain the prior version until success and reconcile abandoned writes. Rewrap on renewal under an old key or force a fresh save before extending expiry. Test crashes after each write, concurrent Forget, and an active unchanged login across rotation.

### 7. Restoring IndexedDB in an init script races the site

**Saved browser state, lines 181-189.** [Playwright's init script](https://playwright.dev/docs/api/class-browsercontext#browser-context-add-init-script) runs on future documents and child frames. Starting asynchronous IndexedDB work there gives no completion barrier before the application reads storage. Repeating the script can also undo a later logout. Exporting a previously visited origin with no open tab needs an execution context for that origin. The 8 MiB check on IndexedDB alone leaves localStorage, cookies and intermediate serialization unbounded.

**Fix.** Use a temporary page with intercepted inert documents at each permitted origin, await database transactions, close the page, then open real tabs. [Playwright's implementation](https://github.com/microsoft/playwright/blob/main/packages/playwright-core/src/server/browserContext.ts#L612-L660) illustrates the pattern. Verify support in the pinned fork. Specify a lossless encoding for keys, indexes and supported non-JSON values, bound the entire export before sending chunks, and test a closed origin, first-script reads, logout and oversized records.

## Important

### 8. The modal decision can queue behind the action it must unblock

**One service and three drivers and Dialogs, lines 36-39 and 80.** [Playwright dialogs](https://playwright.dev/docs/dialogs) block the initiating action while a listener waits. A serialized driver awaiting click cannot process the queued decision. Between runs the spec also requires a disconnected driver to observe, dismiss and log a dialog. The current adapter releases the connection (`apps/web/src/server/browser-run.ts:71-78,106-126`). It cannot report an event it never saw.

**Fix.** Race action completion against dialog arrival, retain the original operation and give decisions a separate path while mutations stay frozen. Define final outcome retrieval and cleanup on expiry. Keep an observer or inspect and reconcile pending dialogs on reconnect. Test a synchronous confirm and a timer firing between runs.

### 9. Browser Run has no reliable checkpoint boundary

**Browser Run driver and When it saves, lines 39 and 202.** The object drops its connection at run end but must later know about asynchronous storage changes and visited origins. A server-set cookie or timer can change state without a tool write. [Browser Run limits](https://developers.cloudflare.com/browser-run/limits/) define inactivity since the last command, so an alarm export itself can extend the session. Releases can close sessions early. [Durable Object alarms](https://developers.cloudflare.com/durable-objects/api/alarms/) retry failures and do not bound data loss to one interval.

**Fix.** Save before release and after handback, persist origin and target metadata needed after object eviction, specify reconnect and explicit close at the intended idle deadline, and serialize alarms with session commands. Track the last successful checkpoint and report degraded durability on failure. Test delayed writes, object eviction and failed saves. Apply the same failure reporting to VM checkpoints.

### 10. The private profile can return after Forget or expiry

**Private mode and Lifetime, lines 101-106, 204-206.** `apps/agentum/src/instance.rs:296-298` joins the instance name onto the state root. Calling it with the literal "browser" shares one directory across instances. The proposed path also lacks generation. An offline daemon can miss deletion, then reopen the old directory for the same conversation. A live Chromium can touch files indefinitely without a browser call. Mode 0700 supplies permissions only. The cited `desktop/profile.rs:1-35` lists files to copy and establishes no encryption guarantee.

**Fix.** Nest profiles under the actual instance and an opaque persistent profile ID. Track an explicit last-authorized-call deadline independently of filesystem activity. Reject expired or superseded IDs before opening, reconcile revocations on reconnect and close the process before sweeping. Distinguish a handback generation change from profile destruction. Require verified encrypted storage or specify the local encryption exception in the contract.

### 11. The VM image installs Chromium for the wrong user

**VM execution and sleep and Packaging, lines 121-125 and 217.** `apps/web/container/Dockerfile:22-30` relies on root's cache and a module link under root's home. The proposed supervisor runs as another user. [Playwright launch](https://playwright.dev/docs/api/class-browsertype#browser-type-launch) also defaults Chromium sandboxing to false. Merely launching as a non-root user does not enable it. On the machine, `apps/agentum/src/desktop.rs:454-476` invokes PATH Chromium and checks rendered HTML.

**Fix.** Install the VM binary in a shared read-only location with matching runtime configuration and a resolvable Node dependency. Explicitly enable the sandbox and verify its status in the deployed image. Run the machine probe against the exact downloaded executable and pipe configuration. Define a closed failure if either sandbox cannot start.

### 12. The grant and download rules leave shared-tab commands undefined

**Tool contract, Signed-in mode and Downloads, lines 43-50, 91, 116 and 148.** The user grants an existing tab. `new_tab` has no target grant and `close_tab` cannot close a person's tab. Any operation might trigger a download. The [extension debugger domain list](https://developer.chrome.com/docs/extensions/reference/api/debugger#restricted-domains) omits Browser, so the standard browser-level download policy cannot simply transfer to the extension. A page-created DataTransfer also delivers the file bytes to page code before proving the exact input accepted them.

**Fix.** Specify a per-mode operation matrix, local grant flow for new tabs and tab ownership. Add a B1 test for pre-write download denial scoped to the selected tab without changing its neighbor. Disable operations whose required safeguards fail. For upload, reserve byte handling for a trusted isolated execution context, revalidate the input and test a real file submission before advertising support.

### 13. Browser approvals have multiple writers and ambiguous scope

**Ask before, lines 151-154.** The service builds one key per tool. Adding all labels to built-ins makes the everything level ask about every one (`packages/services/src/agent-profile/ask-before.ts:119-150,165-176`, `requests/ask-keys.ts:112-124`). This conflicts with never and can double-prompt for conditional decisions. The desk API accepts a desk key acting for a member and forwards always-allow answers (`packages/services/src/desk-api.ts:131-161,270-280`). The answer path checks owner rights and peer ancestry but its session-only guard covers promotion (`packages/services/src/requests.ts:1345-1362,1405-1415`). Guarding only the MCP setter leaves a second way to persist a browser rule.

**Fix.** Separate display labels from gateable keys. Define precedence for levels, legacy defaults, explicit overrides and conditional decisions. Enforce the session restriction on every persistent browser rule change. Bind the approval to the exact effect without storing raw tool arguments, consume it once and keep dialog inspection and dismissal independent of acceptance. Test every runtime and the desk API.

### 14. Capture deletion leaves recoverable library versions

**Audit and retention and Lifetime, lines 155 and 206.** `packages/db/src/schema/library.ts:49-56` stores separate version blobs. `packages/services/src/library.ts:1187-1197` records a tombstone, and lines 1057-1064 can restore a past version. Removing the live file leaves the capture readable through history. Staging has no cron, and checking a browser state row cannot protect a separate library read.

**Fix.** Give captures a durable identity and expiry that apply to current bytes, versions, restore, share links and any derived previews. Either skip versioning or purge all associated blobs and enforce expiry on all reads. Make Keep race safely with cleanup. Test history restore and direct reads past expiry with the cron off.

### 15. A peer can encounter a warm session without restoring it

**One service and three drivers, Outside input and Whose login, lines 36, 150 and 179.** The design denies peer restore but reuses a conversation's existing browser across runs. Attaching to an already live browser skips restore. The code already derives peer ancestry when opening takeover requests (`packages/services/src/requests.ts:645-652`).

**Fix.** Apply the ancestry check before every live attach, list, resume and save. Refuse peer access to an existing member browser, or give peer work a disposable context that cannot overwrite the member checkpoint. Test both warm and cold transitions with identical policy.

## Minor

### 16. The legacy contract and byte limits conflict

**Tool contract, lines 33, 43, 74-82.** `packages/mcp/src/tools/browser.ts:25-103` uses strict schemas, including empty snapshot and screenshot inputs, and selector-only click and fill. The revision simultaneously preserves and changes them. It permits a 24 KiB AX page and caps each result at 16 KiB. The protocol does not identify the negotiation signal.

**Fix.** Publish explicit legacy and negotiated input and output fixtures, including multi-tab failure, selector limits and default snapshot format. State which cap applies to each result and distinguish feed limits from binary transfers.

### 17. Two citations need narrower claims

**What changes and Human handoff, lines 24-25 and 159.** `apps/web/src/server/browser-run.ts:22-26` documents zero contexts without persistent mode. Lines 47-50 select the first context. Neither proves all other contexts are unreachable on reconnect. `apps/web/src/server/pi-run-computer.ts:1-6` covers cloud registration only. Managed registration lives at `packages/services/src/managed/gateway.ts:366-392`.

**Fix.** Describe first-context selection as current adapter behavior, retain the reconnect probe, qualify disconnected dialog behavior as unverified and cite the managed gateway separately.

## Verdict

A team can start the probes and contracts. It cannot build the promised behavior safely from this draft. Resolve request enforcement, secret grants, takeover revocation and checkpoint recovery before committing to the driver interfaces.
