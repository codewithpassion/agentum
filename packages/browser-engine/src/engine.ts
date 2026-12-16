// The engine: all page work over raw CDP (docs/v4/browser-control.md, rules 2
// and 3). This file is the skeleton BC.1 fixes the shape of; BC.2 fills the
// controller, tabs, refs, dialogs, event buffers, the destination hook and
// storage export and restore, and BC.9 the remaining tools.

import type { EngineCommand, EngineResult } from "./commands.ts";
import type { SavedBrowserState } from "./state-format.ts";
import type { CdpTransport } from "./transport.ts";

/** Where a request in `Fetch.requestPaused` is headed, for the destination policy. */
export type DestinationKind =
  | "navigation"
  | "redirect"
  | "popup"
  | "new_tab"
  | "history"
  | "subresource"
  | "websocket";

/**
 * The policy's verdict on a destination. `approval` fails the request and the
 * tool answers `approval_required` with the origin (late discovery, rule 5).
 */
export type DestinationVerdict = "allow" | "deny" | "approval";

/** What a host injects. Nothing here reads a global, so the engine runs unchanged in a Worker, a sidecar or an extension. */
export interface EngineDeps {
  clock: { now: () => number };
  /** Origins the engine may reach, decided by the host from the conversation's policy. */
  destination: (origin: string, kind: DestinationKind) => DestinationVerdict;
  /** Hosts with a file system stage uploads here and set them with `DOM.setFileInputFiles`; hosts without one omit it. */
  files?: {
    remove: (path: string) => Promise<void>;
    stage: (bytes: Uint8Array, fileName: string) => Promise<string>;
  };
  /** A fresh opaque ID (1 to 96 URL-safe characters) for refs, tabs, dialogs and recordings. */
  id: () => string;
  /** Called once when control lapses; the host then saves, closes and restores into a new browser. */
  onUncontrolled?: () => void;
}

export interface ExportOutcome {
  /** Byte size of the encoded state, after the caps. */
  bytes: number;
  state: SavedBrowserState;
}

export interface Engine {
  /** Detaches without closing the browser. */
  close: () => Promise<void>;
  /** True while the engine still holds auto-attach control of every target. */
  controlled: () => boolean;
  execute: (command: EngineCommand) => Promise<EngineResult>;
  /** Exports cookies, localStorage, IndexedDB and tabs under the caps. Fails if cookies alone pass the cap. */
  exportState: (visitedOrigins: readonly string[]) => Promise<ExportOutcome>;
  /** Restores every origin before reopening any real tab. */
  restoreState: (state: SavedBrowserState) => Promise<{ trimmed: number }>;
  /** Takes control: auto-attach with waitForDebuggerOnStart on the browser and every child session. */
  start: () => Promise<void>;
}

const notImplemented = (what: string): Error =>
  new Error(`browser engine: ${what} is not implemented yet (BC.2)`);

/** Builds an engine over one transport. Every method rejects until BC.2 lands. */
export const createEngine = (
  _transport: CdpTransport,
  _deps: EngineDeps
): Engine => ({
  close: () => Promise.reject(notImplemented("close")),
  controlled: () => false,
  execute: () => Promise.reject(notImplemented("execute")),
  exportState: () => Promise.reject(notImplemented("exportState")),
  restoreState: () => Promise.reject(notImplemented("restoreState")),
  start: () => Promise.reject(notImplemented("start")),
});
