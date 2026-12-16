# Council review of the browser control spec, round 2 (Opus)

Reviewed: `docs/v4/browser-control.md` revision 3 at commit 5473b116, 16 Dec 2026. Round 1 is `docs/reviews/browser-control-council-opus.md`. I took the "Decisions (Dom, 16 Dec 2026)" as settled and challenged only the design and the "Choices made in the revisions".

I checked the new file:line citations against the checkout. They hold, with the exceptions named below. I checked the Cloudflare claims against the current Browser Run and Containers docs, and the pinned `@cloudflare/playwright` 1.3.5 type definitions in `node_modules`.

## Part 1. Round 1 findings against revision 3

### Blockers

**1. VM browser has no egress identity.** Resolved. The fail-closed rule (`requireToken`, token added only in `Fetch.requestPaused` for an asked-for navigation or a same-origin frame, nothing for WebSockets) is what I asked for, and it fits `attributeRequest` in `secrets-outbound-run.ts:120-159`, which already refuses on a missing token in one branch. The B4 tests cover the WebSocket and the decoy redirect. New finding N2 is about which agents the rule applies to, not about the rule.

**2. Saved state cannot be exported or restored.** Resolved. Per-origin hidden pages with a locally served blank document, no init script, Playwright's serializer for typed IndexedDB values, the origins list inside the blob and seeded on restore, and a Firebase-style B1 probe. That is the Playwright approach.

**3. Browser Run never saves the final state.** Partly resolved. The Durable Object now owns the close, persists its state in `ctx.storage`, hashes cookies and localStorage for page-driven changes, and heartbeats during a takeover. The remaining gap is the timer arithmetic with the pinned package (N3).

**4. `fill_secret` hands any secret to any page.** Resolved. Grant and scope through the existing secrets check, `env` secrets with non-empty `allowedHosts` only, proxy secrets refused, HTTPS frame-origin check at dispatch and again before insert, never Always allow, and the contradictory "sensitive fields only through `fill_secret`" rule is gone.

### Important

**5. Input-dependent approvals.** Partly resolved. Moving every wait to the pre-call gate is right. The gate contract is still underspecified in ways that break the build or fail open (N1).

**6. Legacy names and schemas.** Resolved. One merged schema per name, optional `tabId` with a current-tab rule, caps stated, `ax` default with no negotiation. One leftover: Playwright selector syntax on Browser Run only (minor M6).

**7. Save protocol not crash-safe.** Partly resolved. The `browser_state_versions` table and conditional promote fix the crash window. The read fallback contradicts the delete step, and the rotation rule names a key ID that does not exist (M1, M2).

**8. CDP cannot check DNS.** Resolved. A loopback forward proxy with resolve-then-filter, proxy bypass for loopback removed, WebRTC UDP pinned to the proxy. One probe is missing for the VM (M7).

**9. Browser Run hostname policy.** Resolved in design, but Guardrails need a newer package than the one pinned (N3).

**10. Live View links.** Resolved. The docs confirm the spec's revocation: the URL's expiry is only a deadline to start a connection, an established connection lives as long as the session, and a link points at one page target. So closing the target is the revocation. One improvement is in M5.

**11. Machine private mode under `RunAs::Current`.** Resolved. Enforcement level in `browser_capabilities`, `AgentUser` recommended, macOS dropped, a server-stamped `browserProfile` viewer target for takeover.

**12. Four command engines.** Resolved. `packages/browser-engine` over a `{ send, on }` transport, a compiled sidecar on the machine, and a conformance suite from B2. One host is described two ways (M4).

**13. Machine browser cap and sweep.** Resolved. Sweep on last-command time, a cap of four with LRU close, `exit_type: Normal` before relaunch, and tombstones for offline machines.

**14. Settings around the owner check.** Resolved. A dedicated `agents.browserSettings` procedure, the generic path refuses `browser*` keys, and a `machineId` change ends the browsers. The MCP `create_agent` and `update_agent` tools take no `runtimeConfig` (`packages/mcp/src/tools/admin.ts:186-229`), so they cannot reach these keys. Implementation note: `assertRuntimeConfig` (`packages/services/src/agents.ts:91-122`) is stateless and also runs on create (`agents.ts:611`), so "refuses any change" has to live in `assertAgentPatch` (`agents.ts:957-975`), which has `current`.

**15. Shared-tab approvals open to every member.** Resolved. Rule 7 routes them to the granting member, `new_tab` and `close_tab` answer `unsupported`, and the hidden-tab capture has a fixed fallback.

### Minor

All fifteen are addressed: dialogs between runs (probe plus `session_lost` fallback), fixed B1 fallbacks, `/opt/ms-playwright`, export pulls that skip `lastActivity`, one Fetch owner, shared-mode download residual window, a `browser_captures` table with `expires_at`, a metadata row for machine state, uid comparison, Chrome for Testing in the e2e script, Google Chrome only, the `sudo` step for AppArmor, "no allowlist means any public origin", the `ax` default, and Always allow not skipping the new-destination rule.

## Part 2. New findings

No blockers. Each of the items below can be fixed during the build without changing the design.

### Important

#### N1. The approval gate contract fails open on old clients and cannot bind Claude Code approvals

Section: "Approvals and requests", rules 1 to 4; "Signed-in mode", grant handshake step 1.

Four gaps, all in the same path.

* **Who opens the request.** On Claude Code machine runs, `needs-approval` returns only `{ required: boolean }` (`apps/web/src/server/routes/machine-runs.ts:175-188`). The Rust hook then opens the request itself, always as `kind: "approval"` or `"question"` (`apps/agentum/src/approvals.rs:183-245`), and `POST /:runId/requests` accepts only those two (`machine-runs.ts:191-214`). The spec says "the gate opens a normal request" and, for shared tabs, "the gate opens a `browser_grant` request". Neither fits this flow. The Claude Code client has no way to open or wait on a `browser_grant`.
* **Digest binding breaks on large inputs.** Rule 4 binds an approval to "a keyed digest of the input". The Rust hook truncates the displayed input above 8,192 bytes (`approvals.rs:229-238`). `browser_type` and `browser_fill` take up to 10,000 characters, so under the "everything" ask level a digest computed from the request row never matches the MCP call that follows. The call is then refused or asks again forever.
* **Old clients fail open.** A client that does not send the input to `needs-approval` gets a key-only answer. `browser_navigate` asks "no" by default, so the new-destination rule never runs at the gate. Rule 4 says "the service revalidates at dispatch" but not what happens when an input-dependent rule needs an approval that does not exist. Dom runs more than one agentum binary, so this is a real case.
* **Late discovery cannot be satisfied by the retry.** Rule 3 returns `approval_required` for a click that navigated to a new origin, and tells the agent to retry with `browser_navigate`. Under rule 4 the approval is bound to the click's operation and input digest, so the navigate does not match it and the gate asks again. Nothing says the gate reuses the pending request either, so a retry before the person answers opens a duplicate.

Fix: change `needs-approval` to take the tool input and return `{ required, requestId? }`. When a browser rule needs a person, the server opens the request itself (approval or `browser_grant`), computes the digest from the full input it received, and returns the ID. The Rust hook waits on that ID instead of opening its own request. Bump the client capability, and at dispatch refuse every input-dependent browser operation that has no consumed approval with `approval_required`, so an old client fails closed. Bind a late-discovery approval to run and origin only, consumable by the next top-level navigation to that origin, and have the gate return an existing pending request for the same run and origin instead of opening a new one. Add these cases to the B2 gate unit tests.

#### N2. `requireToken` keyed on "the browser on" changes every VM agent

Section: "VM execution and sleep", "Credentials from the browser", first bullet; Choice 10.

The rule applies "when an agent's VM has the browser on", with `requireToken` "set from the agent's browser setting". Every run has a browser unless `runtimeConfig.browser` is `false` (`apps/web/src/server/mcp/ports.ts:191-205`), and existing agents default to Browser Run. Read literally, every VM agent loses tokenless booking for its shell, including agents whose browser runs on Browser Run and never touches the VM. Any `git`, `pip` or `curl` call to a credentialed host without the header then fails, even with one live run, where today it works (`secrets-outbound-run.ts:150-158`).

Fix: set `requireToken` when `browserLocation` is `vm`, not when the browser switch is on. Re-register the intercept with new props when the location changes, which the intercept API allows without dropping open connections. Say so in Choice 10.

#### N3. Guardrails and the keep-alive backstop need a newer `@cloudflare/playwright`

Sections: "Browser Run driver"; "Destination policy and data", Browser Run bullet; "Saved browser state", Format.

`apps/web` pins `@cloudflare/playwright` 1.3.5 (`apps/web/package.json:38`), and the spec builds on that version ("`@cloudflare/playwright` 1.3.5 has `storageState({ indexedDB })` but no `setStorageState`"). In 1.3.5, `WorkersLaunchOptions` has `keep_alive`, `recording`, `lab` and `browser`, and no `guardrails` (`index.d.ts:101-107`). The Guardrails docs require `@cloudflare/playwright` 1.3.6 or later. With strict TypeScript, B3 does not compile.

The same type caps `keep_alive` at 600,000 ms. The spec sets the idle alarm at "the last agent call plus 10 minutes" and calls keep-alive "a backstop only". With a 10-minute cap the backstop and the alarm coincide. If the last command before a break is the agent's own last call, Browser Run's idle close and the alarm fire within seconds of each other, and the alarm's reconnect can find the session gone. The page-driven changes since the run-end save are then lost. The current docs allow up to 20 minutes.

Guardrails also reject a policy with more than 50 `allowedDomains` entries, or more than one wildcard per pattern, with a 400 at session start.

Fix: bump to 1.3.6 or later in B3 and recheck the storage state API at that version. Set `keep_alive` to 20 minutes so the 10-minute alarm always fires first. Validate the allowlist against the Guardrails limits in `agents.browserSettings`, and report `trimmed` or refuse a list that does not fit, rather than failing at acquire.

#### N4. The run-end hook runs inside the appending request and misses run events

Section: "One service, one engine, four hosts", rule 6.

The spec puts the run-end save on `events.onAppend`, "the way `takeover.onEvent` subscribes in `apps/web/src/server/compose.ts:1239`". Two problems.

* Run events are written through the runs service's own events instance. The desktop release registers on both `runs.onEvent` and `events.onAppend` for that reason (`compose.ts:1240-1244`). A hook on `events.onAppend` alone misses terminal run events.
* A listener "runs inside the request that appended, so it must be quick", and listeners run one at a time (`packages/services/src/events.ts:240-262`, `packages/services/src/runs.ts:4387-4395`). A full export opens a hidden page per origin, encrypts up to 8 MiB and writes R2 and D1. Doing that inline delays the request that ended the run, often a machine client's POST, and every later listener.

Fix: register on both, like `desktopRelease`. Have the listener only notify the owner of the live browser (a Durable Object call for Browser Run, `VmSession` for the VM, a relay message for the machine) with the run ID, and return. The owner does the save, release and grant end in its own invocation. Cover it in B3 with a run that ends through the runs service.

#### N5. Claude Code machine runs have no takeover tool to call

Section: "Human handoff", second bullet.

`request_human_takeover` is defined only for the runtimes that implement it: cloud runs through `pi-run-computer.ts` and the gate, managed runs through the gateway (`packages/protocol/src/requests.ts:230-240`, `packages/services/src/managed/gateway.ts:366`). Neither `packages/mcp` nor `apps/agentum` offers it to Claude Code. The spec adds `kind: "takeover"` to `POST /:runId/requests` and a long poll in the client, but never says how a Claude Code run calls the tool. `/mcp` cannot hold a call open for the length of a takeover, for the same reason the approvals moved to the gate. The client already has outcome texts for takeover (`apps/agentum/src/approvals.rs:70-79`), so the waiting half exists.

Fix: list `request_human_takeover` in the MCP registry for runs whose browser allows takeover, and make the Rust PreToolUse hook handle it. The hook opens the takeover request, waits, and answers the call with the outcome text as a deny reason, so `/mcp` never runs it. B5 should take over from a Claude Code run, not only from a cloud run.

### Minor

**M1. Previous-version fallback has no previous version** ("Saved browser state", Versions and Reads). Step 4 deletes older versions after the promote, and the read path then tries "the previous version". Keep the previous version until the next promote succeeds, and delete only versions older than that.

**M2. There is no `SECRETS_KEY` ID** ("Versions", "Rotation"). The version row stores "the ID of the `SECRETS_KEY` that wrapped it", but `crypto.ts` has no key IDs. `decryptSecret` falls back to the previous key silently (`packages/services/src/crypto.ts:10-15`). Store a short fingerprint of the wrapping key (for example the first bytes of a SHA-256 over the raw key), or add a decrypt variant that reports which key worked. The rotation re-wrap needs one of the two.

**M3. Gate input for machine private mode** ("Approvals and requests", rule 1). The gate reads "the conversation's visited origins". On Browser Run they sit in Durable Object storage, and on the VM in the supervisor. For machine private mode the D1 row holds only profile ID, generation, login user and last call, so the gate needs a relay round trip on every gated call, and gets no answer when the machine is offline. Have Rust report the visited-origin set with each command result and keep it on the metadata row as keyed hashes, since origins may not sit in D1 in the clear.

**M4. The VM host is described two ways** ("One service, one engine, four hosts", item 2; "Image"). Item 2 has the engine on "a raw CDP pipe" in the supervisor. "Image" has the supervisor launch Chromium through Playwright with `chromiumSandbox: true`. Playwright's launch owns the pipe, so the engine would then need `newBrowserCDPSession` and would share the browser with Playwright's own auto-attach. Pick one. Launching Chromium directly with `--remote-debugging-pipe` and the sandbox, as the machine does, gives the engine sole ownership and makes the VM and machine hosts the same.

**M5. Mint Live View in `tab` mode** ("Human handoff", Browser Run). `Cloudflare.getLiveView` defaults to `devtools` mode, which is the full inspector. `mode: "tab"` gives the member an interactive page without the console and storage panels, which is all a login needs. Closing the target still revokes it. Also say that a takeover longer than the link's start deadline (5 minutes by default, 1 hour at most) needs a fresh mint if the member reloads the page.

**M6. Browser Run keeps a second input path** ("Legacy names"). Accepting Playwright selector syntax on Browser Run means legacy clicks and fills go through Playwright locators, not the engine's resolve, hit test and dialog race. Either translate legacy selectors through the engine with Playwright's selector engine injected into the page, or state that legacy selector calls on Browser Run skip the engine's actionability checks and are excluded from the conformance suite.

**M7. Intercepted hosts behind the VM proxy** ("Destination policy", VM bullet). The container intercept matches on the TLS server name. With `enableInternet: false` the docs say an intercepted hostname resolves to a placeholder address, and the VM runs with `enableInternet: true` (`apps/web/src/server/linux-vm/vm-session.ts:69`), where the docs say nothing. If the placeholder sits in a private or carrier-grade range, the proxy's address filter refuses every credentialed host. Add a B1 probe and, if needed, exempt the intercept's placeholder range for hostnames the outbound policy registered.

**M8. Popups on Browser Run** ("Destination policy", Every host). On Browser Run, Playwright already auto-attaches to new targets and resumes them when its own setup is done. The engine's session must also hold a popup until its Fetch rules are installed, or the popup's first request leaves unchecked and the new-destination rule is skipped (Guardrails catch it only when an allowlist exists). Add "popup paused until the engine resumes it, with Playwright attached" to the B1 Browser Run probes. The fallback is to close any popup whose first document the engine did not see.

**M9. The dirty hash misses IndexedDB** ("When it saves"). Cookies and localStorage only. Sites that keep refreshed tokens in IndexedDB, which is the Firebase case the spec tests, are not marked dirty by the page. Either include a per-origin IndexedDB change counter from the engine's storage events, or accept it and rely on the run-end and idle saves, and say so.

## Verdict

Revision 3 answers all four of my round 1 blockers, and eleven of my eleven important findings are resolved or reduced to build-time detail. The new problems are local. The gate contract (N1) is the one most likely to ship a hole, so fix it in B2 before B6 and B7 build on it.

VERDICT: BUILDABLE
