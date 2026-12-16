// The service worker: keeps the native messaging session, shows offers on
// the badge and in the popup, and runs the engine on a granted tab.
import type { ChromeApi } from "./chrome-api.ts";
import { failure, SharedTabHost } from "./engine-host.ts";
import { HOST_NAME, NativeClient } from "./native-client.ts";
import {
  CHANGED,
  type PopupReply,
  type PopupRequest,
  type StateView,
} from "./view.ts";
import { randomHex } from "./wire/hex.ts";
import type {
  DaemonBody,
  GrantEndReason,
  Offer,
  WireCommand,
} from "./wire/messages.ts";
import {
  grantOrigins,
  originOf,
  pendingOffers,
  urlAllowed,
} from "./wire/origins.ts";

declare const chrome: ChromeApi;

interface Grant {
  epoch: number;
  host: SharedTabHost;
  offer: Offer;
  origin: string;
  tabId: number;
}

let offers: Offer[] = [];
let grant: Grant | undefined;
let granting = false;
let expiryTimer: ReturnType<typeof setTimeout> | undefined;

const client = new NativeClient({
  connect: () => chrome.runtime.connectNative(HOST_NAME),
  forgetKey: () => chrome.storage.local.set({ key: null }),
  async identity() {
    const stored = await chrome.storage.local.get(["key", "profile"]);
    let profile = typeof stored.profile === "string" ? stored.profile : "";
    if (profile.length !== 32) {
      profile = randomHex(32);
      await chrome.storage.local.set({ profile });
    }
    const key = typeof stored.key === "string" ? stored.key : undefined;
    return key ? { key, profile } : { profile };
  },
  lastError: () => chrome.runtime.lastError?.message,
  onBody: (body) => {
    handle(body).catch(() => undefined);
  },
  onStatus: (status) => {
    if (status.state !== "ready") {
      offers = [];
      // The daemon ends the grant when the session goes; nothing to tell it.
      endGrant(undefined).catch(() => undefined);
    }
    changed();
  },
  saveKey: (key) => chrome.storage.local.set({ key }),
});

function changed() {
  const now = Date.now();
  const pending = pendingOffers(offers, now, grant?.epoch);
  chrome.action
    .setBadgeText({ text: pending.length > 0 ? String(pending.length) : "" })
    .catch(() => undefined);
  clearTimeout(expiryTimer);
  const next = Math.min(...pending.map((offer) => offer.expiresMs));
  if (Number.isFinite(next)) {
    expiryTimer = setTimeout(changed, Math.max(next - now, 0) + 50);
  }
  chrome.runtime.sendMessage({ type: CHANGED }).catch(() => undefined);
}

function view(): StateView {
  const now = Date.now();
  return {
    grant: grant
      ? {
          origin: grant.origin,
          pairingCode: grant.offer.pairingCode,
          requestId: grant.offer.requestId,
          tabId: grant.tabId,
        }
      : null,
    offers: pendingOffers(offers, now, grant?.epoch).map((offer) => ({
      expiresMs: offer.expiresMs,
      origins: offer.origins,
      pairingCode: offer.pairingCode,
      ready: offer.ready,
      reason: offer.reason,
      requestId: offer.requestId,
    })),
    status: client.status,
  };
}

/** Ends the grant once. A reason means the extension ended it and tells the daemon. */
async function endGrant(reason: GrantEndReason | undefined) {
  const ending = grant;
  if (!ending) {
    return;
  }
  grant = undefined;
  if (reason) {
    client.send({ epoch: ending.epoch, reason, type: "grant_ended" });
  }
  changed();
  await ending.host.stop();
}

async function runCommand(
  id: string,
  epoch: number,
  command: WireCommand
): Promise<void> {
  const current = grant;
  let result: Awaited<ReturnType<SharedTabHost["execute"]>>;
  if (!current || current.epoch !== epoch) {
    result = { new_origins: [], outcome: failure("session_lost") };
  } else {
    try {
      result = await current.host.execute(command);
    } catch {
      result = { new_origins: [], outcome: failure("outcome_unknown") };
    }
  }
  if (current !== grant) {
    return; // The daemon has already failed this grant's pending calls.
  }
  client.send({ id, result, type: "result" });
}

async function handle(body: DaemonBody) {
  switch (body.type) {
    case "offers":
      ({ offers } = body);
      changed();
      return;
    case "command":
      await runCommand(body.id, body.epoch, body.command);
      return;
    case "grant_state":
      if (body.state === "ended" && grant?.epoch === body.epoch) {
        await endGrant(undefined);
      }
      return;
    case "end_grant":
      if (grant?.epoch === body.epoch) {
        await endGrant(undefined);
      }
      return;
    default:
      return;
  }
}

async function startGrant(
  requestId: string,
  tabId: number
): Promise<PopupReply> {
  if (client.status.state !== "ready") {
    return { error: "Agentum is not connected on this computer.", ok: false };
  }
  const offer = pendingOffers(offers, Date.now()).find(
    (entry) => entry.requestId === requestId
  );
  if (!offer) {
    return { error: "This request is no longer open.", ok: false };
  }
  if (!offer.ready) {
    return { error: "Answer the request in Agentum first.", ok: false };
  }
  const tab = await chrome.tabs.get(tabId);
  if (grant || granting) {
    return { error: "Stop the current grant first.", ok: false };
  }
  const origins = grantOrigins(offer);
  const origin = originOf(tab.url ?? "");
  if (!(origin && urlAllowed(tab.url ?? "", origins))) {
    return {
      error: `This tab is not on a site the request allows: ${[...origins].join(", ") || "none"}.`,
      ok: false,
    };
  }
  granting = true;
  try {
    const { epoch } = offer;
    let ended = false;
    const host = await SharedTabHost.start({
      api: chrome.debugger,
      epoch,
      onEnded: (reason) => {
        ended = true;
        if (grant?.epoch === epoch) {
          endGrant(reason).catch(() => undefined);
        }
      },
      origins,
      removeUpload: (path) =>
        client.send({ epoch, path, type: "remove_upload" }),
      tabId,
    });
    if (
      ended ||
      !offers.some(
        (entry) =>
          entry.epoch === epoch && entry.requestId === requestId && entry.ready
      )
    ) {
      await host.stop();
      return {
        error: "This tab or request changed during attachment.",
        ok: false,
      };
    }
    grant = { epoch, host, offer, origin, tabId };
    if (
      !client.send({
        epoch,
        origin,
        requestId: offer.requestId,
        type: "granted",
      })
    ) {
      await endGrant(undefined);
      return { error: "Agentum is not connected on this computer.", ok: false };
    }
    changed();
    return { ok: true };
  } catch (error) {
    return {
      error: `Could not attach to the tab: ${error instanceof Error ? error.message : String(error)}`,
      ok: false,
    };
  } finally {
    granting = false;
  }
}

async function answer(request: PopupRequest): Promise<StateView | PopupReply> {
  client.start();
  switch (request.type) {
    case "state":
      return view();
    case "grant":
      return await startGrant(request.requestId, request.tabId);
    case "stop":
      await endGrant("stop");
      return { ok: true };
    case "pair":
      client.pair(request.code);
      return { ok: true };
    default:
      return { error: "unknown request", ok: false };
  }
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (typeof message !== "object" || message === null || !("type" in message)) {
    return;
  }
  const request = message as PopupRequest;
  answer(request)
    .then(sendResponse)
    .catch((error: unknown) =>
      sendResponse({ error: String(error), ok: false })
    );
  return true;
});

chrome.tabs.onRemoved.addListener((tabId) => {
  if (grant?.tabId === tabId) {
    endGrant("closed").catch(() => undefined);
  }
});

chrome.tabs.onReplaced.addListener((_added, removed) => {
  if (grant?.tabId === removed) {
    endGrant("tab_replaced").catch(() => undefined);
  }
});

chrome.action
  .setBadgeBackgroundColor({ color: "#b45309" })
  .catch(() => undefined);
client.start();
