import {
  browserInputSchemas,
  browserToolSpec,
  CSS_ONLY_MESSAGE,
  isPlaywrightSelector,
  BROWSER_LIMITS as limits,
} from "@repo/protocol/browser";
import { act, textSnapshot } from "./actions.ts";
import type { Engine, EngineDeps, NavigationPolicy } from "./api.ts";
import type { EngineCommand, EngineResult } from "./commands.ts";
import { Fault, fail, failure, scopeKey } from "./common.ts";
import { Controller } from "./controller.ts";
import { evaluate, history, wait } from "./interactions.ts";
import { redact } from "./redact.ts";
import { exportState, restoreState } from "./storage.ts";
import type { Tab } from "./tab.ts";
import type { CdpTransport } from "./transport.ts";

type Outcome = EngineResult["outcome"];
const result = (outcome: Outcome): EngineResult => ({
  newOrigins: [],
  outcome,
});

async function screenshot(tab: Tab): Promise<EngineResult> {
  const { tabId } = tab;
  if (tab.sensitive) {
    fail("sensitive");
  }
  const { data } = await tab.send<{ data: string }>("Page.captureScreenshot", {
    captureBeyondViewport: false,
    format: "png",
  });
  if (tab.sensitive) {
    fail("sensitive");
  }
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
    case "browser_gif":
      return c.recorder.command(tab, cmd.input);
    case "browser_evaluate":
      return result(await evaluate(tab, cmd.input.expression));
    case "browser_wait":
      return result(await wait(tab, cmd.input, cmd.deadlineMs));
    case "browser_history":
      return result(await history(tab, cmd.input.direction));
    case "browser_fill_secret":
    case "browser_upload":
    case "browser_scroll":
    case "browser_hover":
    case "browser_press":
    case "browser_type":
    case "browser_fill":
    case "browser_click":
      return result(
        await act(tab, cmd, (value) => {
          c.secrets.add(value);
          tab.markSensitive();
          c.recorder.invalidate(tab);
        })
      );
    case "browser_screenshot":
      return screenshot(tab);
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
  // The highest generation seen. A writer from an older one is stale.
  let generation = Number.NEGATIVE_INFINITY;
  let dismissed = false;
  // One operation owns the page until its actual completion, even when a
  // dialog has already answered its caller. Expired waiters leave the queue.
  let running = false;
  const queue = new Set<() => void>();
  let resumeTimer: (() => void) | undefined;
  let held: Promise<void> | undefined;
  function bind(cmd: EngineCommand) {
    const key = scopeKey(cmd.scope);
    if (scope !== key) {
      c.recorder.clear();
      for (const tab of c.visible) {
        tab.reset();
      }
      scope = key;
    }
  }
  function finish(answer: EngineResult) {
    answer.newOrigins = Array.from(c.origins);
    c.origins.clear();
    return redact(answer, c.secrets);
  }
  async function decide(tab: Tab, accept: boolean, promptText?: string) {
    const previous = tab.dialog;
    await tab.send("Page.handleJavaScriptDialog", { accept, promptText });
    if (tab.dialog === previous) {
      tab.dialog = undefined;
    }
    if (!c.visible.some((page) => page.dialog)) {
      resumeTimer?.();
    }
  }
  async function dialog(
    cmd: Extract<EngineCommand, { tool: "browser_dialog" }>
  ) {
    // A dialog holds the running operation, so a new run may rebind and
    // decide it. Otherwise wait until the old run's operation is done.
    if (
      scope !== scopeKey(cmd.scope) &&
      running &&
      !c.visible.some((t) => t.dialog)
    ) {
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
  // Only the run that saw the dialog reads the held operation's outcome.
  function hold(tab: Tab, cmd: EngineCommand, final: EngineResult) {
    if (scope === scopeKey(cmd.scope)) {
      tab.outcome = final.outcome.ok ? "ok" : final.outcome.code;
    }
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
      cmd.tool === "browser_navigate" ||
      cmd.tool === "browser_new_tab" ||
      cmd.tool === "browser_history";
    const normalCap = navigation ? limits.maxNavigationMs : limits.maxActionMs;
    const cap =
      cmd.tool === "browser_evaluate" ? limits.evaluateDeadlineMs : normalCap;
    const requested =
      cmd.tool === "browser_wait" ? cmd.input.timeoutMs : undefined;
    const ms = Math.min(
      cmd.deadlineMs - deps.clock.now(),
      cap,
      requested ?? cap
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
    const expire = () => {
      stop.resolve(
        result(
          failure(
            read || cmd.tool === "browser_evaluate"
              ? "timeout"
              : "outcome_unknown"
          )
        )
      );
      if (cmd.tool === "browser_wait") {
        return;
      }
      c.lose();
    };
    let timer = setTimeout(expire, ms);
    let interrupted: Tab | undefined;
    const done = Promise.withResolvers<void>();
    c.onDialog = (tab) => {
      clearTimeout(timer);
      resumeTimer = () => {
        // The caller already has its answer, so the rest of the operation
        // gets its own cap rather than the caller's spent deadline.
        timer = setTimeout(expire, cap);
        resumeTimer = undefined;
      };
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
        hold(interrupted, cmd, final);
      } else {
        reply(finish(final));
      }
    } finally {
      clearTimeout(timer);
      remove();
      c.onDialog = undefined;
      resumeTimer = undefined;
      done.resolve();
      held = undefined;
    }
  }
  function enqueue(
    cmd: EngineCommand,
    policy?: NavigationPolicy
  ): Promise<EngineResult> {
    if (queue.size >= limits.maxQueuedOperations) {
      return Promise.resolve(result(failure("busy")));
    }
    const reply = Promise.withResolvers<EngineResult>();
    const start = () => {
      queue.delete(start);
      clearTimeout(timer);
      running = true;
      if (policy) {
        c.policy = { ...policy, approvedOrigins: [...policy.approvedOrigins] };
      }
      run(cmd, reply.resolve)
        .catch(() => reply.resolve(result(failure("outcome_unknown"))))
        .finally(() => {
          if (c.policy) {
            c.policy.approvedOrigins = [];
          }
          c.endApprovals();
          running = false;
          queue.values().next().value?.();
        });
    };
    const timer = setTimeout(
      () => {
        queue.delete(start);
        reply.resolve(result(failure("timeout")));
      },
      Math.min(2_147_483_647, cmd.deadlineMs - deps.clock.now())
    );
    if (running) {
      queue.add(start);
    } else {
      start();
    }
    return reply.promise;
  }
  function execute(
    cmd: EngineCommand,
    policy?: NavigationPolicy
  ): Promise<EngineResult> {
    const reject = (code: Parameters<typeof failure>[0]) =>
      Promise.resolve(result(failure(code)));
    if (!c.controlled || cmd.scope.generation < generation) {
      return reject("session_lost");
    }
    ({ generation } = cmd.scope);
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
    return enqueue(cmd, policy);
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
    recording: () => c.recorder.active,
    restoreState: (state) => restoreState(c, state),
    start: () => c.start(),
  };
}
