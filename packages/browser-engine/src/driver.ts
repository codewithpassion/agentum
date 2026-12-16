// The driver contract (docs/v4/browser-control.md, rule 4). One driver per
// backend: Browser Run, the VM, machine private mode and the shared tab. The
// browser service in `packages/services/src/browser` picks a driver from its
// registry and calls only this interface.

import type {
  BrowserBackend,
  BrowserEnforcementLevel,
  BrowserError,
  BrowserLocation,
  BrowserMode,
  BrowserToolName,
} from "@repo/protocol/browser";
import type { EngineCommand, EngineResult } from "./commands.ts";

/** Everything a driver needs to reach the conversation's browser and fence it. */
export interface DriverScope {
  agentId: string;
  /** Origins the owner allowed on a machine (`--browser-origin`), intersected with the agent's allowlist. */
  allowedOrigins: string[];
  backend: BrowserBackend;
  conversationId: string;
  generation: number;
  grantEpoch: number;
  location: BrowserLocation;
  /** Machine private mode and shared tab only. */
  machineId: string | null;
  mode: BrowserMode;
  /** Machine private mode only. */
  profileId: string | null;
  runId: string;
  /** The saved state row, or null before the first save. */
  stateId: string | null;
  workspaceId: string;
}

/** What a driver reports for `browser_capabilities`; the service adds location, mode, login user and durability. */
export interface DriverCapabilities {
  enforcement: BrowserEnforcementLevel;
  operations: BrowserToolName[];
  popupsAttached: boolean;
  recording: "idle" | "recording";
  restore: "fresh" | "restored" | "partial" | "failed";
  takeover: boolean;
}

export interface DriverOpened {
  /** True when a live browser was resumed, false when one was launched or restored. */
  resumed: boolean;
}

/** A save's outcome. `saved: false` keeps the last good checkpoint. */
export type DriverSaveOutcome =
  | { saved: true; version: number }
  | { reason: "unchanged" | "too_large" | "failed"; saved: false };

/** Why a browser ends; mirrors `BROWSER_END_REASONS` in the computer protocol. */
export type DriverEndReason =
  | "ended"
  | "forgotten"
  | "expired"
  | "settings_changed"
  | "machine_changed"
  | "revoked";

export interface Driver {
  readonly backend: BrowserBackend;
  capabilities: (scope: DriverScope) => Promise<DriverCapabilities>;
  /** Destroys the conversation's live browser and its saved state. Idempotent. */
  end: (scope: DriverScope, reason: DriverEndReason) => Promise<void>;
  /** One tool call on the open browser. */
  execute: (
    scope: DriverScope,
    command: EngineCommand
  ) => Promise<EngineResult>;
  /** Opens the conversation's browser, resuming a live one or restoring the saved state. */
  open: (scope: DriverScope) => Promise<DriverOpened | BrowserError>;
  /** Drops the run's claim. The browser stays for the conversation. Idempotent. */
  release: (scope: DriverScope) => Promise<void>;
  save: (scope: DriverScope) => Promise<DriverSaveOutcome>;
}
