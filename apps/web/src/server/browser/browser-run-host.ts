// The Browser Run host: each call goes to the conversation's
// `BrowserRunConversation` Durable Object over RPC. A thrown RPC (the object
// reset mid-call) answers `outcome_unknown` on execute and `offline` on open,
// so a mutation is never replayed.
import type { DriverScope } from "@repo/browser-engine";
import {
  type BrowserConversationKey,
  type BrowserRunHost,
  browserRunObjectName,
} from "@repo/services/browser/ports";
import type { BrowserRunConversation } from "./browser-run-object.ts";

export function browserRunHost(
  namespace: DurableObjectNamespace<BrowserRunConversation>
): BrowserRunHost {
  // The stub's RPC types are too deep for `EngineResult`; its methods answer the host's own values.
  const of = (key: BrowserConversationKey | DriverScope) =>
    namespace.getByName(browserRunObjectName(key)) as unknown as BrowserRunHost;
  return {
    capabilities: (scope) => of(scope).capabilities(scope),
    claim: (scope, policy, userId) => of(scope).claim(scope, policy, userId),
    claimant: (key) => of(key).claimant(key),
    end: (scope, reason) => of(scope).end(scope, reason),
    async execute(scope, policy, command) {
      try {
        return await of(scope).execute(scope, policy, command);
      } catch {
        return {
          newOrigins: [],
          outcome: {
            code: "outcome_unknown",
            message: "Check the page before retrying.",
            ok: false,
          },
        };
      }
    },
    handBack: (key) => of(key).handBack(key),
    liveView: (key, userId) => of(key).liveView(key, userId),
    async open(scope, policy) {
      try {
        return await of(scope).open(scope, policy);
      } catch {
        return {
          code: "offline",
          message: "The browser could not start.",
          ok: false,
        };
      }
    },
    release: (scope) => of(scope).release(scope),
    save: (scope) => of(scope).save(scope),
  };
}
