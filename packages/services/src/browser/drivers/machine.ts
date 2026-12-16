import type { Driver } from "@repo/browser-engine";
import type { BrowserError } from "@repo/protocol/browser";
import type { DriverContext } from "./context.ts";

const offline: BrowserError = {
  code: "offline",
  message: "The machine browser is offline.",
  ok: false,
};
export function createMachineDriver({ host, states }: DriverContext): Driver {
  const end: Driver["end"] = async (scope, reason) => {
    try {
      await states.forget(scope, scope.generation);
    } finally {
      await host?.end(scope, reason);
    }
  };
  if (host) {
    return { backend: "machine", ...host, end };
  }
  return {
    backend: "machine",
    capabilities: () =>
      Promise.resolve({
        enforcement: "advisory",
        operations: [],
        popupsAttached: false,
        recording: "idle",
        restore: "failed",
        takeover: false,
      }),
    end,
    execute: () => Promise.resolve({ newOrigins: [], outcome: offline }),
    open: () => Promise.resolve(offline),
    release: () => Promise.resolve(),
    save: () => Promise.resolve({ reason: "failed", saved: false }),
  };
}
