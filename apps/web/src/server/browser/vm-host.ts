import { BROWSER_TOOL_NAMES } from "@repo/protocol/browser";
import type { BrowserHost } from "@repo/services/browser/ports";
import { type BrowserCall, lost } from "../../../container/browser/rpc.ts";
import { durableVm } from "../linux-vm/durable-vm.ts";

export function vmHost(env: Env): BrowserHost {
  const send = (input: BrowserCall) =>
    durableVm(env.LINUX_VM, input.scope.agentId).browser(input);
  return {
    async capabilities(scope) {
      const { restore, recording } = await send({ op: "capabilities", scope });
      return {
        enforcement: "advisory",
        operations: [...BROWSER_TOOL_NAMES],
        popupsAttached: true,
        recording: recording ? "recording" : "idle",
        restore: restore ?? "failed",
        takeover: false,
      };
    },
    async end(scope) {
      await send({ op: "end", scope });
    },
    async execute(scope, command, policy) {
      try {
        return (
          (await send({ command, op: "execute", policy, scope })).result ?? {
            newOrigins: [],
            outcome: lost,
          }
        );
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
    async open(scope) {
      try {
        return (await send({ op: "open", scope })).opened ?? lost;
      } catch {
        return {
          code: "offline",
          message: "The VM browser could not start.",
          ok: false,
        };
      }
    },
    async release(scope) {
      await send({ op: "release", scope });
    },
    async save(scope) {
      return (
        (await send({ op: "save", scope })).saved ?? {
          reason: "failed",
          saved: false,
        }
      );
    },
  };
}
