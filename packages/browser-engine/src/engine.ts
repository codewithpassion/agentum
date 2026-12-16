import {
  browserInputSchemas,
  browserToolSpec,
  CSS_ONLY_MESSAGE,
  isPlaywrightSelector,
  BROWSER_LIMITS as limits,
} from "@repo/protocol/browser";
import { act, textSnapshot } from "./actions.ts";
import type { EngineCommand, EngineResult } from "./commands.ts";
import { Fault, fail, failure, scopeKey } from "./common.ts";
import { Controller } from "./controller.ts";
import type { SavedBrowserState } from "./state-format.ts";
import { exportState, restoreState } from "./storage.ts";
import type { Tab } from "./tab.ts";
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
  /** Idle alarm hook, before saving. */
  dismissIdleDialogs: () => Promise<void>;
  execute: (command: EngineCommand) => Promise<EngineResult>;
  /** Exports cookies, localStorage, IndexedDB and tabs under the caps. Fails if cookies alone pass the cap. */
  exportState: (visitedOrigins: readonly string[]) => Promise<ExportOutcome>;
  /** Restores every origin before reopening any real tab. */
  restoreState: (state: SavedBrowserState) => Promise<{ trimmed: number }>;
  /** Takes control: auto-attach with waitForDebuggerOnStart on the browser and every child session. */
  start: () => Promise<void>;
}

type Outcome = EngineResult["outcome"];
const result = (outcome: Outcome): EngineResult => ({
  newOrigins: [],
  outcome,
});

async function dispatch(
  c: Controller,
  cmd: EngineCommand
): Promise<EngineResult> {
  if (cmd.tool === "browser_tabs") {
    await Promise.all(
      c.visible.map(async (page) => {
        await page.ready;
        page.title = await page
          .evaluate<string>("document.title.slice(0,200)")
          .catch(() => page.title);
      })
    );
    return result({
      ok: true,
      tabs: c.visible.map((page) => ({
        current: page === c.current,
        loading: page.loading,
        origin: page.origin,
        tabId: page.tabId,
        title: page.title.slice(0, 200),
      })),
    });
  }
  if (cmd.tool === "browser_new_tab") {
    const tab = await c.create();
    if (cmd.input.url) {
      tab.kind = "new_tab";
      await tab.navigate(cmd.input.url);
    }
    return result({ ok: true, origin: tab.origin, tabId: tab.tabId });
  }
  const tab =
    cmd.tool === "browser_navigate" && !cmd.input.tabId && !c.current
      ? await c.create()
      : c.select(cmd.input.tabId);
  await tab.ready;
  const { tabId } = tab;
  switch (cmd.tool) {
    case "browser_close_tab":
      await c.remove(tab);
      return result({ closedTabId: tabId, ok: true });
    case "browser_navigate": {
      await tab.navigate(cmd.input.url);
      const snapshot = await textSnapshot(tab);
      return result({
        ...tab.receipt,
        origin: tab.origin,
        summary: `${snapshot.title} ${snapshot.text}`
          .trim()
          .slice(0, limits.maxNavigateSummaryLength),
      });
    }
    case "browser_snapshot": {
      if (cmd.input.format === "text") {
        return result({
          format: "text",
          ok: true,
          snapshot: await textSnapshot(tab),
          tabId,
        });
      }
      return result(await tab.refs.page(tab, cmd.input));
    }
    case "browser_find": {
      const { nodes } = await tab.refs.page(tab, {}, cmd.input);
      return result({ nodes, ok: true, tabId });
    }
    case "browser_type":
    case "browser_fill":
    case "browser_click":
      return result(await act(tab, cmd));
    case "browser_screenshot": {
      const { data } = await tab.send<{ data: string }>(
        "Page.captureScreenshot",
        { captureBeyondViewport: false, format: "png" }
      );
      if (data.length > Math.ceil(limits.maxScreenshotBytes / 3) * 4) {
        fail("too_large");
      }
      const bytes = Uint8Array.from(atob(data), (ch) => ch.charCodeAt(0));
      if (bytes.length > limits.maxScreenshotBytes) {
        fail("too_large");
      }
      return {
        ...result({ ok: true, tabId }),
        capture: { bytes, kind: "screenshot", mimeType: "image/png" },
      };
    }
    case "browser_network": {
      const { cursor, limit, method } = cmd.input;
      return result(
        tab.feeds.network.read(
          cursor,
          limit ?? 50,
          (row) => !method || method === row.method,
          c.deps.id
        )
      );
    }
    case "browser_console": {
      const { cursor, limit, level } = cmd.input;
      return result(
        tab.feeds.console.read(
          cursor,
          limit ?? 50,
          (row) => !level || level === row.level,
          c.deps.id
        )
      );
    }
    default:
      return result(failure("unsupported"));
  }
}

export function createEngine(
  transport: CdpTransport,
  deps: EngineDeps
): Engine {
  const c = new Controller(transport, deps);
  let scope = "";
  let dismissed = false;
  let count = 0;
  let tail = Promise.resolve();
  let held: Promise<void> | undefined;
  function bind(cmd: EngineCommand) {
    const key = scopeKey(cmd.scope);
    if (scope !== key) {
      for (const tab of c.visible) {
        tab.reset();
      }
      scope = key;
    }
  }
  function finish(answer: EngineResult) {
    answer.newOrigins = Array.from(c.origins);
    c.origins.clear();
    return answer;
  }
  async function decide(tab: Tab, accept: boolean, promptText?: string) {
    const previous = tab.dialog;
    await tab.send("Page.handleJavaScriptDialog", { accept, promptText });
    if (tab.dialog === previous) {
      tab.dialog = undefined;
    }
  }
  async function dialog(
    cmd: Extract<EngineCommand, { tool: "browser_dialog" }>
  ) {
    if (scope !== scopeKey(cmd.scope) && count) {
      return result(failure("busy"));
    }
    bind(cmd);
    const { action, dialogId, promptText, tabId } = cmd.input;
    const pending = c.visible.find(
      (t) =>
        t.dialog && (action === "inspect" || t.dialog.dialogId === dialogId)
    );
    const tab = c.select(tabId ?? pending?.tabId);
    if (action === "inspect") {
      if (!tab.dialog && held) {
        await held;
      }
      const { outcome } = tab;
      tab.outcome = null;
      return finish(
        result({ action, ok: true, outcome, pending: tab.dialog ?? null })
      );
    }
    if (!tab.dialog || tab.dialog.dialogId !== dialogId) {
      fail("stale_ref");
    }
    await decide(tab, action === "accept", promptText);
    return finish(result({ action, dialogId, ok: true }));
  }
  async function run(cmd: EngineCommand, reply: (r: EngineResult) => void) {
    if (!c.controlled) {
      reply(result(failure("session_lost")));
      return;
    }
    bind(cmd);
    const pending = c.visible.find((t) => t.dialog);
    if (pending) {
      reply(
        result(
          failure("dialog_pending", { dialogId: pending.dialog?.dialogId })
        )
      );
      return;
    }
    const navigation =
      cmd.tool === "browser_navigate" || cmd.tool === "browser_new_tab";
    const ms = Math.min(
      cmd.deadlineMs - deps.clock.now(),
      navigation ? limits.maxNavigationMs : limits.maxActionMs
    );
    if (ms <= 0) {
      reply(result(failure("timeout")));
      return;
    }
    const read = browserToolSpec(cmd.tool).readOnly;
    const stop = Promise.withResolvers<EngineResult>();
    const remove = c.onLoss(() =>
      stop.resolve(result(failure(read ? "session_lost" : "outcome_unknown")))
    );
    const timer = setTimeout(() => {
      stop.resolve(result(failure(read ? "timeout" : "outcome_unknown")));
      c.lose();
    }, ms);
    let interrupted: Tab | undefined;
    const done = Promise.withResolvers<void>();
    c.onDialog = (tab) => {
      interrupted = tab;
      held = done.promise;
      reply(
        finish(
          result(failure("dialog_pending", { dialogId: tab.dialog?.dialogId }))
        )
      );
    };
    c.blocked = undefined;
    try {
      const operation = dispatch(c, cmd).catch((e: unknown) =>
        result(
          e instanceof Fault
            ? e.outcome
            : failure(read ? "denied" : "outcome_unknown")
        )
      );
      const answer = await Promise.race([operation, stop.promise]);
      const final = c.blocked ? result(c.blocked) : answer;
      if (interrupted) {
        interrupted.outcome = final.outcome.ok ? "ok" : final.outcome.code;
      } else {
        reply(finish(final));
      }
    } finally {
      clearTimeout(timer);
      remove();
      c.onDialog = undefined;
      done.resolve();
      held = undefined;
    }
  }
  function execute(cmd: EngineCommand): Promise<EngineResult> {
    const reject = (code: Parameters<typeof failure>[0]) =>
      Promise.resolve(result(failure(code)));
    if (!c.controlled) {
      return reject("session_lost");
    }
    if (dismissed) {
      dismissed = false;
      return reject("dismissed_dialog");
    }
    if (
      "selector" in cmd.input &&
      cmd.input.selector &&
      isPlaywrightSelector(cmd.input.selector)
    ) {
      return Promise.resolve(
        result(failure("denied", { message: CSS_ONLY_MESSAGE }))
      );
    }
    if (!browserInputSchemas[cmd.tool].safeParse(cmd.input).success) {
      return reject("denied");
    }
    if (cmd.deadlineMs <= deps.clock.now()) {
      return reject("timeout");
    }
    if (cmd.tool === "browser_dialog") {
      return dialog(cmd).catch((error: unknown) =>
        result(
          error instanceof Fault ? error.outcome : failure("outcome_unknown")
        )
      );
    }
    const pending = c.visible.find((t) => t.dialog);
    if (pending && scope === scopeKey(cmd.scope)) {
      return Promise.resolve(
        result(
          failure("dialog_pending", { dialogId: pending.dialog?.dialogId })
        )
      );
    }
    if (count > limits.maxQueuedOperations) {
      return reject("busy");
    }
    count += 1;
    const reply = Promise.withResolvers<EngineResult>();
    tail = tail
      .then(() => run(cmd, reply.resolve))
      .finally(() => {
        count -= 1;
      });
    return reply.promise;
  }
  return {
    close: () => c.close(),
    controlled: () => c.controlled,
    async dismissIdleDialogs() {
      await Promise.all(
        c.visible
          .filter((tab) => tab.dialog)
          .map((tab) =>
            decide(tab, false).then(() => {
              dismissed = true;
            })
          )
      );
      await held;
    },
    execute,
    exportState: (origins) => exportState(c, origins),
    restoreState: (state) => restoreState(c, state),
    start: () => c.start(),
  };
}
