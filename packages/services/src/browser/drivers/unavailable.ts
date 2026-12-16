// The private machine driver answers offline until BC.7. Shared tabs arrive in BC.8.

import type { Driver } from "@repo/browser-engine";
import type { BrowserBackend } from "@repo/protocol/browser";
import { unsupported } from "../not-implemented.ts";

const unavailable = (backend: BrowserBackend, task: string) =>
  backend === "machine"
    ? {
        code: "offline" as const,
        message: "The browser computer is offline.",
        ok: false as const,
      }
    : unsupported(task);

export const unavailableDriver = (
  backend: BrowserBackend,
  task: string
): Driver => ({
  backend,
  capabilities: () =>
    Promise.resolve({
      enforcement: "advisory",
      operations: [],
      popupsAttached: false,
      recording: "idle",
      restore: "fresh",
      takeover: false,
    }),
  end: () => Promise.resolve(),
  execute: () =>
    Promise.resolve({ newOrigins: [], outcome: unavailable(backend, task) }),
  open: () => Promise.resolve(unavailable(backend, task)),
  release: () => Promise.resolve(),
  save: () => Promise.resolve({ reason: "failed", saved: false }),
});
