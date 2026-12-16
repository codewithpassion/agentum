# Council review of the browser control spec (Opus)

Reviewed: `docs/v4/browser-control.md` at commit 963e045e, 16 Dec 2026. I took the "Decisions (Dom, 16 Dec 2026)" section as settled and challenged only the "Choices made in the revision" and the design around them.

I checked the file:line citations against the checkout, and almost all of them hold. The few that are off by a line or two do not change the argument. So this review spends its time on design failures, not citations. Doc links are the Cloudflare, Chrome and Playwright pages as of today.

## Blockers

### 1. The VM browser has no egress identity of its own, so the credential fix cannot be built as written

Section: "VM execution and sleep", "Credentials from the browser", first bullet.

The spec says the supervisor's traffic "goes out under its own egress identity", and that the platform refuses every tokenless request from that identity to a credentialed host. The platform has no such identity to key on. `vm-session.ts:97-106` registers `container.interceptOutboundHttps(host, entrypoint)` per host, for the whole container. `attributeRequest` in `secrets-outbound-run.ts:120-159` sees only the request headers and the object's props. Chromium running as `agentum-browser` and `curl` running as root look the same to it. With exactly one live run, a tokenless request to a credentialed host is booked to that run and gets the credential (`secrets-outbound-run.ts:150-157`).

A marker header added in `Fetch.requestPaused` does not close this, because it fails open. Anything the Fetch domain never pauses goes out bare, and the platform then treats it as root's tokenless request. WebSocket handshakes are the plain case: a hostile page opens `wss://credentialed-host/` and, with one live run, the platform adds the credential. Service worker requests are another, which is why the spec blocks service workers.

Fix: make the browser fail closed instead of giving it an identity. For a VM agent with the browser on, require `X-Agentum-Egress-Token` on every credentialed request and drop the "exactly one live run" booking. The VM prompt already tells commands to send the header (`vm-tools.ts:36`), so root's tools keep working. The supervisor then adds a token only where the spec allows it (top-level navigation the agent asked for, or same initiator origin). Anything it does not pause, WebSockets included, carries no token and is refused. Add a WebSocket fixture to the B4 hostile-page test.

### 2. Saved state cannot be exported or restored the way the spec describes

Sections: "Saved browser state", "What a saved state holds" and "Restore".

Four problems, and together they break decision 3 for exactly the sites it is for:

* Restore writes IndexedDB from an init script "before page scripts run". IndexedDB is asynchronous. An init script can start the writes but cannot hold page scripts until they finish, so the app opens its database while the writes are still running. The script also has to recreate object stores, key paths, indexes and the database version, or the app's `onupgradeneeded` runs against a half-built schema.
* `addInitScript` runs on every later navigation and every new document at that origin. Unless it runs only once, it overwrites fresh localStorage and IndexedDB with the saved copy on each page load. That rolls back rotated refresh tokens and logs the user out.
* Export reads localStorage and IndexedDB "in the page", origin by origin. For an origin with no open tab there is no page to read from. Navigating a tab there sends a real request and runs the site's scripts. A pending dialog also blocks `page.evaluate` on that tab.
* The visited-origins list lives in Durable Object memory on Browser Run and in supervisor memory on the VM. Nothing persists it or seeds it on restore. After one restore-and-save cycle, every origin the new browser did not revisit drops out of the next export, and its login goes with it. The same in-memory state is lost when the Durable Object is evicted or restarted by a deploy. An open outbound WebSocket blocks eviction only for 15 minutes from its start ([Durable Object lifecycle](https://developers.cloudflare.com/durable-objects/concepts/durable-object-lifecycle/)).

Fix: copy what Playwright does internally. For each saved origin, open a hidden page, `route` the origin to a blank document that is served locally, navigate, await every storage write (or read), then close the page. Reopen the saved tabs only after that. Keep the visited-origins list inside the encrypted blob and in Durable Object storage, and seed it from the restored state. On the VM, Playwright 1.65.1 can do the whole job with `newContext({ storageState })` or `browserContext.setStorageState()` ([Playwright BrowserContext](https://playwright.dev/docs/api/class-browsercontext)). `@cloudflare/playwright` 1.3.5, which `apps/web` pins, has `storageState({ indexedDB })` and `newCDPSession` but no `setStorageState`, so Browser Run needs the manual version. B1 should test restore on a real IndexedDB login such as Firebase auth, not on a cookie fixture.

### 3. Browser Run never saves the final state, and keep-alive does not end when the spec says

Sections: "Browser Run driver" and "When it saves".

Browser Run's `keep_alive` is an inactivity timer, and any command resets it ([Playwright on Browser Run](https://developers.cloudflare.com/browser-run/playwright/#keep-alive)). The alarm fires 30 seconds before keep-alive ends, reconnects and exports. That export is a set of commands, so the browser gets another full 10 minutes. It then closes with no save, and the spec's "then lets the browser close" never happens as described.

"Saves after every write that changes the state hash" also misses changes the agent did not cause. Pages rotate tokens, refresh cookies and write storage on timers. Many OAuth identity providers rotate refresh tokens and detect reuse. Under that scheme, restoring a copy older than the live browser's last rotation fails the login, and the provider may revoke the whole session. "A Browser Run crash loses the last write at most" is therefore not true.

The same timer cuts long waits. A takeover or an approval that waits more than 10 minutes loses the live page. Approval records are bound to document ID, so every approval answered after a long wait re-asks.

Fix: make the Durable Object own the close. At the alarm, export, save, then call `browser.close()` or `closeSession`. Do not rely on Browser Run's timer to end the session. Put the alarm on a fixed idle deadline measured from the last agent call, not 30 seconds before Browser Run's timer. Compute the dirty flag from a cheap cookie and localStorage hash at the alarm, not only after agent writes. While a takeover or approval is pending, keep the browser alive with a heartbeat and cap the wait. Say in the approval rules which bindings survive a browser loss: origin, operation and input digest survive, document ID does not.

### 4. `fill_secret` hands any workspace secret to any page

Sections: tool table (`fill_secret`), "Policy, data and approvals", "Data access"; Choice 1.

The tool takes a "workspace secret name". The spec never says the secret must be granted to the agent, and never ties it to an origin. A prompt-injected agent can type the GitHub token into an input on an attacker's page. The page reads the field value straight away, so "the value never appears in any result" protects nothing. The ask default is "yes", but "Always allow works for browser keys like any other key", so one click turns it into a standing exfiltration path. On the VM, the value also passes through a process that root can read. That exposes proxy-mode secrets, which today never enter the VM's environment.

The data model already has what is needed. `packages/db/src/schema/secrets.ts:17-26` stores `allowed_hosts` for env secrets and host rules for proxy secrets.

Fix: require that the secret is granted to the agent. Check, at dispatch and again in the driver, that the target field's frame origin matches the secret's `allowed_hosts` or rule hosts, and that the field is a real input on that frame. Refuse proxy-mode secrets on the VM, or say plainly that `fill_secret` on the VM reveals them to root. Exclude `fill_secret` from Always allow. There is a second conflict here. The rule "the agent types into sensitive fields only through `fill_secret`" contradicts legacy `browser_fill`, which keeps "today's behaviour" and fills any field. Either drop the rule or make legacy fill refuse password and one-time-code inputs.

## Important

### 5. The service cannot make a run wait for an input-dependent approval

Section: "Ask before", the new-destination and dialog checks.

Every runtime gates a tool call before it runs, by tool key only. Claude Code machine runs call `needs-approval` with `{"toolKey": key}` from the hook (`apps/agentum/src/approvals.rs:171-190`, `apps/web/src/server/routes/machine-runs.ts:179-186`). Cloud runs do the same in `pi-run-gate.ts`. The spec has the browser service "open a normal request" during the call. Nothing in the runtimes then waits for that request, and the error list has no code for "approval pending". An MCP call held open for hours is not workable either, because MCP clients time out.

Fix: pass the tool input to `needs-approval` and evaluate the browser's input-dependent rules there, with the service supplying visited origins and dialog state. Keep the dispatch-time revalidation the spec describes. Add an `approval_required` result code carrying the request ID, for the race where the target changes between gate and dispatch.

### 6. The legacy tools and the new table share names but not schemas

Sections: "One service and three drivers" item 1, "Tool contract".

The spec keeps "the five existing entry points as permanent wrappers with their current schemas". The table gives the same names (`browser_navigate`, `browser_snapshot`, `browser_click`, `browser_fill`, `browser_screenshot`) new inputs: `tabId`, `ref`, `format`, `cursor`. Today's schemas are `z.strictObject` (`packages/mcp/src/tools/browser.ts:16-103`), and the spec also says "reject unknown fields", so the new fields would be rejected. "On Browser Run, click and fill accept exactly one of selector or ref" cannot hold either, because one registry produces one schema whatever the backend. An existing agent moved to the VM or a machine would lose selector clicks with no schema change to warn it. Lowering the value cap from 500,000 to 10,000 is also a schema change.

The single-tab rule breaks existing agents as well. "Allow omission [of tabId] only when exactly one tab exists". Today `singlePage` always uses `pages()[0]` (`apps/web/src/server/browser-run.ts:47-50`). Under the new model, a click on a `target=_blank` link or a `window.open` adds a second tab, and from then on every legacy call fails.

Fix: write down one merged schema per name: `tabId` optional, `selector` or `ref` with exactly one required, and the new caps. State that selectors work on every driver, or that legacy agents stay on Browser Run. Give legacy calls a "current tab", meaning the last tab the conversation opened or acted on, instead of failing at two tabs.

### 7. The save protocol is not crash-safe

Section: "Encryption", steps 3 and 4, and the D1 row.

The row has one wrapped data key, one ciphertext hash and one byte size, next to both a version and a pending version. Step 4 writes the row with the pending version before the R2 put. If that write replaces the wrapped key and hash, a crash between it and "mark current" leaves the current object with the wrong key. The next read fails authentication, and the spec's own rule ("a decrypt authentication failure ... deletes the row") then destroys a good state.

Key rotation has a smaller version of the same problem. `expires_at` moves on every browser call, but a call that changes nothing does not re-encrypt. A conversation that only reads keeps a blob under the old key past the 24 hours the spec gives `SECRETS_KEY_PREVIOUS`.

Fix: store the wrapped key, hash and size per version, in `pending_*` columns or a small versions table, and promote them only once the R2 put has succeeded. Re-save when the stored key is not the current one, or set expiry from the save time.

### 8. CDP interception cannot check DNS at connection time

Section: "Policy, data and approvals", "Destination policy", first sub-bullet.

The VM and machine private mode are to "check DNS results at connection time and on every redirect". The CDP Fetch domain pauses a request before resolution and reports nothing about the resolved address. `Network.responseReceived` reports `remoteIPAddress` only after the request has gone out. Fetch also misses WebSockets, and WebRTC can send UDP to LAN addresses. On a home machine this is the dangerous case: a rebinding host can reach the router, NAS or local dev servers.

Fix: put a local forward proxy at the interception point, in Rust and in the supervisor. It resolves names, filters addresses, then connects. Launch Chromium with `--proxy-server` and `--proxy-bypass-list=<-loopback>`, because Chromium bypasses proxies for loopback by default. Add `--force-webrtc-ip-handling-policy=disable_non_proxied_udp`. Keep Fetch for per-request policy and token rules.

### 9. Browser Run can enforce hostname policy on subresources

Section: "Destination policy", Browser Run sub-bullet.

The spec says Browser Run "cannot check resolved addresses or subresources" and accepts that. Browser Run now has session [Guardrails](https://developers.cloudflare.com/browser-run/features/guardrails/), which restrict every HTTP and HTTPS request of a session to permitted hostnames. They are set when the session is acquired or launched ([Browser binding API](https://developers.cloudflare.com/browser-run/reference/browser-binding-api/)).

Fix: when the conversation has an allowlist, launch Browser Run with guardrails built from it. Because guardrails are fixed per session, a change to the allowlist ends the live browser and restores state into a new one. Report this level in `browser_capabilities`.

### 10. Live View links cannot be limited to one member or ended on hand back

Section: "Human handoff", Browser Run.

`Cloudflare.getLiveView` returns a `devtoolsFrontendUrl` served from Cloudflare's host. It is a bearer link whose lifetime is set when it is made (`expiresInMs`, 5 minutes by default) ([Live View](https://developers.cloudflare.com/browser-run/features/live-view/)). An Agentum page can decide who receives the link but cannot stop it being forwarded, and cannot end it early on hand back. Live View also gives full DevTools with the DOM, console and network panels, so the holder can read cookies and run scripts.

Fix: use the structured handoff (`Cloudflare.handoff` and `Cloudflare.handoffComplete`, [Human in the Loop](https://developers.cloudflare.com/browser-run/features/human-in-the-loop/)). Mint the link with a short `expiresInMs` only when the member opens the takeover. On hand back, close the target, or rotate to a fresh target from saved state, so an old link sees nothing. Say in the spec that the link is a bearer credential while it lives.

### 11. On a machine, the private browser's policy holds only when commands run as another user

Section: "Private mode", last bullet; Choice 4; "Human handoff", machine.

Choice 4 claims desktop operations "never reach the private browser, because it draws on its own display". That holds for `desktop_*` ops. With `RunAs::Current`, though, a Claude Code machine run has a full shell as the profile owner. It can read the profile's cookies, since the basic password store is not encrypted, and it can drive the browser display with `xdotool` using the Xauthority file under the daemon's state. So destination policy, ask-before and `fill_secret` are all advisory there. With `RunAs::AgentUser` the service runs as `agentum-<name>-svc` (`apps/agentum/src/service.rs:210-215`) and the 0700 profile does protect the browser. That makes this a property of the run-as mode, not of the display.

Takeover is not designed either. "Stream the conversation's browser display through the existing live stream" needs desktop ops that address the browser display. Today desktop ops are routed by `run_id` to a run display (`apps/agentum/src/computer.rs:318-344`), and the spec forbids them from reaching the browser display. macOS, where the spec installs a native host, has no Xvfb, so private mode has no display there at all.

Fix: report the enforcement level in `browser_capabilities` (`advisory` under `RunAs::Current`), and recommend `AgentUser` for private mode. This does not touch decision 2, which is about shared tabs. Add a person-only display op keyed by conversation for takeover, gated like the existing takeover lease. State that private mode is Linux-only, or headless without takeover on macOS.

### 12. Four separate command engines are implied but never named

Sections: "One service and three drivers", "Refs", "Computer transport".

Refs, re-resolution, actionability checks, AX flattening, paging, dialog handling, console and network buffers, GIF encoding and storage export must run in four places. These are the Durable Object with `@cloudflare/playwright` and a CDP session, the VM supervisor with Node Playwright, Rust with raw CDP over a pipe and no Playwright, and the extension with `chrome.debugger`. The relay may not carry CDP, so none of them can share a remote engine. Ref clicks also cannot use Playwright locators, because a locator cannot target a backend node ID. Each engine has to resolve the node, scroll it into view, hit-test it and dispatch input through CDP. Four copies of that will drift, and the B-phase tests do not check that they agree.

Fix: name one TypeScript CDP engine package that takes a minimal `send/on` CDP transport, and run it in the Durable Object, the supervisor and the extension. For Rust, either run the same bundle under bun or node on the machine, with Rust owning the pipe and forwarding to it locally, or accept a Rust port and add a shared conformance suite that runs against every driver in B2.

### 13. Machine browsers have no cap, and the 24-hour sweep cannot fire

Section: "Private mode", run-end bullet; "Rust machine, private mode".

Each conversation keeps a Chromium and an Xvfb running until `browser_end`, the 24-hour sweep or daemon stop. With up to 20 live runs per agent, a personal machine can collect dozens of browsers. The client's sweep deletes "any folder untouched for 24 hours". A running Chromium writes to its profile all the time, so the folder is never untouched while the browser lives, and only the sweep closes the browser. Neither ever happens.

Fix: keep a last-call time per conversation in Rust and sweep on that, not on mtime. Cap live browsers per machine, at four for example, close the least recently used one, and relaunch it from its profile on the next call. Write `exit_type: Normal` before a relaunch after a kill, or Chromium shows a crash-restore prompt instead of restoring the session.

### 14. Location and mode can be changed around the owner check

Sections: "One service and three drivers" (opening paragraph), "Build pieces", "Runtime config and UI".

The spec says settings go "behind a thin workspace tRPC procedure and a service that checks the browser session and owner". It also puts `browserLocation` and `browserMode` in runtime config. `runtimeConfig` is a free JSON record (`packages/services/src/agents.ts:73`) that the generic `agents.update` writes, which is how the browser switch works today (`browser-switch.tsx:26-31`). So any member, through the generic update, could move an agent's browser onto a machine or into shared-tab mode. Separately, `update_agent` over a write OAuth client can change `machineId` (`packages/mcp/src/tools/admin.ts:207-229`), which moves where a machine-located browser runs.

Fix: validate the browser keys in `assertRuntimeConfig` and refuse them on the generic path, so only the dedicated procedure can set them. Treat a `machineId` change on a machine-located agent like a location change: end the browser and drop its state.

### 15. Approvals on someone's shared tab are open to every member

Sections: "Ask before"; "Signed-in mode".

"Any member may answer, as with every request." In shared-tab mode the tab is one person's signed-in Chrome. A teammate can then approve `evaluate`, `upload` or a dialog accept against Dom's Gmail. The spec also leaves shared-mode behaviour undefined for `new_tab`, and for `navigate` with zero tabs, which would open tabs in the person's Chrome, where the spec requires a fresh local gesture.

Fix: route approvals for a shared tab only to the member who granted it. Answer `new_tab` in shared mode with `denied`, or with a local consent wait that has its own timeout code. Background tabs in a real Chrome stop painting, and `Page.captureScreenshot` on a hidden tab can hang, so say whether the extension brings the tab forward or answers `unsupported`.

## Minor

* **Dialogs between runs** ("Dialogs"). "When no holder is present ... the driver dismisses it." Between runs on Browser Run nothing is connected, so nothing can dismiss. The spec's own "What changes" row says the page hangs until the next connect. B1 should probe how a reconnect finds a dialog that is already open.
* **B1 probes without fallbacks** ("Feature fallback"). B1 probes the Chromium sandbox as `agentum-browser`, NSS trust, the pinned Chromium on Ubuntu 24.04 and per-origin restore, but the fallback table covers four rows. Decision 1 needs a fixed answer for each, or the build stalls.
* **Chromium path in the image** ("VM execution and sleep"). The Dockerfile installs Chromium into `/root/.cache/ms-playwright` (`apps/web/container/Dockerfile:22-30`), and `/root` is normally 0700, so `agentum-browser` cannot run it. Set `PLAYWRIGHT_BROWSERS_PATH` to a shared path in the image.
* **VM save ticks and idle** ("Sleep"). The 30-second alarm pulls exports. If that goes through `exec` or anything that bumps `lastActivity`, the VM never sleeps. Say that export pulls do not count as activity.
* **Two Fetch clients on one target** (VM). Playwright enables the Fetch domain for its own routing, and the supervisor's CDP session enables it again for token rules. Paused requests then need both to continue. Use one of them, and auto-attach to iframes and workers so every target is covered.
* **Downloads in shared mode** ("Downloads"). `chrome.debugger` on a tab target cannot call `Browser.setDownloadBehavior`, and `chrome.downloads` can only cancel after the download starts. Shared mode cannot deny before bytes reach disk, and by the spec's rule that forbids every action that might download. Say shared mode is the exception, or cancel and delete.
* **Capture expiry has no column** ("Audit and retention"). `libraryEntries` has no `expires_at` (`packages/db/src/schema/library.ts:26`), and "Build pieces" lists no schema change for it. Expired captures also live on in VM `/library` copies and machine syncs until the next sync.
* **Machine state has no Worker row** ("Whose login"). Private mode keeps nothing in the Worker, so `login_user_id` and `restored` have nowhere to live. Keep a metadata-only `browser_states` row for the machine backend.
* **`RunAs` refusal** ("Signed-in mode"). A system install under sudo freezes `current` to `User(<name>)` (`apps/agentum/src/service.rs:186-198`), so a same-uid daemon is refused shared mode. Compare uids, not the enum.
* **Extension test script** ("Build pieces"). Branded Chrome 137 and later ignore `--load-extension` ([Chromium PSA](https://groups.google.com/a/chromium.org/g/chromium-extensions/c/1-g8EFx2BBY/m/S0ET5wPjCAAJ)), and Chrome 136 ignores debugging switches on the default data directory. Run `scripts/e2e/browser-extension.ts` on Chrome for Testing with a throwaway profile.
* **Native host for Chromium** ("Distribution"). On Ubuntu, Chromium is a snap, and native messaging hosts outside the snap do not start without the WebExtensions portal. Support Google Chrome's deb, or test the snap in B1.
* **AppArmor profile** ("Private mode"). Installing it needs root and a fixed binary path. A user-scope install cannot do that, so the setup must name the `sudo` step.
* **Default destination policy** ("Destination policy"). "Default to exact origins" can be read as an empty allowlist, which denies everything and breaks today's agents. Say that no allowlist means any public origin.
* **Snapshot default** ("Tool contract"). "Advertise AX as the new default through a negotiated version" has no mechanism in MCP. Pick a parameter default and keep it.
* **Ask keys for Always allow** ("Ask before"). Say whether Always allow on `browser_navigate` also skips the new-destination check. It should not.

## Verdict

Not yet. A team could start B1 and B2 from this spec, but B3, B4 and B7 would stop on the blockers. The VM credential fix rests on an egress identity the platform does not have. Saved state, the heart of decision 3, cannot be restored or kept current as written. `fill_secret` opens a credential leak. The fixes are concrete and mostly local. Fail-closed tokens for the VM, Playwright-style per-origin restore with persisted origins, a Durable Object that saves and then closes, and origin-bound secrets would make the spec buildable. After that come the approval path through `needs-approval` and one shared command engine.

## Where I differ from the earlier review

I read `docs/reviews/browser-control-spec.md` only after writing the findings above.

* Its 1.3 proposed "give the supervisor its own egress identity", and the revision adopted that. I think it cannot be built on the current intercept, which is per host and keyed only on headers (finding 1). The fail-closed token rule does the same job without a new identity.
* Its 1.2 offered "an init script or per-origin page" for restore as equal options, and the revision picked the init script. Only the per-origin page works for IndexedDB (finding 2).
* Its 1.2 asked for an alarm save before keep-alive ends. That save itself resets keep-alive, so the Durable Object has to close the browser after saving (finding 3).
* Its 2.8 accepted that Browser Run cannot check subresources. Browser Run guardrails now cover hostname policy for every request in a session (finding 9).
* Its 1.4 proposed `fill_secret(ref, secretName)` with no grant or origin check. Taken as written, that leaks secrets (finding 4).
