---
id: BC.2
title: "Browser engine core over raw CDP and the conformance suite"
milestone: BC
size: L
status: done
depends_on: [BC.1]
branch: task/BC.2-browser-engine-core
lane: engine
executor: codex
---

Spec: `docs/v4/browser-control.md`, sections "One service, one engine, four hosts" (items 2, 3, 6, 7), "Tool contract" (Refs, Dialogs, Events and media, Result caps, Legacy names), "Destination policy" ("Every host"), and "Saved browser state" (Format, Export and restore). It wins over anything else, except the overrides below.

- Probe override (BC.0, `docs/reviews/browser-probes.md`): on Browser Run (Chrome 159) a popup's first request leaves before a `Fetch` enabled on the popup's own session applies. Enable `Fetch` with the policy patterns on the browser-wide connection so it pauses requests of every target, and keep per-target handling for everything else. Verify on the pinned local Chromium too.

## Scope
Fill `packages/browser-engine` (skeleton from BC.1). It imports only `@repo/protocol` and its own files; no Playwright library at runtime.

- Controller: `Target.setAutoAttach {autoAttach, waitForDebuggerOnStart: true, flatten: true}` on the browser and, recursively, on every child session (override, open item 3); install `Fetch`, `Page`, `Runtime` on each new target before `Runtime.runIfWaitingForDebugger`. Detect document changes without network traffic (`Page.frameNavigated`, `Page.navigatedWithinDocument`, lifecycle events). Lost control marks the engine uncontrolled.
- Tabs (at most 8, current-tab rule), `navigate`, `new_tab`, `close_tab`, `tabs`, legacy `snapshot` text format and the `ax` format with refs bound to run, generation, tab, frame, document, revision and backend node ID; `find`; `click`, `type`, `fill` by ref or CSS selector with the actionability checks and `stale_ref`; `screenshot` (viewport PNG up to 2 MiB). Bounded queue of 8, one in-flight op, `dialog` bypasses the queue.
- Dialog handling as "Dialogs" says, including `dismissed_dialog` at idle.
- Event buffers for console and network (200 entries, 64 KiB per feed per tab), subscribed before navigation.
- Destination policy hook: every top-level document request, redirect hop and popup is paused in `Fetch.requestPaused` and checked through an injected `policy(origin, kind)` callback before it leaves; downloads denied. Visited origins reported with each result.
- Storage export and restore in Playwright's storage state format with a port of its IndexedDB serializer: hidden page per origin answered locally via `Fetch.fulfillRequest`, isolated world, cursor reads, 1 MiB record skip, 8 MiB cap ordering, `trimmed` count; restore all origins before reopening tabs.
- Conformance suite `packages/browser-engine/conformance/` with fixture pages served locally, run against a local Chromium launched with `--remote-debugging-pipe` (Playwright's downloaded binary is fine as the binary). The same suite takes any transport so later tasks run it on the other hosts.

## Check
`bun test` in `packages/browser-engine` passes, with unit tests for ref binding, selector refusal, queue limits, cap ordering, IndexedDB typed values round-trip, and the conformance suite on local Chromium: legacy flows, a popup paused before its first request, a two-tab form, a dialog during a click, an iframe child target controlled before it loads, export then restore of cookies, localStorage and an IndexedDB login into a fresh browser. `bun run check` passes.

## Log
- 16 Dec 2026: dispatched
- 17 Dec 2026: Opus review, 6 must-fix fixed with tests. Merged 41b55670. Nits: any timeout ends control; renderer crash ends whole browser; shadow DOM hit test gives stale_ref.
