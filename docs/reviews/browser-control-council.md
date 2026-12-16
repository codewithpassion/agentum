# Council review of the browser control spec

Spec: `docs/v4/browser-control.md` at 963e045e. Three independent reviews, written without seeing each other:

* `browser-control-council-opus.md` (Opus 5.5): 4 blockers, 11 important, 15 minor
* `browser-control-council-astra.md` (GPT 6.3 Astra): 7 blockers, 8 important, 2 minor
* `browser-control-council-gemini.md` (Gemini 4 Neon): 8 blockers, 9 important, 4 minor

All three say the spec cannot be built as it stands. All three say the fixes are concrete.

## Where all three agree

1. **The VM browser has no egress identity of its own.** The outbound intercept works per host for the whole container and reads only request headers (`vm-session.ts:97-106`, `secrets-outbound-run.ts:120-159`). A tokenless request from a page, including a WebSocket, still gets the agent's credential when one run is live. `Fetch.requestPaused` has no initiator field, so "initiator origin equals credentialed origin" cannot be checked there. Fix: for a VM agent with the browser on, refuse every tokenless request to a credentialed host, and inject the token only on navigations the agent asked for.
2. **Restoring IndexedDB from an init script does not work.** The writes are async and race the site's own boot code, the script reruns on every load and overwrites fresh tokens, and non-JSON values break. The visited-origins list lives only in memory, so a second save cycle drops logins. Fix: restore one origin at a time through a hidden blank page at that origin before opening tabs, as Playwright does internally. Keep the origins list inside the encrypted blob.
3. **`fill_secret` skips the secret grant and site check.** `packages/services/src/secrets.ts:154-205` checks the agent's grant, run scope and `allowed_hosts`. The spec checks none, so one Always allow sends a secret to any page. Fix: reuse that check and require the field's frame origin to match `allowed_hosts`.
4. **Input-dependent approvals cannot make a run wait.** Runtimes ask before a call, by tool name only (`apps/agentum/src/approvals.rs:171-190`). Stateless `/mcp` cannot pause mid-call. Fix: return a fixed `approval_required` result with a request ID, and let the agent retry once the request is answered. Never replay the action automatically.
5. **Live View cannot be limited to one member or ended on hand back.** It is a bearer DevTools link with a fixed lifetime, and DevTools can read cookies. Fix: keep the link lifetime short, open it only through an Agentum page that checks the member, and accept that it cannot be revoked early. Or drop Live View and keep `fill_secret` for Browser Run logins.
6. **Network policy needs a component the spec does not name.** DNS checks "at connection time" need a local proxy on the VM and the machine. CDP interception cannot do it. On Browser Run, `page.route` misses redirect hops and popups, but Browser Run Guardrails restrict every request in a session to allowed hostnames. Fix: Guardrails on Browser Run (a change ends the live browser and restores into a new one), a small egress proxy in the VM and on the machine.

## Raised by two

* **Saving is not crash-safe** (Astra, Opus). A crash between the R2 put and the row update makes the hash check delete a good state. Fix: keep the previous version until the new one is confirmed, and on a hash mismatch fall back to it.
* **The keep-alive alarm cannot work as written** (Opus, Astra). The alarm's own save resets keep-alive. Fix: the Durable Object saves, then closes the browser itself.
* **Takeover requests are tied to machines** (Astra, Gemini). `takeoverComputer` and `createTakeoverService` hard-code `machineId` (`packages/services/src/requests.ts:602-614`, `packages/services/src/takeover.ts:29-140`), and `machine-runs.ts:191-214` rejects `kind: "takeover"`.
* **The private profile can come back after Forget** (Astra, Gemini). A machine that was offline relaunches it from disk. And the 24-hour sweep never fires while Chromium keeps writing to the folder (Opus).
* **The VM image installs Chromium under `/root`** (Astra, Gemini), which `agentum-browser` cannot read.
* **Capture expiry fights the library** (Astra, Gemini). Library versions keep old bytes, and `library_entries` has no expiry.
* **Browser settings can be changed through `agents.update`** around the owner check (Opus, Gemini).
* **The legacy tool names get new inputs in the table** while the spec also promises their current schemas (Opus, Astra, Gemini).

## Raised by one, worth keeping

* `wrangler.jsonc` declares Durable Objects with `exports`, which cannot coexist with a `migrations` entry (Gemini, confirmed at `apps/web/wrangler.jsonc:57-58`). Drop "with a migration entry".
* Shared-tab grants have no start: no request kind, no push to the extension, no link back to the grant epoch (Gemini).
* `chrome.debugger` cannot deny a download before bytes reach disk (Gemini).
* Under `RunAs::Current` a machine run's shell can read the profile and drive the browser display, so revision choice 4 holds only with `RunAs::AgentUser` (Opus).
* Nothing caps browsers per machine (Opus).
* A dialog decision can queue behind the action it must unblock (Astra). The one-in-flight rule needs an exception for `dialog`.
* `Paths::state("browser")` takes an instance name, not a subfolder (Gemini).

## Where they correct the first review

The first review's fixes introduced some of these blockers: `fill_secret` without a grant check, "own egress identity", the init-script restore, and accepting that Browser Run cannot police subresources. All three reviewers caught at least one of these.
