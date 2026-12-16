---
id: BC.6
title: "VM browser: supervisor, per-context proxy, browser egress token, sleep and saved state"
milestone: BC
size: L
status: done
depends_on: [BC.0, BC.2, BC.4]
branch: task/BC.6-browser-vm
lane: vm
executor: codex
---

Spec: `docs/v4/browser-control.md`, section "VM execution and sleep" in full, "Destination policy" (VM and private mode), and open items 4, 5, 13 (VM prompt text). Probe results in `docs/reviews/browser-probes.md` pick fallbacks only for probes marked `fail`. It wins over anything else, except these overrides:
- The browser token: `VmSession` re-mints and re-registers it when it finds none in memory (eviction mid-run). The egress registry holds more than one token hash per run. The token is bound to the actual HTTPS intercept: it is valid only on requests the container intercept routes to `SecretsOutbound`.
- Chromium gets `--force-webrtc-ip-handling-policy=disable_non_proxied_udp`, and the default browser context gets a proxy too (a deny-all listener), not only the per-conversation contexts.

Probe findings (BC.0): Chromium's own background traffic rode a conversation's proxy; disable it (`--disable-background-networking`, `--disable-component-update`, no sync, no field trials) and keep the default context on a deny-all proxy. A context cost about 144 MiB; size the context cap from that. The sandbox ran only with docker's seccomp filter off locally.

## Scope
- Image: `libnss3-tools`, `PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright` before `playwright install --with-deps chromium`, `chmod -R a+rX`, same variable in `INSTALL_ENV` in `vm-core.ts`, user `agentum-browser`, supervisor in `/opt/agentum-browser` (a bun-built bundle of a host around `packages/browser-engine`).
- Supervisor: launches Chromium as `agentum-browser` with sandbox on and `--remote-debugging-pipe`, verifies the sandbox, refuses to run without it. One context per conversation via `Target.createBrowserContext({proxyServer, proxyBypassList})`, downloads denied per context, service workers blocked, NSS trust of the egress CA at start and in `trustCa()`. Loopback forward proxy, one listener per context, resolving names and refusing private, loopback, link-local and metadata addresses, enforcing the hostname allowlist for subresources and WebSockets.
- Typed browser RPC alongside exec in `durableVm`, `VmSession` and `vm-core`; `VmContainer.exec` passes stdin; a fixed helper over a private Unix socket; chunked replies.
- Credentials: `requireToken` in `SecretsOutbound` when `browserLocation` is `vm`, re-registered on change; per-run browser token minted by `VmSession`; the engine's per-hop injection rules exactly as "When the engine adds it" says; setup failures fail instead of logging.
- Sleep: exports through `container.exec` directly, all contexts before the idle snapshot, writes via the browser-state service.
- The VM driver in its own file plus one line in `apps/web/src/server/browser/hosts.ts` (BC.1 made the registry and the stub file).

## Check
Unit tests for the proxy address filter, the token injection rules (every B4 case in "Credentials from the browser" as a unit case), `requireToken`, re-mint after eviction. If docker is available, build the image and run Chromium in it with two concurrent conversations and the conformance suite; otherwise record that as not run. `bun run check`, `bun run test`, `bun run build`.

## Log
- 17 Dec 2026: dispatched (Astra)
- 17 Dec 2026: Opus review clean. Merged 6f6eff01. Nits: shared workers not paused, 3fff::/20 missing, location change applied at next run start, credentialed-host internal-address pass not built (probe unverified).
