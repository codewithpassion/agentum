# Agentum shared tab extension

This Chrome extension lets an Agentum agent use one tab of your own Chrome,
signed in as you, after you grant it. The spec is the "Shared tab on a
machine" section of `docs/v4/browser-control.md`.

The extension talks to the `agentum` daemon on the same computer through
native messaging. The host name is `io.agentum.browser`. When an agent asks
for a tab, the extension shows the request on its badge and in its popup.
Someone answers the request in Agentum. You then switch to the tab and press
Grant. The extension attaches `chrome.debugger` to that tab and runs the
browser engine (`@repo/browser-engine`) on it until the grant ends.

A shared tab carries the permissions of the account signed in to it. The
popup says so.

## What it does and refuses

- It grants only a tab whose site is one of the request's origins.
- The agent's navigations stay inside those origins. If you navigate the tab
  to another site yourself, the grant ends.
- The grant also ends when you press Stop, when you cancel Chrome's
  debugging bar, when the tab closes or is replaced, and when Agentum ends it.
- `new_tab` and `close_tab` answer `unsupported`. A popup the page opens
  stays yours and is never attached.
- Approved library uploads use `DOM.setFileInputFiles`. The daemon keeps
  the staged file until the document changes or the grant ends so Chrome
  can read it when the form is submitted.
- `fill_secret` requires an approved, in-scope env secret and an HTTPS page
  on its allowed host list. Screenshots and recordings of that document
  are blocked once filling begins.
- Downloads are blocked in two places. Responses that would download, such as
  `content-disposition: attachment` or a type Chrome cannot show, fail at the
  Response stage. A click or Enter on an `a[download]` link is refused, and
  the agent gets `denied`. A download made by a page script without a request
  the tab can see is not caught.

## Build

```sh
bun run build        # from this folder, or `bun run build` at the repo root
```

The unpacked extension lands in `dist/`. `manifest.json` carries a fixed
`key`, so the extension ID is always `gjioimfkmckplcahlbjoapdpjjehbllb`. The
native host manifest that the `agentum` package installs allows only that ID.

## Load it in Chrome

1. Open `chrome://extensions`.
2. Turn on Developer mode.
3. Click "Load unpacked" and choose this folder's `dist/`.

Chrome 125 or later is needed, because the engine reaches iframes through
`chrome.debugger` child sessions.

Tests can't use branded Google Chrome. From Chrome 137, branded builds ignore
`--load-extension`. Automated tests use Chrome for Testing (the
Playwright-pinned build) with a throwaway profile, as
`scripts/probes/browser/extension.ts` does.

## Pair

Pairing happens once per Chrome profile.

1. Start the daemon with shared mode on (`--allow-browser=shared-tab` and an
   origin list).
2. Run `agentum browser-pair` on the same computer. It prints a one-time
   code that lasts 5 minutes.
3. Open the extension popup. It says this browser is not paired yet. Type
   the code and press Pair.

The extension keeps a random profile ID and a 32-byte key in
`chrome.storage.local`. The daemon keeps the other copy of the key. If the
daemon stops accepting the key, the popup asks you to pair again.

## Code

| File | What it does |
| --- | --- |
| `src/background.ts` | Service worker: native session, offers, badge, grants |
| `src/native-client.ts` | Handshake, session envelope, chunking, heartbeat, reconnect |
| `src/cdp-adapter.ts` | Turns `chrome.debugger` on one tab into the browser-level CDP transport the engine expects |
| `src/engine-host.ts` | Runs the engine for one grant and decides destinations |
| `src/download-guard.ts` | Download rules for responses and for `a[download]` input |
| `src/wire/` | Pure protocol code: messages, chunks, session sequence, HMAC, origins |
| `src/popup.ts`, `static/popup.html` | The popup |

A connection to the daemon starts with hello, challenge, then auth (or pair
with a code), and then carries session envelopes. Each body larger than 512 KiB is sent as chunks, and a
reassembled body may be at most 16 MiB. Both directions number their frames
from 1, and any gap or replay closes the session. The extension sends a
heartbeat every 5 seconds.

## Checks

`bun test` and `bun run typecheck` in this folder. The tests need no Chrome.
They cover chunking, the sequence checks, an HMAC test vector, the handshake,
the CDP adapter against a fake `chrome.debugger`, and the download rules.
