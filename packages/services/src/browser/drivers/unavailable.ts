// A driver whose backend is not built yet: every call answers `unsupported`
// and names the task that builds it. Each backend's own file replaces it.

import type { Driver } from "@repo/browser-engine";
import type { BrowserBackend } from "@repo/protocol/browser";
import { unsupported } from "../not-implemented.ts";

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
    Promise.resolve({ newOrigins: [], outcome: unsupported(task) }),
  open: () => Promise.resolve(unsupported(task)),
  release: () => Promise.resolve(),
  save: () => Promise.resolve({ reason: "failed", saved: false }),
});
