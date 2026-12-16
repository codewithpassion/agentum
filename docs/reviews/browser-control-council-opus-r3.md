# Council review of the browser control spec, round 3 (Opus)

Reviewed: `docs/v4/browser-control.md` revision 4 at commit 30eb56bd, 16 Dec 2026. My earlier rounds are `browser-control-council-opus.md` and `browser-control-council-opus-r2.md`. I took the "Decisions (Dom, 16 Dec 2026)" as settled and challenged only the design and the "Choices made in the revisions".

I checked the new claims against the checkout, the Browser Run binding types in `apps/web/worker-configuration.d.ts:11966-12019,12284-12306`, and the current Cloudflare docs for the Browser binding API, Guardrails, Live View and the Durable Object lifecycle. The binding claims hold: `acquire` takes `keepAlive`, `guardrails` and `liveViewUrlExpiresInMs`, `keepAlive` runs from 10 seconds to 20 minutes, Guardrails take 50 `allowedDomains` entries with one wildcard each, and `getLiveView` takes `mode`, `targetId` and `expiresInMs`. The `exports` map and the absent `migrations` array match `apps/web/wrangler.jsonc:57-72`. `runs.session_id` is `NOT NULL` (`packages/db/src/schema/runs.ts:69-71`), so keying sessions by it works. I did not recheck the CDP and Chrome extension references this round. Findings 5, 10 and 15 and the MSAL default in finding 9 rest on my reading of Chromium and library behaviour, and each names a probe or test that settles it.

## Part 1. Round 2 findings against revision 4

### Important

**N1. Gate contract.** Resolved. `needs-approval` now takes the input and returns `allow` with an intent or `wait` with a request ID. The server opens every request itself, computes the digest from the full input, and the service refuses an input-dependent operation that has no intent, so an old client fails closed. Late discovery binds to run and origin and reuses the pending request. The residue is minor finding 17, and the backward compatibility of the reply shape is new finding 4.

**N2. `requireToken` on every VM agent.** Resolved. The rule now keys on `browserLocation: vm`, re-registers the intercept on a change, and Choice 10 says so.

**N3. Package version and keep-alive.** Resolved. The Browser Run driver uses the native binding, so the 1.3.5 pin no longer matters. `keepAlive` is 20 minutes against a 10-minute alarm, and `agents.browserSettings` validates the Guardrails limits. New finding 1 is about the Durable Object side of the same timing, not about Browser Run.

**N4. Run-end hook.** Resolved. The service listens on both `runs.onEvent` and `events.onAppend` with the real terminal event types, does only fence and grant bookkeeping inline, and hands the save to the owner of the live browser. The residue is minor finding 18.

**N5. Takeover from Claude Code.** Resolved. The registry lists `request_human_takeover` for machine runs whose browser allows takeover, the hook opens it through `needs-approval` and answers with the outcome as the deny reason, and B5 takes over from a Claude Code run. The hook timeout is 90,000 seconds (`apps/agentum/src/approvals.rs:16`), so a long takeover does not time out. The residue is minor finding 19.

### Minor

**M1. Previous version.** Resolved. The old current becomes previous, and only older versions are deleted.

**M2. Key ID.** Resolved. A key fingerprint helper is added and stored per version.

**M3. Gate input on the machine.** Resolved. The engine reports new origins with each result and the server keeps them in `origins_enc`.

**M4. Two VM hosts.** Resolved. The supervisor launches Chromium itself with `--remote-debugging-pipe`, and Playwright supplies only the binary.

**M5. Live View mode.** Resolved as I asked, but my round 2 advice was wrong. The Live View docs say `tab` "shows and controls one selected page", while `full` "shows the browser interface and its open page tabs". A login that opens a popup, such as most "Sign in with Google" or Microsoft flows, is invisible in `tab` mode. New finding 3 covers it.

**M6. Second input path.** Resolved. Selectors are CSS only, resolved by the engine, and Playwright syntax is refused. The legacy tool descriptions already say CSS (`packages/mcp/src/tools/browser.ts:62,74`), so no agent is taught `text=`.

**M7. Intercepted hosts behind the proxy.** Resolved. B1 probes it, and the fallback passes listed credentialed hosts by name.

**M8. Popups on Browser Run.** Resolved by the controller (rule 3) and the B1 popup probe.

**M9. Dirty hash and IndexedDB.** Resolved. A checkpoint every 2 minutes during a run catches IndexedDB-only changes.

**Round 2 implementation note on item 14.** Not addressed. The spec still says "`assertRuntimeConfig` compares `browser*` keys with the current config". `assertRuntimeConfig` takes only `(runtime, runtimeConfig)` (`packages/services/src/agents.ts:91-94`) and also runs on create (`agents.ts:611`). The comparison has to live in `assertAgentPatch` (`agents.ts:957-963`), which has `current`. See minor finding 11.

## Part 2. New findings

No blockers. Every item below can be settled in a task file without changing the design.

### Important

#### 1. The outbound WebSocket stops holding the Durable Object 15 minutes after it opens, not 15 minutes after the last call

Section: "Browser Run driver", second bullet; B1 probe "`connectSession` held across a 10-minute idle".

The spec says the 10-minute idle deadline sits "below the 15 minutes an outbound WebSocket blocks eviction, so control holds across a break between runs". The Durable Object lifecycle docs say each pending operation, outbound WebSockets included, "prevents eviction until it completes or for up to 15 minutes from when it starts". The changelog of 19 Jun 2026 says the same: "After 15 minutes, the connection stops preventing eviction (the connection itself continues operating)". The engine opens its connection on the first call and keeps it for the browser's life. So for any conversation that has used its browser for more than about 5 minutes, a break can evict the object 70 to 140 seconds after the last call, long before the 10-minute alarm. Control then lapses on nearly every break, and the rule 3 fallback becomes the normal path: a dialog or popup between runs is missed, and the next call pays a full save, close and restore. The B1 probe as written would pass, because it idles a fresh connection.

The same gap hits the approval wait. While an approval is pending, the alarm moves forward up to 30 minutes, but nothing touches the browser. Browser Run closes an idle session after `keepAlive`, 20 minutes, and the object may be gone sooner. Then a `dialog accept` approval answered after 20 minutes finds no dialog, and any approval answered after a restore finds a voided intent, because intents bind tab and document (rule 4) and a restore makes new ones. The gate then asks the person again.

Fix: while a live session exists, run a heartbeat alarm every 60 seconds. An alarm is an incoming event, so it resets the 70 to 140 second inactivity window. The same handler sends one cheap CDP command, such as `Browser.getVersion`, when the session has been idle for more than 15 minutes, so `keepAlive` never expires during an approved extension. Keep the 10-minute idle alarm as the close deadline. Change the B1 probe to idle a connection that is already 16 minutes old, and add a unit test where an approval is answered 25 minutes after it opened. Bind navigation intents to the tab only, not the document, so a restore does not void them; keep the document binding for `fill_secret` and `dialog`. Note the cost: each conversation now holds a Durable Object and a browser for up to 10 minutes after its last call.

#### 2. The new-destination rule blocks the member's own login during a takeover

Section: "Destination policy and data", Every host bullet; "Human handoff".

The engine checks every top-level document request against the new-destination rule in `Fetch.requestPaused`, on every host, and "fails that top-level request" when an origin is new (rule 5). For a takeover the spec says to "pause listeners and recording", without naming which engine handlers stay live. Both readings fail. If `Fetch` handling stays live, the rule below blocks the member. If it pauses, nothing checks the member's navigations against the allowlist and address rules, and a paused target never resumes. During a Browser Run Live View takeover or a machine display takeover, the member drives the page. A single sign-on login hops through origins the conversation has never visited, such as `login.microsoftonline.com` or `accounts.google.com`, then back. Each hop is failed with `approval_required`, but no agent call is in flight, so nobody sees the request at the gate. The takeover cannot finish the very task it exists for. New agents have the rule on by default.

Fix: name the handlers. `Fetch`, target attach and resume stay live during a takeover, and only agent-facing feeds and recording pause. While a takeover claim is active, the engine skips the new-destination rule for navigations it did not start for the agent, still enforces the allowlist, scheme, port and address rules, and adds the origins the member reached to the visited set when the member hands back. State it in "Human handoff" and add an SSO hop to the B3 takeover check.

#### 3. Live View in `tab` mode cannot show a login popup

Section: "Human handoff", Browser Run bullet.

The spec mints `getLiveView(sessionId, { mode: "tab", targetId, expiresInMs })`. That link shows one page target. When the login opens a popup, the member sees the original page waiting and cannot reach the popup, which is a new target. This is the advice I gave in round 2, and it was wrong for popup logins.

Fix: mint in `full` mode, which the docs describe as showing "the browser interface and its open page tabs", so the member can switch to the popup. `full` is not the DevTools inspector, so it keeps the reason for avoiding `devtools`. Closing the session on hand back still revokes it. Add a popup login to the B1 Live View probe. If `full` fails the probe, the fallback is to mint a second `tab` link for each popup target the engine sees during the takeover and show it on the same Agentum page.

#### 4. The new `needs-approval` reply breaks every current Claude Code client

Section: "Approvals and requests", rule 1 and rule 2, Claude Code bullet.

Rule 1 changes the reply from `{ required }` to `{ action, intentId?, requestId? }`. A client already in the field calls `needs-approval` for every tool when it is "current", reads `response["required"].as_bool()`, and treats anything else as `UNAVAILABLE` (`apps/agentum/src/approvals.rs:182-189`). That denies every tool call, `Bash` and `Read` included, not just browser tools. Dom runs more than one agentum binary, so a server deploy before every binary is upgraded stops those agents entirely. Rule 2 says a capability flag announces the new client, but not that the server answers the old shape without it.

The spec also does not say whether the new contract covers non-browser tools. If the server opens every request itself, it must build the display that the Rust hook builds today (`approvals.rs:195-240`).

Fix: keep `required` in every reply. Return `action`, `intentId` and `requestId` only when the request carries the capability flag, and only for browser tool keys. Leave other tools on today's path, where the hook opens its own request. Add an old-client test to B2: an unflagged call for `Bash` still gets `{ required }`, and an unflagged browser call gets `{ required: false }` and is then refused at dispatch with `approval_required`. A browser key that asks by default, such as `browser_evaluate`, needs one more rule: the old client opens its own `approval` request and waits, but no intent exists afterwards. Either answer `{ required: false }` for every browser key to an unflagged client, so all of them go through dispatch and its `approval_required`, or mint the intent when a person approves an old-style request whose input digest matches. The first is simpler.

#### 5. WebRTC and the default context escape the VM proxy

Section: "Destination policy and data", VM and private mode bullet; "VM execution and sleep", One process.

The spec says "Chromium's only way out is a loopback forward proxy". On the machine it launches with `--force-webrtc-ip-handling-policy=disable_non_proxied_udp` ("Private mode on a machine", Network). The VM section gives each conversation's context a proxy through `Target.createBrowserContext({ proxyServer })`, but names no launch flags. Without the WebRTC flag, a page in the VM can send UDP to any address, private ranges included, past the proxy's address filter and the allowlist. The default browser context, which the supervisor creates at launch and never assigns a proxy, has no proxy at all.

Fix: launch the VM Chromium with `--force-webrtc-ip-handling-policy=disable_non_proxied_udp` and with `--proxy-server` pointing at a supervisor port that refuses everything, so the default context cannot reach out. Add a WebRTC STUN request to a private address to the B4 checks.

#### 6. Guardrails may not cover WebSockets

Section: "Destination policy and data", Browser Run bullet.

The Guardrails docs say they "limit a browser session's HTTP and HTTPS requests to permitted hostnames". They do not mention `ws` or `wss`. The engine's `Fetch` does not pause WebSocket handshakes either, and the spec says so for the VM ("A WebSocket or any request the engine does not pause"). On Browser Run there is no proxy behind them. If Guardrails skip WebSockets, a page on an allowlisted origin can open a socket to any host, which defeats the allowlist for exfiltration.

Fix: add "WebSocket to a host outside Guardrails" to the B1 Browser Run probes. If it connects, report `advisory` for Browser Run sessions with an allowlist, in `browser_capabilities`, and add that row to the fallback table.

#### 7. Request summaries must name the origin, which contradicts "nothing else names an origin"

Section: "Visited origins"; "Audit"; "Approvals and requests", rules 4 and 5.

"Nothing else outside a blob names an origin", and "Request rows get only the redacted summary". But a new-destination or late-discovery approval is useless unless the person sees the origin. A late-discovery approval is "bound to run and origin", and an intent records the effect "navigate to origin X", both in D1. The builder has to pick one rule.

Fix: say that a request summary names the origin's host, because the person needs it, and that `browser_intents` and the late-discovery binding store an HMAC of the origin under a server key rather than the origin itself. Keep the rest of the rule as written.

#### 8. The browser token cannot survive a `VmSession` restart, and the registry holds one hash per run

Section: "VM execution and sleep", "Credentials from the browser", The browser's token.

`VmSession` "holds the raw value only in memory". A deploy or an eviction restarts the object mid-run, and the token is gone. The next browser command arrives without one, so every credentialed request from the browser is refused until the run ends. That fails closed, which is right, but it breaks credentialed browsing after every deploy. `PiRun` avoids this for the shell token by keeping it in `ctx.storage` (`apps/web/src/server/pi-run.ts:1051-1053`). Separately, the egress registry stores one `tokenHash` per run (`apps/web/src/server/secrets-outbound-run.ts:29-32`, `vm-core.ts:87,725`), and `runOfToken` matches against that one field, so "registers its hash next to the shell token's" needs a schema change.

Fix: make `VmOutboundRun` carry a list of token hashes, or a second `browserTokenHash`, and match either. On a browser command for a live run whose browser token is missing from memory, mint a new one, register its hash, drop the old hash, and pass the new token to the supervisor. Add a B4 test that restarts `VmSession` mid-run and then loads a credentialed page.

### Minor

**9. Takeover and the idle close lose `sessionStorage`** ("Human handoff", Browser Run; "What a saved state holds"). Every hand back closes the session and restores into a new one. Logins that keep tokens in `sessionStorage` (MSAL.js defaults to it) are lost the moment the member hands back, so the takeover appears to work and the agent's next call is signed out. Either export `sessionStorage` per open tab and restore it with a one-time `Page.addScriptToEvaluateOnNewDocument` before the tab's first navigation, or name the limit on the takeover page and in `browser_capabilities`.

**10. Service workers can answer export pages** ("Export and restore"). A hidden export page answers its navigation with a local blank document through `Fetch`. On Browser Run and the machine, service workers run. A registered worker for that origin can answer the navigation from its cache before the page's `Fetch` handler sees it, so the real app runs in the hidden page during export. Call `Network.setBypassServiceWorker` with `true` on every export and restore page.

**11. Where the settings comparison lives** ("Settings and build pieces"). Move "compares `browser*` keys with the current config" from `assertRuntimeConfig` to `assertAgentPatch` (`packages/services/src/agents.ts:957-975`). Also decide what a patch that omits the `browser*` keys means, because the profile UI writes the whole `runtimeConfig` today (`profile-logic.ts:168-184`). Treat an omitted key as unchanged, not as a change.

**12. Shared-mode reads without a grant on managed runs** ("Approvals and requests", rules 2 and 3). Rule 3 gates "any call in shared mode without a grant", but managed runs route only `always_ask` tools through `openRequest`, and the "never" tools are not gateable keys (rule 6). A first `browser_snapshot` in shared mode on a managed run reaches `/mcp` with no gate and no grant. Have dispatch answer `approval_required` with a new `browser_grant` request ID in that case, so the agent's retry waits on the grant like late discovery does.

**13. Intents need a lifetime** (rule 4). A gate allow whose tool call never arrives leaves a consumable intent for the rest of the run. Expire intents after a short window, for example 60 seconds after `allow`, and at run end.

**14. Late discovery burns one-time links** (rule 5). Failing the top-level request consumes a single-use redirect such as an email magic link or an OAuth code, so the agent's retry after approval lands on an expired link. Where the wait is short, hold the paused request until the person answers or the 30-second navigation cap passes, and fail it only then. Otherwise say in the tool result that the link may need to be requested again.

**15. Auto-attach is per session** ("One service, one engine, four hosts", rule 3). Browser-level `Target.setAutoAttach` attaches to pages. Out-of-process iframes and dedicated workers attach only if each page session also calls `Target.setAutoAttach` with `waitForDebuggerOnStart`. Say that the engine repeats the call on every attached session, and add an out-of-process iframe to the conformance fixtures.

**16. The VM prompt and the agent's own Playwright** ("Credentials from the browser", Fail closed). With `requireToken`, a tokenless request from the shell is always refused, not only "while another task of yours runs" as the prompt says (`apps/web/src/server/linux-vm/vm-tools.ts:36`). The prompt also advertises Playwright in the VM, and a script's page requests to a credentialed host now fail unless it sets the header with `extraHTTPHeaders`. Update both sentences when the location is `vm`.

**17. Gate digest and reply kind** (rule 1, residue of N1). The digest needs one canonical JSON form on the gate side and on the `/mcp` side, because Claude Code's `tool_input` and the MCP arguments need not serialize the same way. Sort keys and normalize numbers before hashing. The route parses with `z.strictObject({ toolKey })` today (`apps/web/src/server/routes/machine-runs.ts:176-178`), so the new fields have to be added there. The `wait` reply must carry the request kind, because the hook turns a takeover outcome into a deny reason and an approval outcome into an allow (`apps/agentum/src/approvals.rs:255-276`).

**18. The run-end listener must not await the save** (rule 7, residue of N4). If the listener awaits the Durable Object's or `VmSession`'s save over RPC, it holds the appending request for the whole export. Have the owner set an immediate alarm, or run the save under `ctx.waitUntil`, and return at once.

**19. Managed takeover stays a custom tool** ("Approvals and requests", rule 2, managed bullet; residue of N5). On managed runs `request_human_takeover` is a custom tool answered through `sendCustomToolResult` (`packages/services/src/managed/service.ts:1352-1381`, `managed/gateway.ts:366`), not a confirmable tool. "Confirms or denies through `gateway.confirmTool` ... for `browser_grant` and `takeover` too" is wrong for that one tool. Keep the custom tool path for takeover and use `confirmTool` for the rest.

## Verdict

Revision 4 resolves all five of my round 2 findings and all nine minor ones. The move to the native binding and raw CDP holds up against the current docs. The new problems come from timing and from the member's side of a takeover. Finding 1 means the "control holds across a break" promise likely fails for most conversations, which the revised B1 probe will confirm, and findings 2 and 3 stop the common SSO and popup logins that takeover exists for. Fix those three in B1 and B3. Finding 4 must land before the server deploys, or it stops every Claude Code agent on an older binary. Finding 8 decides whether credentialed VM browsing survives a deploy.

VERDICT: BUILDABLE
