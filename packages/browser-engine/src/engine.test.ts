import { expect, test } from "bun:test";
import { CSS_ONLY_MESSAGE } from "@repo/protocol/browser";
import {
  type CdpEvent,
  createEngine,
  type EngineCommand,
  SAVED_STATE_FORMAT,
  TRANSPORT_CLOSED,
} from "./index.ts";

const command: EngineCommand = {
  deadlineMs: 5000,
  input: { url: "https://example.org" },
  operationId: "op",
  scope: {
    backend: "browser_run",
    conversationId: "test",
    generation: 1,
    grantEpoch: 0,
    runId: "run",
  },
  tool: "browser_navigate",
};
test("rejects selector syntax, bounds pending calls and fences on disconnect", async () => {
  let listener: ((event: CdpEvent) => void) | undefined;
  let losses = 0;
  const engine = createEngine(
    {
      on(fn) {
        listener = fn;
        return () => undefined;
      },
      send(method) {
        return method === "Target.createTarget"
          ? new Promise(() => undefined)
          : Promise.resolve({});
      },
    },
    {
      clock: { now: () => 0 },
      destination: () => "allow",
      id: () => "id",
      onUncontrolled: () => {
        losses += 1;
      },
    }
  );
  await engine.start();
  expect(
    (
      await engine.execute({
        ...command,
        input: { selector: "text=Go" },
        tool: "browser_click",
      })
    ).outcome
  ).toMatchObject({ message: CSS_ONLY_MESSAGE });
  const pending = Array.from({ length: 9 }, () => engine.execute(command));
  expect((await engine.execute(command)).outcome).toMatchObject({
    code: "busy",
  });
  listener?.({ method: TRANSPORT_CLOSED, params: {} });
  const codes = (await Promise.all(pending)).map((r) =>
    r.outcome.ok ? "ok" : r.outcome.code
  );
  // The in-flight mutation may have happened; the queued ones never ran.
  expect(codes).toEqual([
    "outcome_unknown",
    ...Array.from({ length: 8 }, () => "session_lost" as const),
  ]);
  expect(losses).toBe(1);
});

test("AX refs are scoped to the tab, run, generation, grant and document revision", async () => {
  let listener: (event: CdpEvent) => void = () => undefined;
  let seq = 0;
  const engine = createEngine(
    {
      on(fn) {
        listener = fn;
        return () => undefined;
      },
      send(method) {
        if (method === "Target.setAutoAttach" && !seq) {
          for (const targetId of ["a", "b"]) {
            listener({
              method: "Target.attachedToTarget",
              params: {
                sessionId: targetId,
                targetInfo: { targetId, type: "page" },
              },
            });
          }
        }
        if (method === "Target.getTargets") {
          return Promise.resolve({ targetInfos: [{ targetId: "b" }] });
        }
        if (method === "Page.getFrameTree") {
          return Promise.resolve({
            frameTree: {
              frame: {
                id: "b",
                loaderId: "loader",
                url: "https://example.org/",
              },
            },
          });
        }
        if (method === "Accessibility.getFullAXTree") {
          return Promise.resolve({
            nodes: [
              {
                backendDOMNodeId: 42,
                name: { value: "Submit" },
                nodeId: "n",
                role: { value: "button" },
              },
            ],
          });
        }
        return Promise.resolve({});
      },
    },
    {
      clock: { now: () => 0 },
      destination: () => "allow",
      id: () => {
        seq += 1;
        return String(seq);
      },
    }
  );
  await engine.start();
  const ax = async (rootRef?: string, scope = command.scope, tabId?: string) =>
    (
      await engine.execute({
        ...command,
        input: { rootRef, tabId },
        scope,
        tool: "browser_snapshot",
      })
    ).outcome;
  const snapshot = await ax();
  if (!(snapshot.ok && "format" in snapshot) || snapshot.format !== "ax") {
    throw new Error("AX unavailable");
  }
  const ref = snapshot.nodes[0]?.ref;
  expect(ref).toBeDefined();
  expect((await ax(ref)).ok).toBe(true);
  const tabs = (
    await engine.execute({ ...command, input: {}, tool: "browser_tabs" })
  ).outcome;
  if (!(tabs.ok && "tabs" in tabs)) {
    throw new Error("No tabs");
  }
  expect(await ax(ref, command.scope, tabs.tabs[0]?.tabId)).toMatchObject({
    code: "stale_ref",
  });
  await ax(undefined, command.scope, snapshot.tabId);
  listener({
    method: "Page.navigatedWithinDocument",
    params: { frameId: "b", url: "https://example.org/#changed" },
    sessionId: "b",
  });
  expect(await ax(ref)).toMatchObject({ code: "stale_ref" });
  for (const change of [
    { runId: "other" },
    { grantEpoch: 2 },
    // Last: an older generation is fenced afterwards.
    { generation: 2 },
  ]) {
    // biome-ignore lint/performance/noAwaitInLoops: each transition invalidates the preceding scope
    const fresh = await ax();
    if (!(fresh.ok && "format" in fresh) || fresh.format !== "ax") {
      throw new Error("AX unavailable");
    }
    expect(
      await ax(fresh.nodes[0]?.ref, { ...command.scope, ...change })
    ).toMatchObject({ code: "stale_ref" });
  }
  listener({ method: "Target.detachedFromTarget", params: { sessionId: "b" } });
  await settle();
  expect(engine.controlled()).toBe(false);
  await engine.close();
});

test("expired waiters free queue slots without replaying a mutation", async () => {
  const created = Promise.withResolvers<Record<string, unknown>>();
  let calls = 0;
  const engine = createEngine(
    {
      on: () => () => undefined,
      send(method) {
        if (method === "Target.createTarget") {
          calls += 1;
          return created.promise;
        }
        return Promise.resolve({});
      },
    },
    { clock: { now: () => 0 }, destination: () => "allow", id: () => "test" }
  );
  await engine.start();
  const first = engine.execute(command);
  const waiting = Array.from({ length: 8 }, () =>
    engine.execute({ ...command, deadlineMs: 10 })
  );
  expect(
    (await Promise.all(waiting)).every(
      (r) => !r.outcome.ok && r.outcome.code === "timeout"
    )
  ).toBe(true);
  const tabs = engine.execute({ ...command, input: {}, tool: "browser_tabs" });
  created.resolve({ targetId: "missing" });
  await first;
  expect((await tabs).outcome).toMatchObject({ ok: true, tabs: [] });
  expect(calls).toBe(1);
  await engine.close();
});

function fake(
  reply: (method: string, params?: Record<string, unknown>) => unknown
) {
  let listener: (event: CdpEvent) => void = () => undefined;
  const sent: string[] = [];
  return {
    emit: (event: CdpEvent) => listener(event),
    sent,
    transport: {
      on(fn: (event: CdpEvent) => void) {
        listener = fn;
        return () => undefined;
      },
      send(method: string, params?: Record<string, unknown>) {
        sent.push(method);
        try {
          return Promise.resolve(reply(method, params) ?? {}) as Promise<
            Record<string, unknown>
          >;
        } catch (error) {
          return Promise.reject(error);
        }
      },
    },
  };
}
const deps = {
  clock: { now: () => 0 },
  destination: () => "allow" as const,
  id: () => crypto.randomUUID(),
};
const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

test("a stale generation is fenced and sends nothing to the browser", async () => {
  const cdp = fake(() => undefined);
  const engine = createEngine(cdp.transport, deps);
  await engine.start();
  const tabs = { ...command, input: {}, tool: "browser_tabs" } as const;
  expect(
    (
      await engine.execute({
        ...tabs,
        scope: { ...command.scope, generation: 2 },
      })
    ).outcome
  ).toMatchObject({ ok: true });
  const before = cdp.sent.length;
  for (const tool of [command, tabs]) {
    // biome-ignore lint/performance/noAwaitInLoops: one stale call at a time
    const stale = await engine.execute({
      ...tool,
      scope: { ...command.scope, generation: 1 },
    });
    expect(stale.outcome).toMatchObject({ code: "session_lost" });
  }
  expect(
    (
      await engine.execute({
        input: { action: "inspect" },
        ...{ deadlineMs: 5000, operationId: "op", tool: "browser_dialog" },
        scope: { ...command.scope, generation: 1 },
      })
    ).outcome
  ).toMatchObject({ code: "session_lost" });
  expect(cdp.sent.slice(before)).toEqual([]);
  expect(engine.controlled()).toBe(true);
});

test("CDP errors for targets and requests that already went keep control", async () => {
  const alive = new Set<string>();
  const cdp = fake((method) => {
    if (method === "Target.getTargets") {
      return { targetInfos: [...alive].map((targetId) => ({ targetId })) };
    }
    if (method === "Page.enable" || method.startsWith("Fetch.continue")) {
      throw new Error("No session or request with given id");
    }
  });
  const engine = createEngine(cdp.transport, deps);
  await engine.start();
  cdp.emit({
    method: "Target.attachedToTarget",
    params: {
      sessionId: "s1",
      targetInfo: { targetId: "gone", type: "iframe" },
    },
  });
  cdp.emit({
    method: "Fetch.requestPaused",
    params: {
      frameId: "f",
      request: { url: "https://example.org/" },
      requestId: "r",
    },
  });
  await settle();
  expect(engine.controlled()).toBe(true);
  alive.add("kept");
  cdp.emit({
    method: "Target.attachedToTarget",
    params: {
      sessionId: "s2",
      targetInfo: { targetId: "kept", type: "iframe" },
    },
  });
  await settle();
  // A target that survives without its handlers is not controlled.
  expect(engine.controlled()).toBe(false);
});

test("AX pages stay within 200 nodes and 24 KiB and retain at most 2,000 refs", async () => {
  const total = 2600;
  const nodes = Array.from({ length: total }, (_, i) => ({
    backendDOMNodeId: i + 1,
    childIds: i
      ? []
      : Array.from({ length: total - 1 }, (_x, j) => `n${j + 1}`),
    ignored: false,
    name: { value: `${"é".repeat(200)}${i}` },
    nodeId: `n${i}`,
    role: { value: i ? "button" : "RootWebArea" },
  }));
  const cdp = fake((method, params) => {
    if (method === "Target.setAutoAttach" && !params?.sessionId) {
      return;
    }
    if (method === "Page.getFrameTree") {
      return {
        frameTree: {
          frame: { id: "t", loaderId: "l", url: "https://a.test/" },
        },
      };
    }
    if (method === "Accessibility.getFullAXTree") {
      return { nodes };
    }
    if (method === "Accessibility.getPartialAXTree") {
      const id = Number(params?.backendNodeId);
      return { nodes: [nodes[id - 1]] };
    }
    if (method === "Runtime.callFunctionOn") {
      return { result: { value: { x: 1, y: 1 } } };
    }
    if (method === "DOM.resolveNode") {
      return { object: { objectId: "o" } };
    }
  });
  const engine = createEngine(cdp.transport, deps);
  const started = engine.start();
  cdp.emit({
    method: "Target.attachedToTarget",
    params: { sessionId: "s", targetInfo: { targetId: "t", type: "page" } },
  });
  await started;
  const refs: string[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 100; page += 1) {
    // biome-ignore lint/performance/noAwaitInLoops: each page needs the previous cursor
    const { outcome } = await engine.execute({
      ...command,
      input: { cursor },
      tool: "browser_snapshot",
    });
    if (!(outcome.ok && "format" in outcome && outcome.format === "ax")) {
      throw new Error("AX unavailable");
    }
    expect(outcome.nodes.length).toBeLessThanOrEqual(200);
    expect(
      new TextEncoder().encode(JSON.stringify(outcome)).length
    ).toBeLessThanOrEqual(24 * 1024);
    for (const node of outcome.nodes) {
      expect(new TextEncoder().encode(node.name).length).toBeLessThanOrEqual(
        256
      );
      refs.push(node.ref);
    }
    cursor = outcome.nextCursor ?? undefined;
    if (!cursor) {
      break;
    }
  }
  expect(refs).toHaveLength(total);
  expect(new Set(refs).size).toBe(total);
  const click = (ref: string | undefined) =>
    engine.execute({ ...command, input: { ref }, tool: "browser_click" });
  // The oldest refs fell out of the 2,000 retained; the newest still act.
  expect((await click(refs[0])).outcome).toMatchObject({ code: "stale_ref" });
  expect((await click(refs.at(-1))).outcome).toMatchObject({ ok: true });
});

test("a lost isolated fill reply still blocks captures, including in the next run", async () => {
  const nodes = [
    {
      backendDOMNodeId: 9,
      ignored: false,
      name: { value: "Password" },
      nodeId: "9",
      role: { value: "textbox" },
    },
  ];
  const cdp = fake((method) => {
    switch (method) {
      case "Page.getFrameTree":
        return {
          frameTree: {
            frame: { id: "t", loaderId: "l", url: "https://login.example/" },
          },
        };
      case "Accessibility.getFullAXTree":
      case "Accessibility.getPartialAXTree":
        return { nodes };
      case "Page.createIsolatedWorld":
        return { executionContextId: 4 };
      case "DOM.resolveNode":
        return { object: { objectId: "input" } };
      case "Runtime.callFunctionOn":
        throw new Error("Reply lost after dispatch");
      default:
        return;
    }
  });
  const engine = createEngine(cdp.transport, deps);
  await engine.start();
  cdp.emit({
    method: "Target.attachedToTarget",
    params: { sessionId: "s", targetInfo: { targetId: "t", type: "page" } },
  });
  const { outcome } = await engine.execute({
    ...command,
    input: { role: "textbox" },
    tool: "browser_find",
  });
  if (!(outcome.ok && "nodes" in outcome && outcome.nodes[0])) {
    throw new Error("Missing target");
  }
  await engine.execute({
    ...command,
    input: { ref: outcome.nodes[0].ref, secret: "LOGIN" },
    secret: {
      allowedHosts: ["login.example"],
      name: "LOGIN",
      value: "private value",
    },
    tool: "browser_fill_secret",
  });
  expect(
    cdp.sent.filter((method) => method === "Runtime.callFunctionOn")
  ).toHaveLength(1);
  expect(cdp.sent).not.toContain("Input.insertText");
  const capture = await engine.execute({
    ...command,
    input: {},
    scope: { ...command.scope, runId: "next" },
    tool: "browser_screenshot",
  });
  expect(capture.outcome).toMatchObject({ code: "sensitive" });
  expect(cdp.sent).not.toContain("Page.captureScreenshot");
  await engine.close();
});

test("late origin approval permits one top-level request", async () => {
  const cdp = fake(() => undefined);
  const engine = createEngine(cdp.transport, deps);
  await engine.start();
  const origin = "https://new.example";
  const pause = (id: string) =>
    cdp.emit({
      method: "Fetch.requestPaused",
      params: { frameId: "t", request: { url: origin }, requestId: id },
    });
  const action = engine.execute(
    { ...command, input: {}, tool: "browser_tabs" },
    { approvedOrigins: [origin], newDestinations: true, visitedOrigins: [] }
  );
  pause("1");
  pause("2");
  expect((await action).outcome).toMatchObject({
    code: "approval_required",
    origin,
  });
  expect(cdp.sent.slice(-2)).toEqual([
    "Fetch.continueRequest",
    "Fetch.failRequest",
  ]);
  await engine.close();
});

test.each(["allow", "approval"] as const)(
  "a late origin approval covers one navigation and its redirect hops (host answers %s)",
  async (verdict) => {
    {
      const cdp = fake(() => undefined);
      const engine = createEngine(cdp.transport, {
        ...deps,
        destination: () => verdict,
      });
      await engine.start();
      const origin = "https://new.example";
      const pause = (id: string, redirectedRequestId?: string) =>
        cdp.emit({
          method: "Fetch.requestPaused",
          params: {
            frameId: "t",
            redirectedRequestId,
            request: { url: `${origin}/${id}` },
            requestId: id,
          },
        });
      const action = engine.execute(
        { ...command, input: {}, tool: "browser_tabs" },
        {
          approvedOrigins: [origin],
          newDestinations: verdict === "allow",
          visitedOrigins: [],
        }
      );
      // The approved navigation, a redirect hop back to the same origin, then
      // an unrelated navigation to that origin.
      pause("1");
      pause("2", "1");
      pause("3");
      await action;
      expect(cdp.sent.slice(-3)).toEqual([
        "Fetch.continueRequest",
        "Fetch.continueRequest",
        "Fetch.failRequest",
      ]);
      await engine.close();
    }
  }
);

test("a restore that loses the browser fails as session_lost, not as a partial restore", async () => {
  let listener: (event: CdpEvent) => void = () => undefined;
  const engine = createEngine(
    {
      on(fn) {
        listener = fn;
        return () => undefined;
      },
      send(method) {
        if (method === "Storage.setCookies") {
          // A renderer crash while restoring, as on a VM supervisor that just started.
          listener({ method: "Inspector.targetCrashed", params: {} });
        }
        return Promise.resolve({});
      },
    },
    { clock: { now: () => 0 }, destination: () => "allow", id: () => "id" }
  );
  await engine.start();
  await expect(
    engine.restoreState({
      cookies: [],
      currentTab: null,
      format: SAVED_STATE_FORMAT,
      origins: [
        { indexedDB: [], localStorage: [], origin: "https://a.example" },
      ],
      tabs: [],
      trimmed: 0,
      visitedOrigins: ["https://a.example"],
    })
  ).rejects.toMatchObject({ outcome: { code: "session_lost" } });
});

test("a crash closes only the crashed tab and keeps control of the rest", async () => {
  const cdp = fake((method, params) => {
    if (method === "Page.getFrameTree") {
      return { frameTree: { frame: { id: "f", url: "about:blank" } } };
    }
    if (method === "Target.closeTarget") {
      return { success: params?.targetId === "a" };
    }
  });
  const engine = createEngine(cdp.transport, deps);
  await engine.start();
  const attach = (sessionId: string, targetId: string, type: string) =>
    cdp.emit({
      method: "Target.attachedToTarget",
      params: { sessionId, targetInfo: { targetId, type } },
    });
  attach("sa", "a", "page");
  attach("sb", "b", "page");
  attach("sw", "w", "service_worker");
  await settle();
  // A service worker's renderer dies: nothing to close, control stays.
  cdp.emit({ method: "Inspector.targetCrashed", params: {}, sessionId: "sw" });
  // A tab's renderer dies: Chrome sends both events for one crash.
  cdp.emit({ method: "Inspector.targetCrashed", params: {}, sessionId: "sa" });
  cdp.emit({ method: "Target.targetCrashed", params: { targetId: "a" } });
  await settle();
  expect(engine.controlled()).toBe(true);
  expect(cdp.sent.filter((m) => m === "Target.closeTarget")).toHaveLength(1);
  const tabs = await engine.execute({
    ...command,
    input: {},
    tool: "browser_tabs",
  });
  expect(tabs.outcome).toMatchObject({ ok: true });
  expect((tabs.outcome as { tabs: unknown[] }).tabs).toHaveLength(1);
  // A crashed tab that cannot be closed would escape control.
  cdp.emit({ method: "Inspector.targetCrashed", params: {}, sessionId: "sb" });
  await settle();
  expect(engine.controlled()).toBe(false);
});
