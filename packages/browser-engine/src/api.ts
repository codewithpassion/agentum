import type { EngineCommand, EngineResult } from "./commands.ts";
import type { SavedBrowserState } from "./state-format.ts";

// The browser engine's public API. Hosts and the browser service import only
// from here. See the package README for which task owns which file.
export type {
  EngineCapture,
  EngineCommand,
  EngineResult,
  EngineScope,
  EngineSecret,
  EngineToolCall,
  EngineToolName,
  EngineToolResult,
  EngineUpload,
} from "./commands.ts";
export type {
  Driver,
  DriverCapabilities,
  DriverEndReason,
  DriverOpened,
  DriverSaveOutcome,
  DriverScope,
} from "./driver.ts";
// biome-ignore lint/performance/noBarrelFile: common public API for host types and the runtime entry
export {
  SAVED_STATE_FORMAT,
  SAVED_STATE_LIMITS,
  type SavedBrowserState,
  type SavedCookie,
  type SavedIndexedDb,
  type SavedIndexedDbIndex,
  type SavedIndexedDbRecord,
  type SavedIndexedDbStore,
  type SavedOrigin,
  type SavedTab,
  type SerializedValue,
  type TypedArrayKind,
} from "./state-format.ts";
export {
  type CdpEvent,
  type CdpTransport,
  TRANSPORT_CLOSED,
} from "./transport.ts";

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

/** Top-level policy issued by the service. Host address restrictions still take precedence. */
export interface NavigationPolicy {
  approvedOrigins: string[];
  newDestinations: boolean;
  visitedOrigins: string[];
}
export interface Engine {
  /** Detaches without closing the browser. */
  close: () => Promise<void>;
  /** True while the engine still holds auto-attach control of every target. */
  controlled: () => boolean;
  /** Idle alarm hook, before saving. */
  dismissIdleDialogs: () => Promise<void>;
  execute: (
    command: EngineCommand,
    policy?: NavigationPolicy
  ) => Promise<EngineResult>;
  /** Exports cookies, localStorage, IndexedDB and tabs under the caps. Fails if cookies alone pass the cap. */
  exportState: (visitedOrigins: readonly string[]) => Promise<ExportOutcome>;
  recording?: () => boolean;
  /** Restores every origin before reopening any real tab. */
  restoreState: (state: SavedBrowserState) => Promise<{ trimmed: number }>;
  /** Takes control: auto-attach with waitForDebuggerOnStart on the browser and every child session. */
  start: () => Promise<void>;
}
