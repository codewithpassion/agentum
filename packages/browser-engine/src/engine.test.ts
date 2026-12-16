import { expect, test } from "bun:test";
import { CSS_ONLY_MESSAGE } from "@repo/protocol/browser";
import {
  type CdpEvent,
  createEngine,
  type EngineCommand,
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
  expect((await Promise.all(pending)).map((r) => r.outcome.ok)).not.toContain(
    true
  );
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
    { generation: 2 },
    { grantEpoch: 2 },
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
  await Promise.resolve();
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
