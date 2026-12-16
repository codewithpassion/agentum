import { expect, test } from "bun:test";
import { createEngine, type EngineCommand } from "./index.ts";

const transport = {
  on: () => () => undefined,
  send: () => Promise.resolve({}),
};

test("the skeleton engine is uncontrolled and rejects every operation until BC.2", async () => {
  const engine = createEngine(transport, {
    clock: { now: () => 0 },
    destination: () => "deny",
    id: () => "id_1",
  });
  expect(engine.controlled()).toBe(false);
  const command: EngineCommand = {
    deadlineMs: 1,
    input: { url: "https://example.com" },
    operationId: "op_1",
    scope: {
      backend: "browser_run",
      conversationId: "s1",
      generation: 0,
      grantEpoch: 0,
      runId: "r1",
    },
    tool: "browser_navigate",
  };
  await expect(engine.execute(command)).rejects.toThrow("BC.2");
  await expect(engine.start()).rejects.toThrow("BC.2");
});
