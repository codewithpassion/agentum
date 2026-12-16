// The shared_tab host (BC.8): a tab in the person's own Chrome, reached
// through the machine relay, the agentum daemon and the extension. The
// commands travel as for the machine's private Chromium; the grant offers and
// ends are this file's own (docs/v4/browser-control.md, "Grant handshake").
import { BROWSER_TOOL_NAMES } from "@repo/protocol/browser";
import type { SharedTabRelay } from "@repo/services/browser/grants";
import type { BrowserHost } from "@repo/services/browser/ports";
import { envelope, relay, relayHost, send } from "./machine-host.ts";

/** How long an offer or an end may wait in the relay before the machine is counted away. */
const GRANT_OP_MS = 15_000;

export const sharedTabHost = (env: Env): BrowserHost =>
  relayHost(env, "shared_tab", async (scope) => {
    const status = await relay(env, scope.machineId).computerStatus();
    const online =
      status.connected && status.capabilities?.browser?.shared_tab === true;
    return {
      enforcement: "shared",
      operations: online ? [...BROWSER_TOOL_NAMES] : [],
      popupsAttached: false,
      recording: "idle",
      restore: online ? "restored" : "failed",
      takeover: false,
    };
  });

/** Offers and ends grants at the machine. Both are best effort: the caller logs and moves on. */
export const sharedTabRelay = (env: Env): SharedTabRelay => ({
  endGrant: async (machineId, grant) => {
    await send(env, machineId, {
      ...envelope(grant, undefined, Date.now() + GRANT_OP_MS),
      op: "browser_open",
      payload: { allowed_origins: [], backend: "shared_tab", release: true },
    });
  },
  offer: async (machineId, offer) => {
    await send(env, machineId, {
      ...envelope(offer, undefined, Date.now() + GRANT_OP_MS),
      op: "browser_grant",
      payload: {
        allowed_origins: offer.allowedOrigins,
        expires_ms: offer.expiresMs,
        pairing_code: offer.pairingCode,
        ready: offer.ready,
        reason: offer.reason,
        request_id: offer.requestId,
        ...(offer.withdraw ? { withdraw: true } : {}),
      },
    });
  },
});
