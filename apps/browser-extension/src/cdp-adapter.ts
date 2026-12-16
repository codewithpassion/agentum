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
  acceptUrl?: (url: string) => boolean;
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
  private readonly frameSessions = new Map<string, string>();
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
      if (events.acceptUrl && !events.acceptUrl(url)) {
        throw new RefusedCall("The tab changed before it could be shared.");
      }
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
    if (this.released.has(sessionId)) {
      return Promise.reject(new RefusedCall("The popup is not shared."));
    }
    if (sessionId === this.session) {
      return this.tab(method, params);
    }
    const target = { sessionId, tabId: this.tabId };
    // Input coordinates belong to the main tab. Child commands must not bypass its guard.
    if (method.startsWith("Input.")) {
      return Promise.reject(
        new RefusedCall("Input must target the shared tab.")
      );
    }
    // Install Response interception before the engine resumes an out-of-process frame.
    if (method === "Page.enable" && this.frameSessions.has(sessionId)) {
      return this.command(target, "Fetch.enable", {
        patterns: [RESPONSE_PATTERN],
      }).then(() => this.command(target, method, params));
    }
    return this.command(target, method, params);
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

  /** Inspect the frame under the point (or keyboard focus) in its own isolated world. */
  private async onDownloadLink(
    x: number | null,
    y: number,
    frameId = this.targetId,
    target: Debuggee = { tabId: this.tabId },
    depth = 0
  ): Promise<boolean> {
    if (depth >= 16) {
      return true;
    }
    const { executionContextId } = await this.command(
      target,
      "Page.createIsolatedWorld",
      { frameId, worldName: GUARD_WORLD }
    );
    const { result } = (await this.command(target, "Runtime.evaluate", {
      contextId: executionContextId,
      expression: downloadTargetExpression(x, y),
      returnByValue: false,
    })) as { result?: { value?: unknown; objectId?: string } };
    const objectId = result?.objectId;
    if (!objectId) {
      return result?.value !== false;
    }
    try {
      const { node } = (await this.command(target, "DOM.describeNode", {
        objectId,
      })) as { node?: { frameId?: string } };
      if (!node?.frameId) {
        return true;
      }
      const child = node.frameId;
      const sessionId = [...this.frameSessions].find(
        ([, id]) => id === child
      )?.[0];
      const childTarget = sessionId ? { sessionId, tabId: this.tabId } : target;
      if (x === null) {
        return await this.onDownloadLink(
          null,
          0,
          child,
          childTarget,
          depth + 1
        );
      }
      const box = (await this.command(target, "Runtime.callFunctionOn", {
        functionDeclaration: `function () {
          const r = this.getBoundingClientRect();
          if (r.width !== this.offsetWidth || r.height !== this.offsetHeight) return null;
          return [r.left + this.clientLeft, r.top + this.clientTop];
        }`,
        objectId,
        returnByValue: true,
      })) as { result?: { value?: [number, number] } };
      const offset = box.result?.value;
      if (!offset) {
        return true;
      }
      return await this.onDownloadLink(
        x - offset[0],
        y - offset[1],
        child,
        childTarget,
        depth + 1
      );
    } finally {
      await this.command(target, "Runtime.releaseObject", { objectId }).catch(
        () => undefined
      );
    }
  }

  private readonly onEvent = (
    source: Debuggee,
    method: string,
    raw?: object
  ) => {
    if (
      source.tabId !== this.tabId ||
      (source.sessionId && this.released.has(source.sessionId))
    ) {
      return;
    }
    const params = (raw ?? {}) as Json;
    if (method === "Target.attachedToTarget") {
      const info = params.targetInfo as Json | undefined;
      if (info?.type === "iframe") {
        this.frameSessions.set(String(params.sessionId), String(info.targetId));
      } else if (info?.type === "page") {
        this.release(String(params.sessionId), source);
        return;
      }
    } else if (method === "Target.detachedFromTarget") {
      this.frameSessions.delete(String(params.sessionId));
    }
    if (method === "Fetch.requestPaused" && isResponseStage(params)) {
      this.answerResponse(params, source);
      return;
    }
    if (source.sessionId !== undefined) {
      this.emit({ method, params, sessionId: source.sessionId });
      return;
    }
    if (method.startsWith("Fetch.")) {
      this.emit({ method, params });
      return;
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
  private release(sessionId: string, parent: Debuggee) {
    this.released.add(sessionId);
    const target = { sessionId, tabId: this.tabId };
    this.api
      .sendCommand(target, "Runtime.runIfWaitingForDebugger")
      .catch(() => undefined)
      .then(() =>
        this.api.sendCommand(parent, "Target.detachFromTarget", {
          sessionId,
        })
      )
      .catch(() => undefined);
  }

  private answerResponse(params: Json, target: Debuggee) {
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
