import type { BrowserToolResult } from "@repo/protocol/browser";
import type { DestinationKind, EngineDeps } from "./api.ts";
import { fail, type Json, originOf } from "./common.ts";
import { Feeds } from "./feeds.ts";
import { References } from "./references.ts";
import type { CdpTransport } from "./transport.ts";

type Dialog = NonNullable<
  Extract<BrowserToolResult<"browser_dialog">, { action: "inspect" }>["pending"]
>;
export class Tab {
  readonly sensitiveLoaders = new Set<string>();
  /** Both loaders, so a navigation that has not committed yet can't clear it. */
  markSensitive() {
    this.sensitiveLoaders.add(this.loader);
    this.sensitiveLoaders.add(this.committedLoader);
  }
  get sensitive() {
    return (
      this.sensitiveLoaders.has(this.loader) ||
      this.sensitiveLoaders.has(this.committedLoader)
    );
  }
  readonly staged = new Set<string>();
  async cleanup() {
    const paths = [...this.staged];
    this.staged.clear();
    await Promise.allSettled(
      paths.map((path) => this.deps.files?.remove(path))
    );
  }
  private committedLoader = "";
  get networkIdle() {
    return this.feeds.idle(this.deps.clock.now(), this.loader);
  }
  readonly refs = new References();
  readonly feeds = new Feeds();
  readonly tabId: string;
  documentId: string;
  frame: string;
  revision = 0;
  url = "about:blank";
  title = "";
  loader = "";
  loading = false;
  hidden = false;
  storageUrl?: string;
  kind: DestinationKind = "navigation";
  dialog?: Dialog;
  outcome: string | null = null;
  ready = Promise.resolve();
  private readonly loaded = new Set<string>();
  private readonly waiters = new Map<string, () => void>();
  readonly target: string;
  readonly session: string;
  readonly deps: EngineDeps;
  private readonly transport: CdpTransport;
  private readonly active: () => boolean;
  private navigation?: ReturnType<typeof Promise.withResolvers<void>>;
  navigating() {
    this.navigation ??= Promise.withResolvers<void>();
  }
  settled() {
    this.navigation?.resolve();
    this.navigation = undefined;
  }
  /** The main frame stopped loading. A script may have replaced the document
   *  a navigation waits on before its load fired, so release every waiter. */
  stopped() {
    this.loading = false;
    this.settled();
    for (const resolve of this.waiters.values()) {
      resolve();
    }
    this.waiters.clear();
  }
  get pendingNavigation() {
    return this.navigation?.promise;
  }
  constructor(
    target: string,
    session: string,
    deps: EngineDeps,
    transport: CdpTransport,
    active: () => boolean
  ) {
    this.target = target;
    this.session = session;
    this.deps = deps;
    this.transport = transport;
    this.active = active;
    this.frame = target;
    this.tabId = deps.id();
    this.documentId = deps.id();
  }
  get origin() {
    return originOf(this.url);
  }
  get receipt() {
    return {
      documentId: this.documentId,
      ok: true as const,
      tabId: this.tabId,
    };
  }
  reset() {
    this.refs.clear();
    this.feeds.console.clearCursors();
    this.feeds.network.clearCursors();
    this.outcome = null;
    if (this.dialog) {
      this.dialog.dialogId = this.deps.id();
    }
  }
  invalidate(same = false) {
    if (!same) {
      this.documentId = this.deps.id();
    }
    this.revision += 1;
    this.refs.clear();
  }
  commit(frame: Json) {
    if (this.committedLoader !== frame.loaderId) {
      this.committedLoader = String(frame.loaderId);
      this.cleanup().catch(() => undefined);
    }
    this.frame = String(frame.id);
    this.url = String(frame.url) + (frame.urlFragment ?? "");
    this.loader = String(frame.loaderId);
    this.invalidate();
  }
  lifecycle(p: Json) {
    const loader = String(p.loaderId);
    if (p.name === "init" && loader !== this.loader) {
      this.invalidate();
      this.loader = loader;
    }

    if (p.name === "load") {
      this.loaded.add(loader);
      if (this.loaded.size > 8) {
        this.loaded.delete(this.loaded.values().next().value ?? "");
      }
      this.waiters.get(loader)?.();
      this.waiters.delete(loader);
    }
  }
  async navigate(url: string) {
    if (!originOf(url)) {
      fail("denied");
    }
    const { loaderId, errorText, isDownload } = await this.send(
      "Page.navigate",
      { url }
    );
    if (errorText || isDownload) {
      fail("denied");
    }
    if (loaderId && !this.loaded.has(String(loaderId))) {
      await new Promise<void>((resolve) =>
        this.waiters.set(String(loaderId), resolve)
      );
    }
  }
  async send<T = Json>(method: string, params: Json = {}): Promise<T> {
    if (!this.active()) {
      fail("session_lost");
    }
    return (await this.transport.send(method, params, this.session)) as T;
  }
  async world() {
    const { executionContextId } = await this.send("Page.createIsolatedWorld", {
      frameId: this.frame,
    });
    return executionContextId;
  }
  async evaluate<T>(expression: string) {
    const { result, exceptionDetails } = await this.send("Runtime.evaluate", {
      awaitPromise: true,
      contextId: await this.world(),
      expression,
      returnByValue: true,
    });
    if (exceptionDetails) {
      fail("denied");
    }
    return (result as Json).value as T;
  }
}
