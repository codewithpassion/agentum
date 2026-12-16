// Screenshots and GIFs (docs/v4/browser-control.md, "Captures"): objects in
// the BROWSER_STATE bucket under `captures/`, a `browser_captures` row that
// expires after 24 hours, an authorized read and "Keep" into the library.
// BC.1 fixes the types; BC.4 fills every body.

import type { Database } from "@repo/db";
import type { Atomic } from "@repo/db/atomic";
import type { BrowserCaptureKind } from "@repo/db/shared";
import type { CaptureHandle } from "@repo/protocol/browser";
import type { LibraryService } from "../library.ts";
import type { Clock } from "../runs/types.ts";
import type { Principal } from "../workspaces.ts";
import { NotImplementedError } from "./not-implemented.ts";
import type { BrowserObjectStore } from "./ports.ts";

export interface StoreCaptureInput {
  agentId: string;
  bytes: Uint8Array;
  conversationId: string;
  kind: BrowserCaptureKind;
  runId: string;
  workspaceId: string;
}

export interface BrowserCaptures {
  /** Copies the capture into the library at `agents/<slug>/browser-captures/<file>`. */
  keep: (principal: Principal, captureId: string) => Promise<{ path: string }>;
  /** The bytes, for a member who can read the conversation. Refuses past `expires_at`. */
  read: (
    principal: Principal,
    captureId: string
  ) => Promise<{ bytes: Uint8Array; mimeType: CaptureHandle["mimeType"] }>;
  store: (input: StoreCaptureInput) => Promise<CaptureHandle>;
  /** Deletes expired rows and their objects. */
  sweep: () => Promise<number>;
}

export const createBrowserCaptures = (_deps: {
  atomic: Atomic;
  clock: Pick<Clock, "now">;
  db: Database;
  library: Pick<LibraryService, "write">;
  objects: BrowserObjectStore;
}): BrowserCaptures => {
  const todo = (what: string) => () =>
    Promise.reject(new NotImplementedError(`browser captures ${what}`, "BC.4"));
  return {
    keep: todo("keep"),
    read: todo("read"),
    store: todo("store"),
    sweep: todo("sweep"),
  };
};
