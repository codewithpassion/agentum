import { expect, test } from "bun:test";
import type { EngineCommand } from "@repo/browser-engine";
import { browserStates } from "@repo/db/schema/browser";
import { machines } from "@repo/db/schema/machines";
import { createBrowserStateStore } from "../browser-state.ts";
import { fixture, input } from "../browser-state-fixture.ts";
import { createSharedTabDriver, navigationAllowed } from "./shared-tab.ts";

const setup = async (lost = false) => {
  const deps = fixture();
  const { db, clock } = deps;
  const states = createBrowserStateStore(deps);
  db.insert(machines)
    .values({
      capabilities: "{}",
      createdAt: clock.now().toISOString(),
      credentialHash: "hash",
      enrolledBy: "u",
      id: "m",
      name: "box",
      singleUser: true,
      status: "online",
      workspaceId: input.workspaceId,
    })
    .run();
  const key = {
    ...input,
    backend: "shared_tab",
    location: "machine",
    mode: "shared_tab",
  } as const;
  const row = await states.open(key);
  db.update(browserStates)
    .set({
      claimRunId: "r",
      grantEpoch: 42,
      grantedByUserId: "u1",
      machineId: "m",
      profileId: "p",
    })
    .run();
  const scope = {
    ...key,
    allowedOrigins: ["https://example.com"],
    generation: row.generation,
    grantEpoch: 42,
    machineId: "m",
    profileId: null,
    runId: "r",
    stateId: row.id,
  };
  const calls: string[] = [];
  const driver = createSharedTabDriver({
    clock,
    db,
    host: {
      capabilities: () =>
        Promise.resolve({
          enforcement: "shared",
          operations: ["browser_navigate", "browser_new_tab", "browser_tabs"],
          popupsAttached: true,
          recording: "idle",
          restore: "restored",
          takeover: true,
        }),
      end: () => Promise.resolve(),
      execute: (bound) => {
        calls.push(`execute:${bound.profileId}`);
        return Promise.resolve({
          newOrigins: [],
          outcome: lost
            ? { code: "session_lost", message: "gone", ok: false }
            : { ok: true, tabs: [] },
        } as never);
      },
      open: (bound) => {
        calls.push(`open:${bound.profileId}`);
        return Promise.resolve({ resumed: true });
      },
      release: (bound) => {
        calls.push(`release:${bound.profileId}`);
        return Promise.resolve();
      },
      save: () => Promise.resolve({ reason: "unchanged", saved: false }),
    },
    states,
  });
  return { calls, db, driver, scope };
};

const command = (tool: string, commandInput: Record<string, unknown> = {}) =>
  ({
    deadlineMs: Date.now() + 1000,
    input: commandInput,
    operationId: "op",
    tool,
  }) as unknown as EngineCommand;

test("navigation is checked against the allowed origins", () => {
  expect(navigationAllowed([], "https://any.example")).toBe(true);
  expect(
    navigationAllowed(["https://example.com"], "https://example.com/a")
  ).toBe(true);
  expect(
    navigationAllowed(["https://example.com"], "https://evil.example")
  ).toBe(false);
  expect(navigationAllowed(["https://example.com"], "not a url")).toBe(false);
});

test("a call reaches the tab only under the live grant's epoch", async () => {
  const { calls, driver, scope } = await setup();
  expect(await driver.open(scope)).toEqual({ resumed: true });
  expect(await driver.open({ ...scope, grantEpoch: 41 })).toMatchObject({
    code: "offline",
  });
  expect(await driver.open({ ...scope, machineId: "other" })).toMatchObject({
    code: "offline",
  });
  expect(calls).toEqual(["open:p"]);
});

test("a shared tab refuses new and closed tabs, and pages outside its origins", async () => {
  const { calls, driver, scope } = await setup();
  expect(
    (await driver.execute(scope, command("browser_new_tab"))).outcome
  ).toMatchObject({ code: "unsupported" });
  expect(
    (await driver.execute(scope, command("browser_close_tab"))).outcome
  ).toMatchObject({ code: "unsupported" });
  expect(
    (
      await driver.execute(
        scope,
        command("browser_navigate", { url: "https://evil.example" })
      )
    ).outcome
  ).toMatchObject({ code: "denied" });
  await driver.execute(
    scope,
    command("browser_navigate", { url: "https://example.com/x" })
  );
  expect(calls).toEqual(["execute:p"]);
});

test("a shared host without file input support never receives uploads", async () => {
  const { calls, driver, scope } = await setup();
  expect(
    (await driver.execute(scope, command("browser_upload"))).outcome
  ).toMatchObject({ code: "unsupported" });
  expect(calls).toEqual([]);
});

test("capabilities report shared enforcement, unattached popups and no tab tools", async () => {
  const { driver, scope } = await setup();
  expect(await driver.capabilities(scope)).toEqual({
    enforcement: "shared",
    operations: ["browser_navigate", "browser_tabs"],
    popupsAttached: false,
    recording: "idle",
    restore: "restored",
    takeover: true,
  });
});

test("release ends the grant, so the next call needs a new one", async () => {
  const { calls, db, driver, scope } = await setup();
  await driver.release(scope);
  expect(calls).toEqual(["release:p"]);
  const [row] = await db.select().from(browserStates);
  expect(row).toMatchObject({ grantEpoch: 0, grantedByUserId: null });
  expect(await driver.open(scope)).toMatchObject({ code: "offline" });
});

test("a grant the machine lost is ended on the server, so the gate asks again", async () => {
  const { db, driver, scope } = await setup(true);
  const result = await driver.execute(scope, command("browser_tabs"));
  expect(result.outcome).toMatchObject({ code: "session_lost" });
  const [row] = await db.select().from(browserStates);
  expect(row).toMatchObject({ grantEpoch: 0, grantedByUserId: null });
});
