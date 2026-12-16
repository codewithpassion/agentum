import { expect, test } from "bun:test";
import { agents } from "@repo/db/schema/agents";
import { machines } from "@repo/db/schema/machines";
import { eq } from "drizzle-orm";
import {
  createBrowserStateStore,
  detachMachineBrowsers,
} from "../browser-state.ts";
import { fixture, input } from "../browser-state-fixture.ts";
import { createMachineDriver } from "./machine.ts";

test("the driver pins one profile and detaching deletes its metadata after queueing the old id", async () => {
  const deps = fixture();
  const { db, clock } = deps;
  const queued: string[] = [];
  const states = createBrowserStateStore({
    ...deps,
    queueTombstone: (ending) => {
      queued.push(String(ending.profileId));
      return Promise.resolve();
    },
  });
  db.insert(machines)
    .values({
      capabilities: "{}",
      computerStatus: "online",
      createdAt: clock.now().toISOString(),
      credentialHash: "hash",
      enrolledBy: "u",
      id: "m",
      name: "computer",
      singleUser: true,
      status: "online",
      workspaceId: input.workspaceId,
    })
    .run();
  db.update(agents)
    .set({
      computerMachineId: "m",
      runtimeConfig: JSON.stringify({
        browserLocation: "machine",
        browserMachineId: "m",
      }),
    })
    .where(eq(agents.id, input.agentId))
    .run();
  const key = { ...input, backend: "machine", location: "machine" } as const;
  const row = await states.open(key);
  const scope = {
    ...key,
    allowedOrigins: [],
    generation: row.generation,
    grantEpoch: 0,
    machineId: "m",
    profileId: null,
    runId: "r",
    stateId: row.id,
  };
  const opened: string[] = [];
  const unavailable = () => Promise.reject(new Error("unexpected call"));
  const driver = createMachineDriver({
    clock,
    db,
    host: {
      capabilities: unavailable,
      end: unavailable,
      execute: unavailable,
      open: (bound) => {
        opened.push(String(bound.profileId));
        return Promise.resolve({ resumed: false });
      },
      release: unavailable,
      save: unavailable,
    },
    states,
  });
  await driver.open(scope);
  await driver.open(scope);
  expect(opened).toHaveLength(2);
  expect(opened[0]).toHaveLength(36);
  expect(opened[1]).toBe(opened[0]);
  await detachMachineBrowsers(db, states)(
    scope.agentId,
    scope.workspaceId,
    "m"
  );
  expect(queued).toEqual(opened.slice(0, 1));
  expect(await states.current(key)).toBeNull();
  expect(await driver.open(scope)).toMatchObject({ ok: false });
});
