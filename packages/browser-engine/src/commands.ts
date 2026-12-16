// What a host hands the engine and what the engine answers. A command is one
// browser tool call plus the material the server resolved for it; the server
// turns the engine's answer into the agent-facing result.

import type {
  BrowserBackend,
  BrowserError,
  BrowserToolCall,
  BrowserToolName,
  BrowserToolResult,
} from "@repo/protocol/browser";

/** Who a command acts for. Refs, cursors and dialog IDs are bound to it and die when any field changes. */
export interface EngineScope {
  backend: BrowserBackend;
  conversationId: string;
  /** The conversation browser's generation; a stale writer is fenced on it. */
  generation: number;
  /** Shared-tab grant epoch; 0 elsewhere. */
  grantEpoch: number;
  runId: string;
}

/** A secret resolved at dispatch for `browser_fill_secret` (BC.9). The engine never returns or logs it. */
export interface EngineSecret {
  /** Hosts the secret may be filled on; the page must be HTTPS on one of them. */
  allowedHosts: string[];
  name: string;
  value: string;
}

/** A library file resolved at dispatch for `browser_upload` (BC.9). */
export interface EngineUpload {
  bytes: Uint8Array;
  fileName: string;
  mimeType: string;
  sha256: string;
}

/** The tools the engine executes. `browser_capabilities` is answered by the driver and the service. */
export type EngineToolName = Exclude<BrowserToolName, "browser_capabilities">;
export type EngineToolCall = Extract<BrowserToolCall, { tool: EngineToolName }>;

export type EngineCommand = EngineToolCall & {
  /** Epoch milliseconds; the engine abandons the operation after it and answers `timeout` or `outcome_unknown`. */
  deadlineMs: number;
  /** Set when the gate allowed a top-level navigation the agent asked for, so credentialed hops may carry the browser token (BC.6). */
  navigationAuthorized?: boolean;
  operationId: string;
  scope: EngineScope;
  secret?: EngineSecret;
  upload?: EngineUpload;
};

/** Bytes the service stores as a capture and replaces with a handle. */
export interface EngineCapture {
  bytes: Uint8Array;
  kind: "screenshot" | "gif";
  mimeType: "image/png" | "image/gif";
}

type WithoutCapture<T> = T extends { capture: unknown }
  ? Omit<T, "capture">
  : T;

/** The tool result as the engine knows it: captures come back as bytes, not handles. */
export type EngineToolResult<Name extends EngineToolName> = WithoutCapture<
  BrowserToolResult<Name>
>;

export interface EngineResult<Name extends EngineToolName = EngineToolName> {
  /** Set with a screenshot or a stopped GIF. */
  capture?: EngineCapture;
  /** Origins first visited during the command, for `origins_enc` and the new-destination rule. */
  newOrigins: string[];
  outcome: EngineToolResult<Name> | BrowserError;
}
