import { BROWSER_LIMITS, type BrowserError } from "@repo/protocol/browser";
import type { DestinationKind, EngineDeps, NavigationPolicy } from "./api.ts";
import { fail, failure, type Json, originOf, scrub } from "./common.ts";
import { Recorder } from "./gif.ts";
import { Tab } from "./tab.ts";
import {
  type CdpEvent,
  type CdpTransport,
  TRANSPORT_CLOSED,
} from "./transport.ts";

const autoAttach = {
  autoAttach: true,
  flatten: true,
  waitForDebuggerOnStart: true,
};
const pageDomains = [
  "Page.enable",
  "Runtime.enable",
  "Network.enable",
  "Accessibility.enable",
];
export class Controller {
  readonly recorder = new Recorder();
  readonly secrets = new Set<string>();
  readonly tabs = new Map<string, Tab>();
  readonly visited = new Set<string>();
  readonly origins = new Set<string>();
  private readonly closing = new Set<string>();
  private readonly sessions = new Map<string, Tab>();
  private readonly children = new Set<string>();
  private readonly initializing = new Set<Promise<void>>();
  private readonly history: Tab[] = [];
  private unsubscribe?: () => void;
  private status: "initial" | "live" | "stopped" = "initial";
  private readonly listeners = new Set<() => void>();
  blocked?: BrowserError;
  policy?: NavigationPolicy;
  /** Fetch request ID to the navigation it belongs to, followed across redirect hops. */
  private readonly navigations = new Map<string, string>();
  /** Origins each navigation has reached on a late-discovery approval. */
  private readonly approvedHops = new Map<string, Set<string>>();
  /**
   * A late-discovery approval is spent by one top-level navigation on every
   * host. Its redirect hops may reach the approved origin again; another
   * navigation needs another approval. A host may answer `approval` itself
   * (Browser Run) and still have the approval spent here.
   */
  private destination(
    origin: string,
    kind: DestinationKind,
    navigation: string
  ) {
    const verdict = this.deps.destination(origin, kind);
    if (
      verdict === "deny" ||
      kind === "subresource" ||
      (verdict === "allow" &&
        (!this.policy?.newDestinations ||
          this.visited.has(origin) ||
          this.policy.visitedOrigins.includes(origin)))
    ) {
      return verdict;
    }
    if (this.approvedHops.get(navigation)?.has(origin)) {
      return "allow";
    }
    // Between commands the policy may be unset, and nothing is approved.
    const policy: NavigationPolicy | undefined = this.policy;
    const index = policy ? policy.approvedOrigins.indexOf(origin) : -1;
    if (!policy || index < 0) {
      return "approval";
    }
    policy.approvedOrigins.splice(index, 1);
    this.approvedHops.set(
      navigation,
      new Set([...(this.approvedHops.get(navigation) ?? []), origin])
    );
    return "allow";
  }
  /** Forgets navigation chains once a command's approvals are withdrawn. */
  endApprovals() {
    this.navigations.clear();
    this.approvedHops.clear();
  }
  private navigationOf(requestId: string, redirectedFrom: unknown) {
    const navigation =
      (typeof redirectedFrom === "string" &&
        this.navigations.get(redirectedFrom)) ||
      requestId;
    // Bounded between commands, when background navigation keeps arriving.
    if (this.navigations.size >= 256) {
      this.navigations.clear();
    }
    this.navigations.set(requestId, navigation);
    return navigation;
  }
  onDialog?: (tab: Tab) => void;
  readonly transport: CdpTransport;
  readonly deps: EngineDeps;
  constructor(transport: CdpTransport, deps: EngineDeps) {
    this.transport = transport;
    this.deps = deps;
  }
  get controlled(): boolean {
    return this.status === "live";
  }
  get visible() {
    return Array.from(this.tabs.values()).filter((tab) => !tab.hidden);
  }
  get current() {
    return this.history.at(-1);
  }
  select(id?: string) {
    const tab = id ? this.visible.find((t) => t.tabId === id) : this.current;
    if (!tab) {
      fail("stale_ref");
    }
    this.focus(tab);
    return tab;
  }
  focus(tab: Tab) {
    const index = this.history.indexOf(tab);
    if (index !== -1) {
      this.history.splice(index, 1);
    }
    if (!tab.hidden && this.tabs.has(tab.target)) {
      this.history.push(tab);
    }
  }
  onLoss(fn: () => void) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  lose = () => {
    if (this.status === "stopped") {
      return;
    }
    this.status = "stopped";
    this.recorder.clear();
    for (const tab of this.tabs.values()) {
      tab.cleanup().catch(() => undefined);
    }
    for (const fn of this.listeners) {
      fn();
    }
    this.deps.onUncontrolled?.();
  };
  private hasStopped() {
    return this.status === "stopped";
  }
  async start() {
    if (this.unsubscribe || this.hasStopped()) {
      fail("session_lost");
    }
    this.unsubscribe = this.transport.on((event) => {
      this.event(event).catch(this.lose);
    });
    try {
      await this.transport.send("Browser.setDownloadBehavior", {
        behavior: "deny",
      });
      // Chrome can send a popup's first request even while waiting for the debugger.
      await this.transport.send("Fetch.enable", {
        patterns: [{ resourceType: "Document", urlPattern: "*" }],
      });
      await this.transport.send("Target.setDiscoverTargets", {
        discover: true,
      });
      await this.transport.send("Target.setAutoAttach", autoAttach);
      await Promise.all(this.initializing);
      if (this.status === "stopped") {
        fail("session_lost");
      }
      this.status = "live";
    } catch (error) {
      this.lose();
      throw error;
    }
  }
  async close() {
    this.unsubscribe?.();
    this.status = "stopped";
    this.recorder.clear();
    for (const fn of this.listeners) {
      fn();
    }
    await Promise.allSettled([
      ...this.visible.map((tab) => tab.cleanup()),
      this.transport.send("Target.setAutoAttach", {
        autoAttach: false,
        flatten: true,
        waitForDebuggerOnStart: false,
      }),
      this.transport.send("Fetch.disable"),
      this.transport.send("Target.setDiscoverTargets", { discover: false }),
    ]);
  }
  async create(hidden = false) {
    if (!hidden && this.visible.length >= BROWSER_LIMITS.maxTabs) {
      fail("busy");
    }
    const { targetId } = await this.transport.send("Target.createTarget", {
      background: hidden,
      hidden,
      url: "about:blank",
    });
    const tab = this.tabs.get(String(targetId));
    if (!tab) {
      fail("session_lost");
    }
    tab.hidden = hidden;
    this.focus(tab);
    await tab.ready;
    return tab;
  }
  async remove(tab: Tab) {
    this.closing.add(tab.target);
    try {
      const { success } = await this.transport.send("Target.closeTarget", {
        targetId: tab.target,
      });
      if (success === false) {
        fail("denied");
      }
      this.forget(tab);
    } finally {
      this.closing.delete(tab.target);
    }
  }
  private forget(tab: Tab) {
    this.recorder.invalidate(tab);
    tab.cleanup().catch(() => undefined);
    tab.settled();
    this.tabs.delete(tab.target);
    this.sessions.delete(tab.session);
    this.focus(tab);
  }
  private async attach(p: Json, parent?: Tab) {
    const session = String(p.sessionId);
    const info = p.targetInfo as Json;
    const target = String(info.targetId);
    if (info.type === "browser") {
      return;
    }
    const page = info.type === "page" || info.type === "other";
    const tab = page
      ? new Tab(
          target,
          session,
          this.deps,
          this.transport,
          () => !this.hasStopped()
        )
      : parent;
    if (tab) {
      this.sessions.set(session, tab);
      if (page) {
        tab.hidden = info.type === "other";
        tab.title = String(info.title ?? "");
        tab.kind = info.openerId ? "popup" : "navigation";
        this.tabs.set(target, tab);
        if (this.visible.length > BROWSER_LIMITS.maxTabs) {
          await this.remove(tab);
          return;
        }
        this.focus(tab);
      }
    }
    const send = (method: string, params?: Json) =>
      this.transport.send(method, params, session);
    const init = async () => {
      await send("Target.setAutoAttach", autoAttach);
      if (page || info.type === "iframe") {
        await Promise.all(pageDomains.map((method) => send(method)));
        await send("Page.setLifecycleEventsEnabled", { enabled: true });
        if (tab?.session === session) {
          const { frameTree } = await send("Page.getFrameTree");
          tab.commit((frameTree as Json).frame as Json);
        }
      } else {
        await send("Runtime.enable");
      }
      await send("Runtime.runIfWaitingForDebugger");
    };
    const ready = init().catch(async (error: unknown) => {
      // A target can close or navigate away during set-up. Only a target
      // that is still alive without its handlers escapes control.
      if (await this.alive(target)) {
        throw error;
      }
      if (tab?.session === session) {
        this.forget(tab);
      }
      this.sessions.delete(session);
    });
    if (tab?.session === session) {
      tab.ready = ready;
    }
    this.initializing.add(ready);
    try {
      await ready;
    } finally {
      this.initializing.delete(ready);
    }
  }
  private async paused(p: Json, session?: string) {
    const frame = String(p.frameId);
    const tab = this.tabs.get(frame);
    const url = String((p.request as Json).url);
    const { requestId } = p;
    // A request cancelled while paused (tab closed, navigation replaced)
    // has nothing left to continue or fail.
    const send = (method: string, params: Json = {}) =>
      this.transport
        .send(method, { requestId, ...params }, session)
        .catch(() => undefined);
    if (tab?.storageUrl === url) {
      await send("Fetch.fulfillRequest", {
        body: btoa('<!doctype html><link rel="icon" href="data:,">'),
        responseCode: 200,
        responseHeaders: [
          { name: "Content-Type", value: "text/html" },
          { name: "Cache-Control", value: "no-store" },
        ],
      });
      return;
    }
    const origin = originOf(url);
    let kind: DestinationKind = tab?.kind ?? "popup";
    if (this.children.has(frame)) {
      kind = "subresource";
    }
    if (p.redirectedRequestId && kind !== "subresource") {
      kind = "redirect";
    }
    if (tab) {
      tab.kind = "navigation";
    }
    const navigation =
      kind === "subresource"
        ? ""
        : this.navigationOf(String(requestId), p.redirectedRequestId);
    const verdict =
      origin && this.status !== "stopped" && !tab?.hidden
        ? this.destination(origin, kind, navigation)
        : "deny";
    if (verdict !== "allow") {
      // A blocked frame document does not undo the action that loaded it.
      if (kind !== "subresource") {
        this.blocked =
          verdict === "approval" && origin
            ? failure("approval_required", { origin })
            : failure("denied");
      }
      await send("Fetch.failRequest", { errorReason: "BlockedByClient" });
      return;
    }
    await send("Fetch.continueRequest");
  }
  private async detach(id: string) {
    const detached = this.sessions.get(id);
    this.sessions.delete(id);
    if (!detached || detached.session !== id) {
      return;
    }
    this.forget(detached);
    if (this.closing.has(detached.target)) {
      return;
    }
    // A normal window.close also detaches. Only a surviving target has
    // escaped the controller, so check the browser's live target list.
    if (await this.alive(detached.target)) {
      this.lose();
    }
  }
  /**
   * A crashed tab stays open as an error page. Close it so its target can
   * never be reloaded outside control; the other tabs keep working. Failing
   * to close it loses the browser.
   */
  private async crashed(tab: Tab | undefined) {
    // Both crash events arrive for one crash; close once.
    if (
      tab &&
      this.tabs.get(tab.target) === tab &&
      !this.closing.has(tab.target)
    ) {
      await this.remove(tab);
    }
  }
  private async alive(target: string) {
    const { targetInfos } = await this.transport.send("Target.getTargets");
    return (targetInfos as Json[]).some((info) => info.targetId === target);
  }
  private async event({ method, params: p, sessionId }: CdpEvent) {
    if (
      method === TRANSPORT_CLOSED ||
      (!sessionId &&
        (method === "Inspector.targetCrashed" ||
          method === "Inspector.detached"))
    ) {
      this.lose();
      return;
    }
    const tab = sessionId ? this.sessions.get(sessionId) : undefined;
    if (method === "Inspector.targetCrashed") {
      // Only a tab's own renderer matters. A worker or frame that crashed is
      // gone, and document policy is browser-wide, so nothing escapes.
      return tab?.session === sessionId ? this.crashed(tab) : undefined;
    }
    if (method === "Target.targetCrashed") {
      return this.crashed(this.tabs.get(String(p.targetId)));
    }
    if (method === "Inspector.detached") {
      return this.detach(String(sessionId));
    }
    if (method === "Fetch.requestPaused") {
      await this.paused(p, sessionId);
      return;
    }
    if (method === "Target.attachedToTarget") {
      return this.attach(p, tab);
    }
    if (method === "Target.detachedFromTarget") {
      return this.detach(String(p.sessionId));
    }
    if (method === "Target.targetInfoChanged") {
      const info = p.targetInfo as Json;
      const changed = this.tabs.get(String(info.targetId));
      if (changed) {
        changed.title = String(info.title).slice(0, 200);
      }
      return;
    }
    if (!tab) {
      return;
    }
    this.tabEvent(tab, method, p, sessionId);
  }
  private tabEvent(tab: Tab, method: string, p: Json, sessionId?: string) {
    if (method === "Page.frameAttached") {
      this.children.add(String(p.frameId));
    }
    if (method === "Page.frameDetached") {
      this.children.delete(String(p.frameId));
    }
    if (
      method.startsWith("Network.") ||
      method === "Runtime.consoleAPICalled"
    ) {
      tab.feeds.record(method, p, this.deps);
    }
    if (method === "Page.javascriptDialogOpening") {
      tab.dialog = {
        dialogId: this.deps.id(),
        message: scrub(String(p.message)),
        type: p.type as NonNullable<Tab["dialog"]>["type"],
      };
      this.onDialog?.(tab);
    }
    if (method === "Page.javascriptDialogClosed") {
      tab.dialog = undefined;
    }
    if (sessionId !== tab.session) {
      return;
    }
    this.documentEvent(tab, method, p);
  }
  private visitedOrigin(origin: string | null) {
    if (origin && !this.visited.has(origin)) {
      this.visited.add(origin);
      this.origins.add(origin);
    }
  }
  private documentEvent(tab: Tab, method: string, p: Json) {
    if (method === "Page.frameNavigated") {
      const frame = p.frame as Json;
      if (frame.parentId) {
        return;
      }
      tab.commit(frame);
      if (!tab.hidden) {
        this.visitedOrigin(tab.origin);
      }
    }
    if (p.frameId !== tab.frame) {
      return;
    }
    if (
      method === "Network.requestWillBeSent" &&
      p.type === "Document" &&
      p.redirectResponse &&
      !tab.hidden
    ) {
      this.visitedOrigin(originOf(String((p.redirectResponse as Json).url)));
    }
    switch (method) {
      case "Page.navigatedWithinDocument":
        tab.url = String(p.url);
        tab.invalidate(true);
        break;
      case "Page.lifecycleEvent":
        tab.lifecycle(p);
        break;
      case "Page.frameStartedNavigating":
        tab.navigating();
        break;
      case "Page.frameStartedLoading":
        tab.loading = true;
        break;
      case "Page.frameStoppedLoading":
        tab.stopped();
        break;
      default:
        break;
    }
  }
}
