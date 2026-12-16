# BC.10 browser control end to end

Branch `task/BC.10-browser-e2e`, base 7fdaa632. Everything below ran on the build host (Ubuntu 24.04, docker, no Cloudflare deployment). Nothing was deployed.

## Scripts

| Script | What it runs |
| --- | --- |
| `scripts/e2e/browser-conformance.ts` | The engine conformance suite on every host this machine reaches: local pipe, Browser Run core, machine sidecar, VM supervisor in the VM image, and the extension e2e. `--only <host>` runs one. It prints `browser-run-live` as not run. |
| `scripts/e2e/browser-run-local.ts` | The saved-state login flow on the real Browser Run core, engine and encrypted state store, with a local Chromium standing in for the `BROWSER` binding. |
| `scripts/e2e/browser-vm.ts` | The same flow through the real VM supervisor in the VM image, driven as `vm-browser.ts` drives it (one `helper.js` per call, chunked replies). Needs docker and says so when it is missing. |
| `scripts/e2e/browser-extension.ts` | Finished in BC.8. This task only fixed its orphan check. |

The flow lives once in `scripts/e2e/browser/login-flow.ts`, and the fixture in `login-fixture.ts`. The fixture keeps its token in IndexedDB and rotates it twice, 700 ms apart. It accepts only the newest token and counts sign-ins and rejected tokens. The flow logs in with `fill_secret`, opens the app in a second tab, goes idle, resumes in a new run, and then requires the same tabs (path and current flag), the app accepted as `alice r2`, one sign-in and no rejected token.

## Conformance by host

| Host | Result | Notes |
| --- | --- | --- |
| Local pipe | pass | `--no-sandbox` on this host (tests only). |
| Browser Run core | pass | apps/web tests drive the core over a fake binding. |
| Machine sidecar | pass | The sidecar's pipe and file staging code in process, on a pinned Chromium with the daemon's flags plus `--no-sandbox`, over pipe fds 3 and 4. Both staged uploads were 0600. The Rust daemon and the compiled sidecar binary were not in this loop. The extension e2e runs the daemon for shared tab only. |
| VM launcher | pass | In the VM image with `seccomp=unconfined` and the Chromium sandbox on, through the BC.6 bridge: the real `launch`, `scopedTransport` and egress proxy, but not `supervisor.ts` dispatch. `browser-vm.ts` covers the supervisor. Both staged uploads were 0600 and owned by `agentum-browser`. |
| Extension | pass | Chrome for Testing. Case 6 (approvals routed to the granting member) is not run, because it needs a live deployment with members. `grants.test.ts` covers it. |
| Browser Run live | not run | Needs a deployed Worker (below). |

## End-to-end flow

| Host and flow | Result | Notes |
| --- | --- | --- |
| Browser Run, idle alarm (local stand-in) | pass, 11 of 11 runs | The run is released and the clock is moved past the idle deadline. The alarm then saves state version 4 and closes the session. The next run acquires a new session and restore reports `restored`. |
| VM, sleep | pass, 13 of 13 runs after the fix below | Before the fix it failed in about half the runs. Going idle releases, saves, sleeps the supervisor (no Chromium left) and replaces the container. The next run opens with the saved state. |
| Browser Run, idle alarm on staging | not run | Needs a deployed Worker and a public HTTPS fixture. |
| Browser Run, Live View takeover | not run | The local stand-in rejects `getLiveView` on purpose, so the core's takeover path was not driven here. A real check needs a Browser Run session on staging. |
| Real app path (`vite dev`, `/mcp`, dev login) | not run | Three things refuse it here: services refuse loopback and private hosts by name, the VM proxy refuses non-public addresses, and `wrangler dev` cannot hold the Browser Run Durable Object (BC.0). The two flow scripts call the same core and supervisor the app calls. |

## BC.9 nits closed

- Upload to a hidden file input. `browser_upload` accepts a ref to the input, to its label, to an element whose `aria-controls` names one file input, or to a `type=button` button in a form with exactly one file input. The label or button must pass the actionability checks, and the files go to the input. Conformance cases cover a `display:none` input behind a label and a `hidden` one behind an `aria-controls` button. They also check that a submit button is refused (ee2ca4c9).
- VM staged uploads. `stageUpload` creates the file with `wx` and mode 0600, chowns it to `agentum-browser` and removes it if the write fails. Both conformance runs assert mode and owner. The sidecar stages 0600 too (dab615c8, 256a82f1).
- Late-origin approvals. The controller now spends an approved origin per top-level navigation, redirect hops included, on every host. The Browser Run core passes its approvals to the engine and no longer allows them at its own destination check (96e08a86). Engine and core tests cover both.

## Findings

1. **Mitigated, cause not found, high: VM restores lost the browser in about half the runs.** In the conversation's fresh context, the service worker of a Chrome component extension crashed its renderer right after launch. The pages in that context went with it ("Render process gone"), and the engine lost control. The machine daemon and the local conformance launcher already passed `--disable-component-extensions-with-background-pages`, and the VM launcher did not. With the flag the VM flow passed 13 of 13 runs (6759628b). Chromium logged no termination reason, so the flag removes the worker that crashed here without explaining why its renderer died. I found this on docker. A Cloudflare container runs the same image and flags, so I expect the same there. See finding 5.
2. **Fixed, medium: a restore that lost the browser reported `partial`.** `restoreState` counted every failed step as trimmed. On a dead browser the VM supervisor answered `opened` with restore `partial`, and the first command then failed with `session_lost`. It now fails with `session_lost`. Both hosts already turn that into a lost open and keep the last checkpoint (4e5b00a1, with an engine test).
3. **Open, medium: shared tab silently off when the native host's socket path is too long.** The daemon logs "Shared tab disabled" and carries on when the Unix socket path exceeds `SUN_LEN`. The person then gets no shared tab and no error. It showed up here with a deep `--work` directory. The orchestrator passes a short path. The daemon should refuse at start, or pick a shorter path.
4. **Open, low: some upload buttons still cannot be targeted.** A JavaScript-only button with no `aria-controls` and no form tie to a file input gets `stale_ref`. The agent can still use the input's own ref when the snapshot shows it.
5. **Fixed, medium: a crash of any attached target lost the whole browser.** The controller treated `Inspector.targetCrashed` on any session as lost, including a service worker that is not a tab. A crashed worker or frame is now ignored, because it is gone and document policy is browser-wide. A crashed tab is closed and forgotten, and the other tabs keep working. If Chrome refuses to close it, the browser is lost as before, because a sad tab could otherwise be reloaded outside control. A crash event with no session, or a closed transport, still loses the browser. Checked with an engine test and by crashing one of three tabs with `Page.crash` on local Chromium.
6. **Carried from earlier tasks, not rechecked here:** the BC.0 popup `Fetch` gap on live Browser Run, shared workers, `3fff::/20` in the address filter, and the tombstone wiring noted in the BC.7 to BC.9 logs.

## Not run, and how to run it

- **Browser Run on staging (idle alarm and Live View takeover).** The controller deploys this branch with `bun run staging:deploy` from `apps/web`. The flow also needs a fixture on public HTTPS, because staging cannot reach `login.bc10.test`. Run `CERT=<fullchain> KEY=<key> PASSWORD=<secret> bun scripts/e2e/browser/login-fixture.ts` on a host with a real certificate. Then add that host to the agent's allowed hosts, store the password as an `env` secret `BC10_LOGIN` with that host in `allowedHosts`, and sign in with `bun run agent-login --env staging` from `apps/web`. No script drives these steps against a deployment yet, so the run is by hand:
  1. Ask the agent to log in with `fill_secret`, then open `/app` in a second tab.
  2. Wait more than 10 minutes, so the idle alarm closes the session.
  3. Send another message. Ask the agent to call `browser_capabilities` first, then list the tabs and the `/app` title. Restore status must be `restored`. The session's `keepAlive` is 20 minutes, so a session the alarm never closed would also show the same tabs. Only `restored` proves the alarm closed it and the restore worked. The fixture's `/state` must show 1 sign-in, 0 rejected tokens and newest 2.
  4. For the takeover, have the agent call `request_human_takeover` on `/login`. Log in through Live View, hand back, wait out the idle alarm and repeat step 3, including the `restored` check.
- **Durable Object hold across a 10-minute idle.** Run the commands in `docs/reviews/browser-probes.md`, "To finish the unverified rows". They deploy and then delete a probe Worker.
- **Machine sandbox with AppArmor.** Run `bun scripts/probes/browser/machine-sandbox.ts`, load the profile it prints with its two `sudo` commands, then run it again. This needs Dom's approval because it changes the host's AppArmor setup.
- **VM egress intercept and sandbox on a real container.** These need a deployed VM (`browser-probes.md`).
- **macOS native host.** Needs a Mac.

## Checks

`bun run check`, `bun run test`, `bun run build` and `cargo test` in `apps/agentum` run from the checkout root. Rust builds here need `CC=/usr/bin/cc` and `CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_LINKER=/usr/bin/cc`, because another `cc` comes first on the PATH. At a55c7acd all four pass, cargo with 295 tests and none failing, and the client bundle has no `drizzle`.
