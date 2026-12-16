// The popup: offers with their pairing codes, Grant and Stop, and pairing.
import type { ChromeApi } from "./chrome-api.ts";
import type { ClientStatus } from "./native-client.ts";
import {
  CHANGED,
  type OfferView,
  type PopupReply,
  type PopupRequest,
  type StateView,
} from "./view.ts";

declare const chrome: ChromeApi;

const STATUS_TEXT: Record<ClientStatus["state"], string> = {
  connecting: "Connecting to Agentum on this computer.",
  needs_pairing: "This browser is not paired with Agentum yet.",
  offline: "Agentum is not reachable on this computer.",
  pairing: "Pairing.",
  ready: "Connected to Agentum.",
};

function element<T extends HTMLElement>(id: string): T {
  const found = document.getElementById(id);
  if (!found) {
    throw new Error(`missing #${id}`);
  }
  return found as T;
}

function make<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  text?: string,
  className?: string
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (text !== undefined) {
    node.textContent = text;
  }
  if (className) {
    node.className = className;
  }
  return node;
}

function ask(request: PopupRequest): Promise<unknown> {
  return chrome.runtime.sendMessage(request);
}

function showError(text: string) {
  element("error").textContent = text;
}

async function act(request: PopupRequest) {
  showError("");
  const reply = (await ask(request)) as PopupReply;
  if (!reply.ok) {
    showError(reply.error);
  }
  await render();
}

async function grant(offer: OfferView) {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (tab?.id === undefined) {
    showError("Switch to the tab you want to share first.");
    return;
  }
  await act({ requestId: offer.requestId, tabId: tab.id, type: "grant" });
}

function offerCard(offer: OfferView, granting: boolean): HTMLElement {
  const card = make("div", undefined, "offer");
  card.append(
    make("p", "Pairing code"),
    make("p", offer.pairingCode, "code"),
    make("p", offer.reason || "No reason given."),
    make(
      "p",
      `Sites: ${offer.origins.length > 0 ? offer.origins.join(", ") : "none"}`,
      "muted"
    )
  );
  if (!offer.ready) {
    card.append(make("p", "Answer the request in Agentum first.", "muted"));
  }
  const button = make("button", "Grant this tab");
  button.disabled = !offer.ready || granting;
  button.addEventListener("click", () => {
    grant(offer).catch((error: unknown) => showError(String(error)));
  });
  card.append(button);
  return card;
}

async function render() {
  const state = (await ask({ type: "state" })) as StateView;
  const { detail, state: connection } = state.status;
  element("status").textContent = detail
    ? `${STATUS_TEXT[connection]} ${detail}`
    : STATUS_TEXT[connection];
  element("pairing").hidden = connection !== "needs_pairing";

  const grantBox = element("grant");
  grantBox.replaceChildren();
  if (state.grant) {
    const card = make("div", undefined, "grant");
    const stop = make("button", "Stop sharing");
    stop.addEventListener("click", () => {
      act({ type: "stop" }).catch((error: unknown) => showError(String(error)));
    });
    card.append(
      make("p", `Sharing a tab on ${state.grant.origin}.`),
      make("p", `Pairing code ${state.grant.pairingCode}`, "muted"),
      stop
    );
    grantBox.append(card);
  }

  const list = element("offers");
  list.replaceChildren();
  if (state.offers.length === 0 && !state.grant) {
    list.append(make("p", "No agent is asking for a tab.", "muted"));
  }
  for (const offer of state.offers) {
    list.append(offerCard(offer, state.grant !== null));
  }
}

element<HTMLFormElement>("pair-form").addEventListener("submit", (event) => {
  event.preventDefault();
  const code = element<HTMLInputElement>("pair-code").value;
  if (code.trim()) {
    act({ code, type: "pair" }).catch((error: unknown) =>
      showError(String(error))
    );
  }
});

chrome.runtime.onMessage.addListener((message) => {
  if ((message as { type?: unknown }).type === CHANGED) {
    render().catch((error: unknown) => showError(String(error)));
  }
  return false;
});

render().catch((error: unknown) => showError(String(error)));
