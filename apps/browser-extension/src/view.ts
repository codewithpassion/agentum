// What the service worker tells the popup, and what the popup asks of it.
import type { ClientStatus } from "./native-client.ts";

export interface OfferView {
  expiresMs: number;
  origins: string[];
  pairingCode: string;
  ready: boolean;
  reason: string;
  requestId: string;
}

export interface GrantView {
  origin: string;
  pairingCode: string;
  requestId: string;
  tabId: number;
}

export interface StateView {
  grant: GrantView | null;
  offers: OfferView[];
  status: ClientStatus;
}

export type PopupRequest =
  | { type: "state" }
  | { requestId: string; tabId: number; type: "grant" }
  | { type: "stop" }
  | { code: string; type: "pair" };

export type PopupReply = { error: string; ok: false } | { ok: true };

/** Broadcast to open popups when the state changes. */
export const CHANGED = "agentum-state-changed";
