# Review: browser control spec (docs/v4/browser-control.md, e1c99c13)

Reviewed 16 Dec 2026 against `main` at e1c99c13. The owner's decisions at the end of the spec are settled. Where the text conflicts with them, this review says "the text contradicts decision N" and fixes the text, not the decision.

Findings are ranked blocker, important, minor. Each has the spec section, the evidence, and a fix. Section 6 lists every citation checked. Items marked "probe" need a B1 measurement, because the docs alone do not settle them.

## 1. Blockers

### 1.1 Rust private mode is specified twice, and the two versions cannot both be built

Spec: "Computer transport and profile consent", private mode paragraph, against "Saved browser state", "Rust machine, private mode", and decision 3.

The private mode paragraph asks for "a fresh restricted user data directory", "an empty-profile option to display allocation", "Kill the process group and delete scratch on release" and "Defer persistent agent profiles". The saved-state section keeps a per-conversation profile at `state("browser")/<conversation id>/chromium-profile` and relies on Chromium's own session restore. The first version contradicts decision 3.

The second version also does not work as written:

- The browser lives on the run display, and the relay releases that display when the run ends. `RunDesktop::release` kills every browser on the profile first (`apps/agentum/src/desktop/runs.rs:56-63`). So the conversation's Chromium dies at the end of every run, not after 24 hours.
- A killed Chromium keeps only what it already flushed. It drops session cookies, which carry many logins, unless the profile restores the last session. It also does not reopen tabs without `--restore-last-session` or the "continue where you left off" preference.
- Two runs of one conversation never overlap (one live run per session, `docs/v4/parallel-runs.md:327`), so the profile lock is safe. The spec should still say so.

Fix: delete the fresh-profile, empty-allocation and "defer persistent profiles" sentences. In their place, specify the following:

- Launch Chromium with `--user-data-dir` set to the conversation folder.
- Set `session.restore_on_startup = 1` in that profile's Preferences, so session cookies and tabs are saved.
- At run end, close the browser with CDP `Browser.close` and wait up to 5 seconds before the process-group kill.
- Keep base-profile copying out of this folder, since `runs.rs:144-156` copies the base logins only into the display folder.
- Add a Rust test that kills a run, starts a new one and finds a session cookie and two tabs again.

### 1.2 Browser Run save and restore cannot work as written

Spec: "Saved browser state", "When it saves and restores".

There are four problems:

- **Restore target.** The spec restores with `newContext({ storageState })`. The driver reaches its page only through `browser.contexts()[0]` of a persistent session, and the file warns that other contexts are unreachable after a reconnect (`apps/web/src/server/browser-run.ts:22-26,47-50`). A restored second context may vanish on the next call. Probe this. If it fails, restore into the default context with `addCookies`, plus an init script or per-origin page for localStorage and IndexedDB.
- **No trailing save.** The spec saves "at most once per 30 seconds". The normal way a Browser Run session dies is keep-alive expiry, 150 seconds after the last call (`packages/services/src/browser/rules.ts:13-20`). Nothing of ours runs at that moment. A login made in the last 30 seconds before a break is the state most likely to be lost. "A crash loses at most 30 seconds" is wrong for the common case. Fix: give the per-conversation Durable Object (see 1.5) an alarm that writes a dirty state before keep-alive ends. The other option is to save on every write, and skip a save when the state hash has not changed.
- **Origin coverage.** Playwright builds `storageState` localStorage and IndexedDB from the origins its context has seen. A fresh `connect` per call starts with no history. Origins visited in earlier calls, but not open now, may be missing from the export. Probe this.
- **Size.** The cap is applied after `storageState({ indexedDB: true })` returns. A Gmail-class origin keeps hundreds of MB in IndexedDB, and the whole export arrives in a 128 MB Worker before any trim. Fix: export cookies and localStorage first. Then fetch IndexedDB per origin with a byte budget, and skip any origin that would pass the cap.

### 1.3 VM browser credentials can be fired by any page, and the token leaks on redirects

Spec: "VM execution and sleep", third paragraph.

The platform adds an agent's credentials to HTTPS requests for granted hosts (`apps/web/src/server/linux-vm/vm-tools.ts:36`). A request without a token is still booked to the run when the agent has exactly one live run (`apps/web/src/server/secrets-outbound-run.ts:111-118,150`). So a hostile page in the VM browser can send `fetch("https://api.<credentialed host>/...", { method: "POST" })` as a simple request, with no preflight. The platform then adds the agent's secret. That is cross-site request forgery with platform credentials, and it needs no ask-before because the agent made no tool call. The spec's "including subresources" makes it worse.

The injection mechanism also leaks. Playwright documents that headers set in `route.continue({ headers })` apply to every redirect hop. A credentialed host that redirects to a third party then receives `X-Agentum-Egress-Token`, because only intercepted hosts strip it. "Recompute on every redirect" cannot be done with `route.continue`.

Fix:

- Inject the token only on top-level navigations and on requests whose initiator origin equals the credentialed origin.
- For VM browser processes, refuse tokenless requests to credentialed hosts, even with one live run. Give the supervisor its own egress identity so the one-run rule does not apply to it.
- Use CDP `Fetch.requestPaused` per hop, or stop following redirects automatically, and add the header per hop.
- Add a B4 test: a hostile fixture page posts to a credentialed fixture host and must be refused. A credentialed host that redirects to a decoy must not send the token to the decoy.

### 1.4 Nothing can log in on Browser Run or the VM

Spec: "Policy, data and approvals" (data access), "Human handoff", "Saved browser state", decision 3.

These three rules together make the saved-login feature, and the spec's own end-to-end test, impossible on two of the three backends:

- "Block sensitive fields and require human entry" stops the agent from typing a password.
- "For headless VM and Browser Run, advertise no interactive takeover" stops a person from typing it.
- "Do not transfer cookies" rules out importing a login.

The test "log in to a fixture site, let Browser Run expire" has no way to log in. The takeover tool is also registered only for computers that report a desktop (`apps/web/src/server/pi-run-computer.ts:1-6`).

Fix: pick a login path for each backend and write it down. Browser Run now has Live View for human intervention, per the Cloudflare changelog of 15 Apr 2026. Specify takeover through an authenticated Live View link that only the requesting member can open. For the VM, either add the deferred Xvfb stream or allow typing from a workspace secret into a password field. Use a fixed `fill_secret(ref, secretName)` operation that never returns the value. Without this, decision 3 delivers only logins that need no password.

### 1.5 Run-scoped text left over after decision 3

Spec: "One service and three drivers" 4-5, "Tool contract", "VM execution and sleep", "Computer transport and profile consent", against decisions 1 and 3.

Each item below contradicts decision 3, which keys browser state by conversation, or decision 1, which bans staged release. Together they block a builder.

| Text | Problem | Fix |
| --- | --- | --- |
| "Browser Run should use a per-run Durable Object" | The live browser outlives the run | Name the object by `workspace:agent:conversation:backend` |
| "Limit each run to eight tabs" | Tabs persist across runs | Eight tabs per conversation browser |
| close_tab: "Only tabs the run created can close" | Run 2 cannot close run 1's tabs, so the eight-tab limit locks up | Any run of the conversation can close tabs that browser opened. Never close tabs it did not open (shared mode). |
| VM: "one ... headless Chromium process per run", "separate temporary profile" | The run's `TMPDIR` is removed when the run ends (`apps/web/src/server/linux-vm/vm-port.ts:17-23`), which kills the browser and its profile | Put the profile under `/workspace/browser/<conversation>`: outside home so snapshots skip it, and outside run tmp. Delete it on `browser_end` and on sleep. |
| "Limit to two browsers per VM initially" | Agents run up to 20 live runs (parallel runs), so most conversations get `busy` | Size the limit from measured memory, or give each VM one browser process with a context per conversation |
| Shared tab: "grants access for one run" (Decision, and "lasts for the run") | Other text says every run of the conversation sees the same tabs | Say a shared-tab grant is per run and is never part of the conversation's tabs |
| "Keep the current five tools usable through the legacy adapter during rollout" and "during migration" | Decision 1 has no rollout | Make the legacy wrappers permanent, or name the build phase that removes them |
| "Refs bind to run, generation, tab..." | Correct, but it never says a new run must snapshot again | State that refs do not survive a run boundary |

## 2. Important

### 2.1 Ask-before cannot express what the spec asks for

Spec: "Policy, data and approvals", ask before.

Run gates ask by tool key, such as `harbourmaster/browser_click`. The key list comes from `askKeysOf` (`packages/services/src/requests/ask-keys.ts:83-93`, `packages/services/src/requests.ts:562-565`). "New destinations", "accepting dialogs" and "captures" depend on input, so no key can express them. Problems:

- The service cannot "reject missing approvals". An approval lives in `run_requests` under a tool key, with no tab, ref, origin or input digest. That needs a new approval record and a lookup on every call.
- "Require the actual profile owner's local confirmation" conflicts with the rule that any member may answer a request (`CLAUDE.md:100`). It also conflicts with "A grant covers reads and writes from the start" in shared mode. Say which one wins for each operation.
- Asking by default for click, fill and screenshot changes existing Browser Run agents, which run unattended today. "Keep Browser Run as the default for existing agents" suggests no change in behaviour. Either limit the default asks to the new operations, or say plainly that existing agents start asking.
- `set_agent_ask_before` is an MCP tool open to OAuth write clients and write API keys (`packages/mcp/src/tools/agent-management.ts:85-103`, `packages/services/src/admin-access.ts:61-76`). It can switch browser asks off. That contradicts "No MCP tool can pair, grant, widen or approve access". Refuse browser keys there unless the caller is on a browser session.

Fix: define one ask key per tool. Do input-aware checks ("new destination", "dialog accept") in the service, and have them open a request through the existing request flow. Add `browserAsksByDefault` beside `desktopAsksByDefault` (`ask-keys.ts:48-81`), plus labels in `BUILTIN_ACTIONS` and `PLATFORM_TOOL_LABELS` (`packages/services/src/agent-profile/ask-before.ts:16-86`).

### 2.2 The tool list cannot follow grants made during a run

Spec: "One service and three drivers" 1.

"Filter by ... driver version and owner grant" assumes the MCP tool list can change. Runtimes read `tools/list` at session start, and several ignore `listChanged`. A shared-tab grant made during a run would never show up. Fix: always list the full tool set for a run that has a browser. Answer `unsupported` or `denied` at execution, and report the live set through `browser_capabilities`.

### 2.3 "Logins never reach the model" is false as written

Spec: "Saved browser state", first paragraph.

Several paths contradict it:

- `browser_evaluate` can read `document.cookie` and storage tokens. The spec itself says "Evaluation can read page secrets".
- In the VM, every run is root and can read the live profile (decision 4 accepts this).
- On a machine, commands run as the daemon's user by default (`RunAs::Current`, `apps/agentum/src/instance.rs:13-17`), so `computer_exec` can read the profile folder.
- The private Chromium runs on the run display. There, `desktop_screenshot`, `desktop_input` and `desktop_act` drive it and skip browser policy, refs and ask-before (routing in `apps/web/src/server/computer-relay-core.ts:600-629`).

Fix: replace the sentence with the real boundary. "The platform never puts saved state in events, logs, the library or tool results. An agent with evaluate, a shell or desktop input on the same host can still reach live session secrets." Then decide whether desktop ops are refused on a display that holds a private browser.

### 2.4 Saved logins are open to anyone who can message the conversation

Spec: "Saved browser state", decision 3.

A login a person makes stays in the conversation's browser for 24 hours. Any member who can post in that conversation, and any trigger or routine that lands there, then drives the site as that person. Nothing in the spec records whose login it is. Fix:

- Store the user who supplied the login (the takeover principal) on `browser_states`.
- Restore only for runs on behalf of that user, or show a one-time "use <person>'s login" request in Needs you.
- Refuse restore for peer runs and unattended runs, as personal tabs already are.

### 2.5 Deleting the row does not destroy the data key for 24 hours

Spec: "Saved browser state", "Encryption" and "Lifetime".

The crypto-shredding claim fails in several ways:

- D1 keeps point-in-time history (Time Travel) for days after a delete, and `wrangler d1 export` backups hold the wrapped key. So "Deleting the row destroys the data key" holds only once Time Travel has expired. Fix: state the real window, or keep wrapped keys in a Durable Object's storage, which has no Time Travel, and delete them there.
- "A decrypt failure or a hash mismatch deletes the row" would also delete on a transient R2 read error. Delete only on an authentication failure.
- If the R2 put succeeds and the D1 write fails, the object is orphaned. No row points at it, so the sweep never finds it. Fix: write the row first with a `pending` version, or sweep the `browser-state/` prefix by `uploaded` time.
- The wrapped data key's binding (`field: "data_key"`) leaves out the version. Use `field: "data_key:<version>"` so a wrapped key and a blob of different versions cannot be paired.
- Rotation: nothing re-wraps data keys today (`packages/services/src/crypto.ts:12-15`). With a 24-hour lifetime, the honest rule is "keep `SECRETS_KEY_PREVIOUS` for 24 hours after a rotation". Say that instead of "re-wraps".

### 2.6 The 24-hour sweep and the delete triggers point at things that do not exist

Spec: "Saved browser state", "Lifetime", decision 5.

- Crons run only in production. Staging sets `"crons": []` (`apps/web/wrangler.jsonc:81-83,146`), so states never expire on staging or previews. Fix: also expire on read (refuse rows past `expires_at`), and say staging relies on that.
- "Deleting the conversation" has no operation behind it. Sessions are archived, not deleted (`packages/services/src/sessions.ts:1062-1077`). Hook archive instead, or add the delete.
- The new job must be registered through the tick lanes (`apps/web/src/server/tick/registry.ts:1-4`, `tick/jobs.ts`).
- Decision 5's 24-hour expiry for screenshots and GIFs has no mechanism. Screenshots go into the task library for good (`packages/services/src/browser/service.ts:243-248`), and library entries have no expiry column (`packages/db/src/schema/library.ts`). Add an expiry column or a dedicated prefix, a sweep, and the "keep" control.

### 2.7 Shared tab: user identity, message size and distribution

Spec: "Computer transport and profile consent", signed-in mode.

- Chrome starts the native messaging host as the user who runs Chrome. The daemon can run as an agent user or a system service (`apps/agentum/src/instance.rs:13-17,299-302`). A "user-only local socket" with an "OS peer identity" check then has two users at each end. Decision 2 implies same-user. Say that shared-tab mode requires `RunAs::Current` under the person's own login, and that the peer check compares against that uid.
- Chrome caps a message from the native host to the extension at 1 MB. A screenshot of up to 2 MiB, a 5 MiB GIF and large snapshots need chunking in both directions, not only across the relay.
- Distribution is missing. A pinned extension ID means a Chrome Web Store listing, where the `debugger` permission draws extra review, or an enterprise policy install. Host manifests differ by OS and by browser (Chrome, Chromium, Brave). Add this to B1 and B6.
- Uploads through `chrome.debugger` depend on `DOM.setFileInputFiles`, which Chrome may allow only when the extension has "Allow access to file URLs" turned on. Probe this in B1, or upload through a `DataTransfer` built in the page.

### 2.8 Browser Run cannot meet the destination policy, so the default backend would be switched off

Spec: "Policy, data and approvals", destination policy. Tool contract, navigate.

- "Check DNS results at connection time and every redirect" and "a controlled network boundary" cannot be done on Browser Run. The rules file says a Worker does not resolve DNS and does not follow redirects (`packages/services/src/browser/rules.ts:69-77`). "Verify Browser Run can meet the requested policy before enabling it" would then disable the default backend. Fix: give Browser Run its own policy level, with origin checks at dispatch and `page.route` checks on top-level navigations. State what it cannot enforce.
- navigate becomes "absolute HTTPS", with HTTP only by policy. Today's tool accepts http (`packages/mcp/src/tools/browser.ts:18-23`) and the service allows it (`rules.ts:100-105`). That breaks the legacy calls the spec promises to keep. Keep http for the legacy wrapper, or record the change as intended.

### 2.9 The tool set lacks basic actions that Claude in Chrome has

Spec: "Tool contract".

There is no key press (Enter, Escape, Tab, arrows), no scroll, no hover, no back or forward, and no wait-for. "type" explicitly allows no shortcuts. Coordinate clicks are forbidden. Many sites submit on Enter, close menus on Escape, show menus on hover, or load content on scroll. Fix: add `browser_press` (a fixed key list), `browser_scroll` (a ref, or the page by a bounded amount), `browser_hover`, `browser_history` (back or forward), and `browser_wait` (load state, or a ref appearing, capped at 15 seconds). Give each an ask category.

### 2.10 Dialogs: the current-code claim is wrong, and the design needs a held connection

Spec: "What changes" (Lifetime row), "Events and media".

"This would hang on a modal" is mostly wrong. With no `dialog` listener, Playwright dismisses every dialog automatically. Today's code therefore dismisses confirms silently, which is a real problem of its own. It hangs only when a dialog opens between calls, while no client is connected.

The new `dialog_pending` design registers a listener. Once a listener exists, Playwright documents that the page freezes until the dialog is handled, and every later call blocks. That works only while one connection holds the page across tool calls, as the per-conversation Durable Object would. Fix: correct the claim. State that `dialog_pending` needs the held connection on Browser Run. Without that connection, the driver should dismiss the dialog and report `dismissed_dialog`.

### 2.11 Chromium in the VM may not trust the egress CA

Spec: "VM execution and sleep".

The VM trusts the intercept CA through `update-ca-certificates` and `NODE_EXTRA_CA_CERTS` (`apps/web/src/server/linux-vm/vm-core.ts:99-107,637`). Chromium on Linux takes local trust anchors from the NSS database, not `/etc/ssl/certs`. Every intercepted host (`apps/web/src/server/linux-vm/vm-session.ts:103`) would then fail TLS in the browser. Fix: have the supervisor run `certutil` to add the CA to each profile's NSS database. Add a B4 check that the browser loads an intercepted host.

### 2.12 VM export transport and the sleep hook

Spec: "VM execution and sleep", "When it saves and restores".

- Commands in the VM return output up to a cap (`vm-core.ts:643-644`). An 8 MiB state sent "over the browser RPC" through the exec channel has to fit under that cap or come in chunks. Specify chunks.
- The alarm runs every 30 seconds while the VM is awake (`vm-core.ts:29,967-981`). That is the natural place to pull dirty states, and it gives the VM the trailing save that 1.2 asks for. The container also has its own inactivity timeout (`vm-core.ts:337,522`), which can kill it without the hook running. Call that a crash with at most one alarm interval lost.
- `VmSession` must reach D1, R2 and `SECRETS_KEY` to write states. Say which service the object composes. Keep the encryption in `packages/services`, not in the object.

### 2.13 Missing build pieces

These do not appear in the spec, and a builder will hit them:

- **Durable Object wiring.** The per-conversation Browser Run object is a new class. It needs an entry in `exports` and a binding in all three places: top level, `env.staging` and `env.staging.previews` (`apps/web/wrangler.jsonc:8-22,66-80,150-160`, the previews block near line 263).
- **Schema.**
  - Add the `browser_states` table and change `browser_sessions` to a conversation key, then run `bun run generate` and commit `migrations/meta`.
  - `docs/v4/parallel-runs.md:446-453` warns that a foreign key to `sessions` from `agents.ts` is a circular import, so move the table.
  - Insert parents before children.
  - Reconcile that section's plan (serial agents keep a per-agent row) with this spec, or mark it superseded.
- **Runtime config and UI.**
  - The switch writes only `runtimeConfig.browser = false` (`apps/web/src/components/agent/profile/profile-logic.ts:168-183`), so define the location and mode fields and their validation.
  - The UI needs a location picker, a "Forget browser" control on the conversation, a capability display, and grant and approval items in Needs you through `desk.railSources`.
  - If any of these is a new page, it goes in `rail/find-registry.ts`.
- **Assistant exclusion.** `ASSISTANT_EXCLUDED_TOOLS` lists the five tools by name (`packages/mcp/src/assistant.ts:7-32`). Generate it from the same registry, or every new `browser_*` name must be added there.
- **Packaging.** The container image needs the supervisor and a rebuild. The Rust packaging needs the native host binary and its manifests. The extension needs its own build, tests and release, with a home in the repository.
- **Operation IDs.** "Deduplicate operation IDs" has no source. MCP tool calls carry no ID the service sees. Say who mints them, for example the port for each call.
- **Interop and end-to-end scripts.** None are named for the extension or the VM supervisor.

## 3. Minor

- **Private mode executable.** "a pinned executable" is not named. Ubuntu's `chromium` is a snap, and snaps restrict inherited pipe file descriptors. Ubuntu 24.04 restricts unprivileged user namespaces for unconfined binaries, which breaks the sandbox of a downloaded Chromium. Name the binary and reuse the sandbox self-test (`apps/agentum/src/desktop.rs:454-476`).
- **VM sandbox.** The VM image runs commands as root (`Dockerfile`, `vm-tools.ts:36`). Chromium refuses its sandbox as root, so "sandboxed, unprivileged" needs a dedicated non-root user in the image. Say so instead of only "probe".
- **Takeover tool scope.** `request_human_takeover` exists only for cloud and managed runtimes (`packages/protocol/src/requests.ts:227-240`). Say what a machine-runtime (Claude Code) agent does.
- **Legacy limits.** The MCP tool allows 4,000-character selectors and 500,000-character values (`packages/mcp/src/tools/browser.ts:16,75`), while the service caps them at 500 and 10,000 (`rules.ts:9-11`). Pick one before freezing the "legacy schemas".
- **Worker CPU for GIF.** Encoding 30 frames at 800 pixels in a Worker takes seconds of CPU. Check the `cpu_ms` limit, since `wrangler.jsonc` sets none.
- **Browser Run quota.** The account default is 200 concurrent browsers (Cloudflare changelog, 20 Aug 2026). With conversation-lived browsers and Durable Objects held open, plan for this limit and return `busy` on quota errors.
- **Keep-alive comment.** The `rules.ts:13-19` comment says 10 to 600 seconds. Browser Run now allows keep-alive up to 20 minutes. Lengthening keep-alive would cut how often state is restored.
- **Probe fallback.** B1 says "Prove ... feasibility before promising parity", and point 5 says "Disable features ... when the probe fails". Decision 1 wants the full set everywhere. State the fallback per feature, for example "no `gif` on Browser Run if the held connection fails", so a failed probe has a known answer.
- **Separate bucket.** The `browser-state/` prefix shares the `FILES` bucket with the library. A separate R2 binding would make "never served" structural instead of a test. It costs three wrangler entries. Weigh the two.

## 4. Contradictions summary

| Spec text | Conflicts with |
| --- | --- |
| Fresh profile, delete on release, defer persistent profiles (private mode) | Saved state, Rust private mode; decision 3 (1.1) |
| Per-run Durable Object, tabs per run, close only run-created tabs, Chromium per run in the VM | Decision 3 (1.5) |
| "during rollout", "during migration", "initially" | Decision 1 (1.5, 3) |
| "Never set ... expose the token to JavaScript ... the origin" | `route.continue` header carry-over (1.3) |
| No takeover, no cookie transfer, human entry for sensitive fields | Decision 3's logins, and the E2E test (1.4) |
| "logins never reach the model" | Evaluate, root VM, same-user shell, desktop ops (2.3) |
| Owner's local confirmation per action | "grant covers reads and writes from the start", any member answers (2.1) |
| "No MCP tool can ... widen" | `set_agent_ask_before` over OAuth and API keys (2.1) |
| HTTPS-only navigate | Legacy wrappers kept as they are (2.8) |
| "Verify Browser Run can meet the requested policy" | Browser Run as the default (2.8) |

## 5. Security gaps in the saved-state design (index)

1.3 (cross-site request forgery with VM credentials, token on redirects), 2.3 (the real secrecy boundary), 2.4 (whose login), 2.5 (deletion window, transient delete, orphans, version binding, rotation), 2.6 (no sweep on staging, no expiry for captures), 1.2 (size before trim).

## 6. Citation check

Every file and line range the spec cites was opened. "OK" means the text matches.

| Citation | Result |
| --- | --- |
| `browser-switch.tsx:9-47` | OK |
| `mcp/ports.ts:192-204,395-401` | OK |
| `packages/mcp/src/tools/browser.ts:25-103` | OK |
| `packages/mcp/src/assistant.ts:27-31` | Wrong meaning. The lines are in `ASSISTANT_EXCLUDED_TOOLS` (`:7-32`): the assistant never offers these tools |
| `packages/mcp/src/ports.ts:680-695` | OK |
| `browser-ports.ts:17-71` | OK |
| `browser/types.ts:3-20` | OK |
| `compose.ts:939-945,1701` | OK |
| `browser-run.ts:42-77,106-126` | OK |
| `browser-run.ts:157-203` | Slightly short. The PDF export runs to line 208 |
| `snapshot.ts:32-34` | OK |
| `service.ts:58-83,98-122,187-192` | OK |
| `rules.ts:13-27` | OK (`KEEP_ALIVE_MS` at line 20, margin at line 27) |
| `service.ts:36-41,84-97,161-183` | Lines OK. The "would hang on a modal" conclusion is mostly wrong (2.10) |
| `desktop.rs:419-453,481-491` | OK |
| `runs.rs:21-58,144-160`, `profile.rs:1-35` | OK |
| `apps.rs:120-148,215-220` | OK |
| `Dockerfile:25-28` | Off by two. The install is lines 22-30 |
| `vm-tools.ts:36,57` | OK |
| `durable-vm.ts:14-38` | OK (the stub ends at 40) |
| `protocol/computer.ts:39-61,434-478` | OK |
| `computer-relay-core.ts:598-629,651-678,851-887` | OK |
| `computer.rs:25-41,197-242,318-344` | OK |
| `secrets-outbound-run.ts:11-14,92-108,112-149` | OK. It also shows tokenless booking (1.3) |
| `vm-core.ts:510-534` | OK |
| `vm-port.ts:7-15`, `vm-core.ts:949-979` | OK |
| `rules.ts:78-128` | OK |
| `ask-before.ts:15-65,67-86` | OK |
| `ask-keys.ts:48-93` | OK |
| `requests.ts:228-240` | OK |
| `pi-run-computer.ts:1-29` | OK |
| `desktop-screen.tsx:410-436` | OK |
| `protocol/computer.ts:635-666` | Mixed. Lines 635-641 are failure reasons, and 660-666 is the relay principal. Usable but imprecise |
| `@cloudflare/playwright/types/types.d.ts:9298` | OK (`indexedDB?: boolean`, package 1.3.5). Citing `node_modules` is fragile, so cite the package version instead |
| `agents.ts:93-102`, `:98` | OK |
| `crypto.ts:1-18` | OK |
| `wrangler.jsonc:126`, `:83` | OK. Line 81-82 adds that crons run only in production (2.6) |
| `server.ts:218` | OK |
| `instance.rs:296` | OK |
| `CLAUDE.md:23-35,49-78,112-121,118-121,100-101,9-11` | The lines match today. Lines 23-35 are the D1 rules, not the services rules, which run to line 80. CLAUDE.md changes often, so cite section names |
| Chrome 136 remote-debugging change | OK. Chrome 136 ignores the debugging switches for the default data directory |
