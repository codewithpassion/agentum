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
