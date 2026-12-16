// The engine host for one grant: @repo/browser-engine over the granted tab,
// through the chrome.debugger adapter.
import {
  createEngine,
  type DestinationKind,
  type DestinationVerdict,
  type Engine,
  type EngineCommand,
  type EngineResult,
} from "@repo/browser-engine";
import {
  type BrowserError,
  type BrowserErrorCode,
  isBrowserToolName,
} from "@repo/protocol/browser";
import { DebuggerTransport } from "./cdp-adapter.ts";
import type { DebuggerApi } from "./chrome-api.ts";
import { base64ToBytes, bytesToBase64 } from "./wire/base64.ts";
import type {
  GrantEndReason,
  WireCommand,
  WireResult,
} from "./wire/messages.ts";
import { urlAllowed } from "./wire/origins.ts";

const MESSAGES: Partial<Record<BrowserErrorCode, string>> = {
  denied: "The shared tab refused this operation.",
  session_lost: "The shared tab grant is not active.",
  unsupported: "This operation is not available in a shared tab.",
};
const DOWNLOAD_MESSAGE = "Downloads are not allowed in a shared tab.";

export function failure(
  code: BrowserErrorCode,
  message?: string
): BrowserError {
  return {
    code,
    message:
      message ?? MESSAGES[code] ?? "The shared tab refused this operation.",
    ok: false,
  };
}

/**
 * The destination policy. The agent's top-level navigations stay within the
 * granted origins. A navigation outside them while no command runs is the
 * person's: it goes ahead, and its commit ends the grant. Subresources and
 * frames are the page's own business.
 */
export function destinationVerdict(
  origin: string,
  kind: DestinationKind,
  origins: ReadonlySet<string>,
  agentActing: boolean
): DestinationVerdict {
  if (origins.has(origin) || kind === "subresource" || kind === "websocket") {
    return "allow";
  }
  return agentActing ? "deny" : "allow";
}

/** The grant end a committed top-level URL causes, if any. Error pages keep the grant. */
export function commitEnds(url: string, origins: ReadonlySet<string>): boolean {
  if (url.startsWith("chrome-error:")) {
    return false;
  }
  return !urlAllowed(url, origins);
}

export function detachReason(chromeReason: string): GrantEndReason {
  return chromeReason === "target_closed" ? "closed" : "detach";
}

export interface HostOptions {
  api: DebuggerApi;
  epoch: number;
  onEnded: (reason: GrantEndReason) => void;
  origins: ReadonlySet<string>;
  removeUpload: (path: string) => void;
  tabId: number;
}

export class SharedTabHost {
  private readonly engine: Engine;
  private readonly transport: DebuggerTransport;
  private readonly epoch: number;
  private readonly removeUpload: HostOptions["removeUpload"];
  private readonly uploads = new WeakMap<Uint8Array, string>();
  private acting = 0;

  static async start(options: HostOptions): Promise<SharedTabHost> {
    const { onEnded, origins } = options;
    const transport = await DebuggerTransport.attach(
      options.api,
      options.tabId,
      {
        acceptUrl: (url) => urlAllowed(url, origins),
        onCommitted: (url) => {
          if (commitEnds(url, origins)) {
            onEnded("navigation");
          }
        },
        onDetached: (reason) => onEnded(detachReason(reason)),
      }
    );
    const host = new SharedTabHost(transport, options);
    try {
      await host.engine.start();
    } catch (error) {
      await transport.detach();
      throw error;
    }
    return host;
  }

  private constructor(transport: DebuggerTransport, options: HostOptions) {
    this.transport = transport;
    this.epoch = options.epoch;
    this.removeUpload = options.removeUpload;
    this.engine = createEngine(transport, {
      clock: { now: () => Date.now() },
      destination: (origin, kind) =>
        destinationVerdict(origin, kind, options.origins, this.acting > 0),
      files: {
        // The daemon stages the file; the command carries its path.
        remove: (path) => {
          this.removeUpload(path);
          return Promise.resolve();
        },
        stage: (bytes) => {
          const path = this.uploads.get(bytes);
          // Once staged, the engine owns cleanup on failure or navigation.
          this.uploads.delete(bytes);
          return path
            ? Promise.resolve(path)
            : Promise.reject(new Error("no staged upload for this command"));
        },
      },
      id: () => crypto.randomUUID(),
      onUncontrolled: () => options.onEnded("detach"),
    });
  }

  async execute(command: WireCommand): Promise<WireResult> {
    const answer = (outcome: BrowserError): WireResult => ({
      new_origins: [],
      outcome,
    });
    if (command.scope.grantEpoch !== this.epoch) {
      return answer(failure("session_lost"));
    }
    if (
      command.tool === "browser_new_tab" ||
      command.tool === "browser_close_tab"
    ) {
      return answer(failure("unsupported"));
    }
    if (
      !isBrowserToolName(command.tool) ||
      command.tool === "browser_capabilities"
    ) {
      return answer(failure("denied"));
    }
    let upload: EngineCommand["upload"];
    if (command.upload) {
      const {
        bytes_b64: encoded,
        fileName,
        mimeType,
        path,
        sha256,
      } = command.upload;
      const bytes = encoded ? base64ToBytes(encoded) : new Uint8Array();
      this.uploads.set(bytes, path);
      upload = { bytes, fileName, mimeType, sha256 };
    }
    const engineCommand = {
      deadlineMs: command.deadlineMs,
      input: command.input,
      operationId: command.operationId,
      scope: command.scope,
      secret: command.secret,
      tool: command.tool,
      upload,
    } as EngineCommand;
    this.acting += 1;
    let result: EngineResult;
    try {
      this.transport.takeRefusal();
      result = await this.engine.execute(
        engineCommand,
        command.navigationPolicy
      );
    } finally {
      this.acting -= 1;
      // A stale ref or rejected command may never reach files.stage.
      if (command.upload && upload && this.uploads.delete(upload.bytes)) {
        this.removeUpload(command.upload.path);
      }
    }
    const refusal = this.transport.takeRefusal();
    if (refusal && !result.outcome.ok) {
      return {
        new_origins: result.newOrigins,
        outcome: failure(
          "denied",
          refusal === "download" ? DOWNLOAD_MESSAGE : undefined
        ),
      };
    }
    return {
      ...(result.capture && {
        capture: {
          bytes: bytesToBase64(result.capture.bytes),
          kind: result.capture.kind,
          mimeType: result.capture.mimeType,
        },
      }),
      new_origins: result.newOrigins,
      outcome: result.outcome,
    };
  }

  /** Detaches the engine and chrome.debugger. Safe to call more than once. */
  async stop(): Promise<void> {
    await this.engine.close().catch(() => undefined);
    await this.transport.detach();
  }
}
