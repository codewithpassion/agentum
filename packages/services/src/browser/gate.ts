// The browser half of the pre-call gate (docs/v4/browser-control.md,
// "Approvals and requests"). `needs-approval` on machine runs, `pi-run-gate`
// on cloud runs and `openRequest` on managed runs all call `evaluate`. The
// server opens any request itself and mints an intent when it allows a call
// that needed one. BC.1 fixes the types; BC.3 fills `evaluateBrowserGate`.

import type { Database } from "@repo/db";
import type { GateDecision, GateRequest } from "@repo/protocol/browser-gate";
import type { RequestsService } from "../requests.ts";
import type { Clock } from "../runs/types.ts";
import type { Principal } from "../workspaces.ts";
import type { BrowserIntents } from "./intents.ts";
import { NotImplementedError } from "./not-implemented.ts";

export interface BrowserGateDeps {
  clock: Pick<Clock, "now">;
  db: Database;
  intents: BrowserIntents;
  requests: Pick<RequestsService, "open">;
}

/**
 * Decides one browser tool call: allow (with an intent when a person or an
 * input rule was involved), or wait on a request the server opened as
 * `approval`, `browser_grant` or `takeover`. Fails closed: an input rule with
 * no input waits.
 */
export const evaluateBrowserGate = (
  _deps: BrowserGateDeps,
  _principal: Principal,
  _request: GateRequest
): Promise<GateDecision> =>
  Promise.reject(new NotImplementedError("evaluateBrowserGate", "BC.3"));

export const createBrowserGate = (deps: BrowserGateDeps) => ({
  evaluate: (principal: Principal, request: GateRequest) =>
    evaluateBrowserGate(deps, principal, request),
});
export type BrowserGate = ReturnType<typeof createBrowserGate>;
