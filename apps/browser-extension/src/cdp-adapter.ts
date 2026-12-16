// Presents one granted tab, reached through chrome.debugger, as the
// browser-level flat-session CdpTransport the engine expects. The browser
// root is faked: root calls are answered here, the tab appears as one
// auto-attached page under a synthetic session, child sessions pass through
// chrome.debugger's sessionId support (Chrome 125 and later), and
// browser-level Fetch is the tab's Fetch.
import {
  type CdpEvent,
  type CdpTransport,
  TRANSPORT_CLOSED,
} from "@repo/browser-engine";
import type { Debuggee, DebuggerApi } from "./chrome-api.ts";
import {
  activatingKey,
  blocksDownload,
  downloadTargetExpression,
  isResponseStage,
  RESPONSE_PATTERN,
} from "./download-guard.ts";

type Json = Record<string, unknown>;

export const DEBUGGER_VERSION = "1.3";
const GUARD_WORLD = "agentum-download-guard";

/** Thrown for a call the shared tab refuses; the host turns it into `denied`. */
export class RefusedCall extends Error {
  override readonly name = "RefusedCall";
}

export interface AdapterEvents {
  /** The tab's top-level document committed a new URL. */
  onCommitted?: (url: string) => void;
  /** chrome.debugger detached from the tab, with Chrome's reason. */
  onDetached?: (reason: string) => void;
}

export class DebuggerTransport implements CdpTransport {
  private readonly api: DebuggerApi;
  private readonly tabId: number;
  private readonly targetId: string;
  private readonly session: string;
  private readonly info: Json;
  private readonly events: AdapterEvents;
  private readonly listeners = new Set<(event: CdpEvent) => void>();
  private readonly released = new Set<string>();
  private announced = false;
  /** Cleared by our own detach and by chrome.debugger.onDetach. */
  private attached = true;
  private refusal?: string;

  /** Attaches chrome.debugger to the tab and reads its main frame, whose ID is the target ID. */
  static async attach(
    api: DebuggerApi,
    tabId: number,
    events: AdapterEvents = {}
  ): Promise<DebuggerTransport> {
    await api.attach({ tabId }, DEBUGGER_VERSION);
    try {
      const tree = (await api.sendCommand({ tabId }, "Page.getFrameTree")) as {
        frameTree: { frame: { id: string; url: string } };
      };
      const { id, url } = tree.frameTree.frame;
      return new DebuggerTransport(api, tabId, id, url, events);
    } catch (error) {
      await api.detach({ tabId }).catch(() => undefined);
      throw error;
    }
  }

  private constructor(
    api: DebuggerApi,
    tabId: number,
    targetId: string,
    url: string,
    events: AdapterEvents
  ) {
    this.api = api;
    this.tabId = tabId;
    this.targetId = targetId;
    this.events = events;
    this.session = `agentum-tab-${crypto.randomUUID()}`;
    this.info = {
      attached: true,
      canAccessOpener: false,
      targetId,
      title: "",
      type: "page",
      url,
    };
    api.onEvent.addListener(this.onEvent);
    api.onDetach.addListener(this.onDetach);
  }

  /** The reason the last refused call gave, cleared on read. */
  takeRefusal(): string | undefined {
    try {
      return this.refusal;
    } finally {
      this.refusal = undefined;
    }
  }

  /** Stops listening and detaches chrome.debugger if it is still attached. */
  async detach(): Promise<void> {
    this.unlisten();
    if (this.isAttached()) {
      this.attached = false;
      await this.api.detach({ tabId: this.tabId }).catch(() => undefined);
    }
  }

  /** Read through a method: an await can clear it, which narrowing cannot see. */
  private isAttached(): boolean {
    return this.attached;
  }

  on(listener: (event: CdpEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  send(method: string, params: Json = {}, sessionId?: string): Promise<Json> {
    if (sessionId === undefined) {
      return this.root(method, params);
    }
    if (sessionId === this.session) {
      return this.tab(method, params);
    }
    return this.command({ sessionId, tabId: this.tabId }, method, params);
  }

  private async command(
    target: Debuggee,
    method: string,
    params: Json
  ): Promise<Json> {
    if (!this.isAttached()) {
      throw new Error("the shared tab is no longer attached");
    }
    return ((await this.api.sendCommand(target, method, params)) ?? {}) as Json;
  }

  private emit(event: CdpEvent) {
    for (const listener of this.listeners) {
      listener(event);
    }
  }

  private refuse(reason: string): never {
    this.refusal = reason;
    throw new RefusedCall(reason);
  }

  private root(method: string, params: Json): Promise<Json> {
    switch (method) {
      case "Browser.setDownloadBehavior":
      case "Target.setDiscoverTargets":
        return Promise.resolve({});
      case "Target.setAutoAttach":
        if (params.autoAttach === true && !this.announced) {
          this.announced = true;
          // Synchronous, so the engine registers the tab before start() waits.
          this.emit({
            method: "Target.attachedToTarget",
            params: {
              sessionId: this.session,
              targetInfo: { ...this.info },
              waitingForDebugger: false,
            },
          });
        }
        return Promise.resolve({});
      case "Target.getTargets":
        return Promise.resolve({
          targetInfos: this.isAttached() ? [{ ...this.info }] : [],
        });
      case "Fetch.enable": {
        const patterns = Array.isArray(params.patterns) ? params.patterns : [];
        return this.command({ tabId: this.tabId }, method, {
          ...params,
          patterns: [...patterns, RESPONSE_PATTERN],
        });
      }
      default:
        if (method.startsWith("Fetch.")) {
          return this.command({ tabId: this.tabId }, method, params);
        }
        return Promise.reject(
          new RefusedCall(`${method} is not available in a shared tab`)
        );
    }
  }

  private async tab(method: string, params: Json): Promise<Json> {
    if (method.startsWith("Target.") && method !== "Target.setAutoAttach") {
      this.refuse(`${method} is not available in a shared tab`);
    }
    if (
      method === "Input.dispatchMouseEvent" &&
      params.type === "mousePressed" &&
      (await this.onDownloadLink(Number(params.x), Number(params.y)))
    ) {
      this.refuse("download");
    }
    if (
      method === "Input.dispatchKeyEvent" &&
      activatingKey(params) &&
      (await this.onDownloadLink(null, 0))
    ) {
      this.refuse("download");
    }
    return this.command({ tabId: this.tabId }, method, params);
  }

  /** Asks an isolated world whether the point, or the focus, is inside an `a[download]`. */
  private async onDownloadLink(x: number | null, y: number): Promise<boolean> {
    const target = { tabId: this.tabId };
    const { executionContextId } = await this.command(
      target,
      "Page.createIsolatedWorld",
      { frameId: this.targetId, worldName: GUARD_WORLD }
    );
    const { result } = await this.command(target, "Runtime.evaluate", {
      contextId: executionContextId,
      expression: downloadTargetExpression(x, y),
      returnByValue: true,
    });
    // Fail closed: anything but a clear "no" refuses the input.
    return (result as Json | undefined)?.value !== false;
  }

  private readonly onEvent = (
    source: Debuggee,
    method: string,
    raw?: object
  ) => {
    if (source.tabId !== this.tabId) {
      return;
    }
    const params = (raw ?? {}) as Json;
    if (source.sessionId !== undefined) {
      if (!this.released.has(source.sessionId)) {
        this.emit({ method, params, sessionId: source.sessionId });
      }
      return;
    }
    if (method === "Fetch.requestPaused") {
      if (isResponseStage(params)) {
        this.answerResponse(params);
        return;
      }
      this.emit({ method, params });
      return;
    }
    if (method.startsWith("Fetch.")) {
      this.emit({ method, params });
      return;
    }
    if (method === "Target.attachedToTarget") {
      const info = params.targetInfo as Json | undefined;
      if (info?.type === "page") {
        this.release(String(params.sessionId));
        return;
      }
    }
    if (method === "Page.frameNavigated") {
      const frame = params.frame as Json | undefined;
      if (frame && !frame.parentId) {
        this.info.url = String(frame.url);
        this.events.onCommitted?.(String(frame.url));
      }
    }
    this.emit({ method, params, sessionId: this.session });
  };

  /** A page target the tab opened (a popup) belongs to the person's Chrome: resume it and let go. */
  private release(sessionId: string) {
    this.released.add(sessionId);
    const target = { sessionId, tabId: this.tabId };
    this.api
      .sendCommand(target, "Runtime.runIfWaitingForDebugger")
      .catch(() => undefined)
      .then(() =>
        this.api.sendCommand({ tabId: this.tabId }, "Target.detachFromTarget", {
          sessionId,
        })
      )
      .catch(() => undefined);
  }

  private answerResponse(params: Json) {
    const target = { tabId: this.tabId };
    const { requestId } = params;
    const reply = blocksDownload(params)
      ? this.api.sendCommand(target, "Fetch.failRequest", {
          errorReason: "BlockedByClient",
          requestId,
        })
      : this.api.sendCommand(target, "Fetch.continueRequest", { requestId });
    reply.catch(() => undefined);
  }

  private readonly onDetach = (source: Debuggee, reason: string) => {
    if (source.tabId !== this.tabId || source.sessionId !== undefined) {
      return;
    }
    this.attached = false;
    this.unlisten();
    this.emit({ method: TRANSPORT_CLOSED, params: { reason } });
    this.events.onDetached?.(reason);
  };

  private unlisten() {
    this.api.onEvent.removeListener(this.onEvent);
    this.api.onDetach.removeListener(this.onDetach);
  }
}
