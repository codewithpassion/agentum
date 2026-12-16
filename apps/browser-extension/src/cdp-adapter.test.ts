import { describe, expect, test } from "bun:test";
import { type CdpEvent, TRANSPORT_CLOSED } from "@repo/browser-engine";
import { DebuggerTransport, RefusedCall } from "./cdp-adapter.ts";
import type { Debuggee, DebuggerApi } from "./chrome-api.ts";
import { RESPONSE_PATTERN } from "./download-guard.ts";

const TAB = 7;
const FRAME = "MAINFRAME";

type EventListener = (
  source: Debuggee,
  method: string,
  params?: object
) => void;
type DetachListener = (source: Debuggee, reason: string) => void;

/** A chrome.debugger that records commands and lets the test fire events. */
function fakeDebugger(answers: Record<string, unknown> = {}) {
  const calls: { method: string; params?: object; target: Debuggee }[] = [];
  const events = new Set<EventListener>();
  const detaches = new Set<DetachListener>();
  const api: DebuggerApi = {
    attach: () => Promise.resolve(),
    detach: () => Promise.resolve(),
    onDetach: {
      addListener: (listener) => detaches.add(listener),
      removeListener: (listener) => detaches.delete(listener),
    },
    onEvent: {
      addListener: (listener) => events.add(listener),
      removeListener: (listener) => events.delete(listener),
    },
    sendCommand: (target, method, params) => {
      calls.push({ method, params, target });
      if (method === "Page.getFrameTree") {
        return Promise.resolve({
          frameTree: { frame: { id: FRAME, url: "https://app.example/" } },
        });
      }
      const answer =
        answers[`${target.sessionId}:${method}`] ?? answers[method];
      return Promise.resolve((answer ?? {}) as object);
    },
  };
  return {
    api,
    calls,
    detach: (reason: string) => {
      for (const listener of [...detaches]) {
        listener({ tabId: TAB }, reason);
      }
    },
    fire: (method: string, params: object, sessionId?: string) => {
      for (const listener of [...events]) {
        listener(
          sessionId ? { sessionId, tabId: TAB } : { tabId: TAB },
          method,
          params
        );
      }
    },
  };
}

async function setup(answers?: Record<string, unknown>) {
  const fake = fakeDebugger(answers);
  const committed: string[] = [];
  const detached: string[] = [];
  const transport = await DebuggerTransport.attach(fake.api, TAB, {
    onCommitted: (url) => committed.push(url),
    onDetached: (reason) => detached.push(reason),
  });
  const seen: CdpEvent[] = [];
  transport.on((event) => seen.push(event));
  return { committed, detached, fake, seen, transport };
}

async function announced(t: Awaited<ReturnType<typeof setup>>) {
  await t.transport.send("Target.setAutoAttach", { autoAttach: true });
  return String(t.seen[0]?.params.sessionId);
}

describe("root calls", () => {
  test("the engine's start sequence is answered without touching the browser root", async () => {
    const t = await setup();
    const before = t.fake.calls.length;
    expect(
      await t.transport.send("Browser.setDownloadBehavior", {
        behavior: "deny",
      })
    ).toEqual({});
    expect(
      await t.transport.send("Target.setDiscoverTargets", { discover: true })
    ).toEqual({});
    expect(t.fake.calls.length).toBe(before);
  });

  test("auto-attach announces the tab once, synchronously, under the main frame's ID", async () => {
    const t = await setup();
    const reply = t.transport.send("Target.setAutoAttach", {
      autoAttach: true,
    });
    expect(t.seen).toHaveLength(1);
    await reply;
    await t.transport.send("Target.setAutoAttach", { autoAttach: true });
    expect(t.seen).toHaveLength(1);
    const [event] = t.seen;
    expect(event?.method).toBe("Target.attachedToTarget");
    expect(event?.sessionId).toBeUndefined();
    expect(event?.params).toMatchObject({
      targetInfo: { targetId: FRAME, type: "page" },
      waitingForDebugger: false,
    });
  });

  test("Target.getTargets lists the tab while attached", async () => {
    const t = await setup();
    const { targetInfos } = await t.transport.send("Target.getTargets");
    expect(targetInfos).toEqual([expect.objectContaining({ targetId: FRAME })]);
  });

  test("Fetch.enable goes to the tab with the Response-stage pattern added", async () => {
    const t = await setup();
    const document = { resourceType: "Document", urlPattern: "*" };
    await t.transport.send("Fetch.enable", { patterns: [document] });
    expect(t.fake.calls.at(-1)).toEqual({
      method: "Fetch.enable",
      params: { patterns: [document, RESPONSE_PATTERN] },
      target: { tabId: TAB },
    });
    await t.transport.send("Fetch.continueRequest", { requestId: "r" });
    expect(t.fake.calls.at(-1)?.target).toEqual({ tabId: TAB });
  });

  test.each([
    "Target.createTarget",
    "Target.closeTarget",
    "Storage.getCookies",
    "Browser.close",
  ])("%s is refused", async (method) => {
    const t = await setup();
    await expect(t.transport.send(method)).rejects.toBeInstanceOf(RefusedCall);
  });
});

describe("sessions", () => {
  test("the synthetic session is the tab, child sessions pass through", async () => {
    const t = await setup();
    const session = await announced(t);
    await t.transport.send("Page.enable", {}, session);
    expect(t.fake.calls.at(-1)).toMatchObject({
      method: "Page.enable",
      target: { tabId: TAB },
    });
    await t.transport.send("Runtime.enable", {}, "CHILD");
    expect(t.fake.calls.at(-1)).toMatchObject({
      target: { sessionId: "CHILD", tabId: TAB },
    });
  });

  test("tab events carry the synthetic session, child events their own, Fetch none", async () => {
    const t = await setup();
    const session = await announced(t);
    t.fake.fire("Page.loadEventFired", {});
    t.fake.fire("Runtime.consoleAPICalled", {}, "CHILD");
    t.fake.fire("Fetch.requestPaused", { frameId: FRAME, requestId: "r" });
    expect(t.seen.slice(1).map((e) => [e.method, e.sessionId])).toEqual([
      ["Page.loadEventFired", session],
      ["Runtime.consoleAPICalled", "CHILD"],
      ["Fetch.requestPaused", undefined],
    ]);
  });

  test("a page the tab opens is resumed and let go, never shown to the engine", async () => {
    const t = await setup();
    await announced(t);
    t.fake.fire("Target.attachedToTarget", {
      sessionId: "POPUP",
      targetInfo: { targetId: "P", type: "page" },
      waitingForDebugger: true,
    });
    t.fake.fire("Runtime.consoleAPICalled", {}, "POPUP");
    await new Promise((resolve) => setTimeout(resolve, 1));
    await expect(
      t.transport.send("Page.getFrameTree", {}, "POPUP")
    ).rejects.toBeInstanceOf(RefusedCall);
    expect(t.seen).toHaveLength(1);
    expect(t.fake.calls.slice(-2).map((c) => c.method)).toEqual([
      "Runtime.runIfWaitingForDebugger",
      "Target.detachFromTarget",
    ]);
  });

  test("an iframe child reaches the engine", async () => {
    const t = await setup();
    await announced(t);
    t.fake.fire("Target.attachedToTarget", {
      sessionId: "FRAME2",
      targetInfo: { targetId: "F", type: "iframe" },
    });
    expect(t.seen.at(-1)?.method).toBe("Target.attachedToTarget");
  });

  test("a top-level commit is reported, a subframe commit is not", async () => {
    const t = await setup();
    await announced(t);
    t.fake.fire("Page.frameNavigated", {
      frame: { id: FRAME, url: "https://other.example/" },
    });
    t.fake.fire("Page.frameNavigated", {
      frame: { id: "sub", parentId: FRAME, url: "https://ads.example/" },
    });
    expect(t.committed).toEqual(["https://other.example/"]);
  });
});

describe("downloads", () => {
  test("Response-stage pauses are answered here: attachments fail, the rest continue", async () => {
    const t = await setup();
    await announced(t);
    t.fake.fire("Fetch.requestPaused", {
      requestId: "a",
      responseHeaders: [{ name: "Content-Disposition", value: "attachment" }],
      responseStatusCode: 200,
    });
    t.fake.fire("Fetch.requestPaused", {
      requestId: "b",
      responseHeaders: [{ name: "Content-Type", value: "text/html" }],
      responseStatusCode: 200,
    });
    expect(t.seen).toHaveLength(1);
    expect(t.fake.calls.slice(-2)).toEqual([
      {
        method: "Fetch.failRequest",
        params: { errorReason: "BlockedByClient", requestId: "a" },
        target: { tabId: TAB },
      },
      {
        method: "Fetch.continueRequest",
        params: { requestId: "b" },
        target: { tabId: TAB },
      },
    ]);
  });

  test("a press on an a[download] is refused and remembered once", async () => {
    const t = await setup({
      "Page.createIsolatedWorld": { executionContextId: 3 },
      "Runtime.evaluate": { result: { value: true } },
    });
    const session = await announced(t);
    await expect(
      t.transport.send(
        "Input.dispatchMouseEvent",
        { type: "mousePressed", x: 1, y: 2 },
        session
      )
    ).rejects.toBeInstanceOf(RefusedCall);
    expect(
      t.fake.calls.some((c) => c.method === "Input.dispatchMouseEvent")
    ).toBe(false);
    expect(t.transport.takeRefusal()).toBe("download");
    expect(t.transport.takeRefusal()).toBeUndefined();
  });

  test("a press elsewhere goes through; releases are not checked", async () => {
    const t = await setup({
      "Page.createIsolatedWorld": { executionContextId: 3 },
      "Runtime.evaluate": { result: { value: false } },
    });
    const session = await announced(t);
    await t.transport.send(
      "Input.dispatchMouseEvent",
      { type: "mousePressed", x: 1, y: 2 },
      session
    );
    expect(t.fake.calls.at(-1)?.method).toBe("Input.dispatchMouseEvent");
    const before = t.fake.calls.length;
    await t.transport.send(
      "Input.dispatchMouseEvent",
      { type: "mouseReleased", x: 1, y: 2 },
      session
    );
    expect(t.fake.calls.length).toBe(before + 1);
  });

  test("Enter on a focused a[download] is refused", async () => {
    const t = await setup({
      "Page.createIsolatedWorld": { executionContextId: 3 },
      "Runtime.evaluate": { result: { value: true } },
    });
    const session = await announced(t);
    await expect(
      t.transport.send(
        "Input.dispatchKeyEvent",
        { key: "Enter", type: "keyDown" },
        session
      )
    ).rejects.toBeInstanceOf(RefusedCall);
  });
});

describe("detach", () => {
  test("chrome.debugger detaching closes the transport", async () => {
    const t = await setup();
    await announced(t);
    t.fake.detach("canceled_by_user");
    expect(t.seen.at(-1)?.method).toBe(TRANSPORT_CLOSED);
    expect(t.detached).toEqual(["canceled_by_user"]);
    expect((await t.transport.send("Target.getTargets")).targetInfos).toEqual(
      []
    );
    await expect(t.transport.send("Page.enable", {}, "x")).rejects.toThrow();
  });

  test("our own detach is not reported as a detach", async () => {
    const t = await setup();
    await t.transport.detach();
    t.fake.detach("target_closed");
    expect(t.detached).toEqual([]);
  });
});

test.each([true, false])(
  "cross-origin iframe activation follows its own download attribute (%p)",
  async (download) => {
    const t = await setup({
      "CHILD:Runtime.evaluate": { result: { value: download } },
      "DOM.describeNode": { node: { frameId: "F" } },
      "Page.createIsolatedWorld": { executionContextId: 3 },
      "Runtime.callFunctionOn": { result: { value: [10, 20] } },
      "Runtime.evaluate": { result: { objectId: "frame-owner" } },
    });
    const session = await announced(t);
    t.fake.fire("Target.attachedToTarget", {
      sessionId: "CHILD",
      targetInfo: { targetId: "F", type: "iframe" },
    });
    await t.transport.send("Page.enable", {}, "CHILD");
    expect(t.fake.calls.at(-2)).toMatchObject({
      method: "Fetch.enable",
      target: { sessionId: "CHILD" },
    });
    const press = t.transport.send(
      "Input.dispatchMouseEvent",
      { type: "mousePressed", x: 35, y: 41 },
      session
    );
    if (download) {
      await expect(press).rejects.toBeInstanceOf(RefusedCall);
    } else {
      await press;
    }
    expect(
      t.fake.calls.some((c) => c.method === "Input.dispatchMouseEvent")
    ).toBe(!download);
    expect(
      t.fake.calls.find(
        (c) => c.target.sessionId === "CHILD" && c.method === "Runtime.evaluate"
      )?.params
    ).toMatchObject({ expression: expect.stringContaining("const x = 25;") });
    t.fake.fire(
      "Fetch.requestPaused",
      { requestId: "a", responseStatusCode: 200 },
      "CHILD"
    );
    expect(t.fake.calls.at(-1)).toMatchObject({
      method: "Fetch.failRequest",
      target: { sessionId: "CHILD" },
    });
  }
);

test("a tab which changed origin before debugger attachment is detached", async () => {
  const fake = fakeDebugger();
  let detached = false;
  fake.api.detach = () => {
    detached = true;
    return Promise.resolve();
  };
  await expect(
    DebuggerTransport.attach(fake.api, TAB, { acceptUrl: () => false })
  ).rejects.toBeInstanceOf(RefusedCall);
  expect(detached).toBe(true);
});
