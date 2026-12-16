import { expect, test } from "bun:test";
import type { DriverScope, EngineCommand } from "@repo/browser-engine";
import { agents } from "@repo/db/schema/agents";
import { eq } from "drizzle-orm";
import { createBrowserStateStore } from "../browser-state.ts";
import { fixture, input } from "../browser-state-fixture.ts";
import type { BrowserRunHost, BrowserRunPolicy } from "../ports.ts";
import {
  browserRunAllowedHosts,
  browserRunPolicy,
  createBrowserRunDriver,
} from "./browser-run.ts";
import type { DriverContext } from "./context.ts";

const setup = (approved: string[] = []) => {
  const f = fixture();
  const states = createBrowserStateStore(f);
  const policies: BrowserRunPolicy[] = [];
  const ended: string[] = [];
  const host = {
    end: (_scope: DriverScope, reason: string) => {
      ended.push(reason);
      return Promise.resolve();
    },
    execute: (_scope: DriverScope, policy: BrowserRunPolicy) => {
      policies.push(policy);
      return Promise.resolve({
        newOrigins: [],
        outcome: { ok: true, tabId: "t1" },
      });
    },
    open: (_scope: DriverScope, policy: BrowserRunPolicy) => {
      policies.push(policy);
      return Promise.resolve({ resumed: true });
    },
  } as unknown as BrowserRunHost;
  const context = {
    browserRun: host,
    db: f.db,
    intents: { approvedOrigins: () => Promise.resolve(approved) },
    states,
  } as unknown as DriverContext;
  const scope = async (): Promise<DriverScope> => {
    const row = await states.open(input);
    return {
      ...input,
      allowedOrigins: [],
      generation: row.generation,
      grantEpoch: 0,
      machineId: null,
      profileId: null,
      runId: "r",
      stateId: row.id,
    };
  };
  const setConfig = (config: Record<string, unknown>) =>
    f.db
      .update(agents)
      .set({ runtimeConfig: JSON.stringify(config) })
      .where(eq(agents.id, "a"))
      .run();
  return { context, ended, f, policies, scope, setConfig, states };
};

test("no allowlist means any public host; a broken one never widens", () => {
  expect(browserRunAllowedHosts("a", {})).toBeNull();
  expect(
    browserRunAllowedHosts("a", {
      browserAllowedHosts: ["Example.COM", "*.docs.example.org"],
    })
  ).toEqual(["example.com", "*.docs.example.org"]);
  expect(
    browserRunAllowedHosts("a", { browserAllowedHosts: ["https://x/y"] })
  ).toEqual([]);
});

test("the policy reads settings, visited origins and live approvals fresh", async () => {
  const s = setup(["https://late.example"]);
  s.setConfig({
    browserAllowedHosts: ["example.com"],
    browserNewDestinations: true,
  });
  const scope = await s.scope();
  const row = await s.states.current(scope);
  await s.states.addOrigins(row?.id as string, ["https://example.com"]);
  expect(await browserRunPolicy(s.context, scope)).toEqual({
    allowedHosts: ["example.com"],
    approvedOrigins: ["https://late.example"],
    newDestinations: true,
    visitedOrigins: ["https://example.com"],
  });
});

test("a navigation the gate allowed is approved for its own origin", async () => {
  const s = setup();
  const scope = await s.scope();
  const driver = createBrowserRunDriver(s.context);
  const command = {
    input: { url: "https://new.example/a?b=c" },
    navigationAuthorized: true,
    tool: "browser_navigate",
  } as EngineCommand;
  await driver.execute(scope, command);
  await driver.execute(scope, { ...command, navigationAuthorized: undefined });
  expect(s.policies.map((policy) => policy.approvedOrigins)).toEqual([
    ["https://new.example"],
    [],
  ]);
});

test("end forgets the saved state and ends the host", async () => {
  const s = setup();
  const scope = await s.scope();
  await createBrowserRunDriver(s.context).end(scope, "forgotten");
  expect(s.ended).toEqual(["forgotten"]);
  expect(await s.states.current(scope)).toBeNull();
});

test("with no host the backend is offline", async () => {
  const s = setup();
  const driver = createBrowserRunDriver({
    ...s.context,
    browserRun: undefined,
  });
  const scope = await s.scope();
  expect(await driver.open(scope)).toMatchObject({ code: "offline" });
  expect((await driver.execute(scope, {} as EngineCommand)).outcome).toEqual({
    code: "offline",
    message: "The Browser Run browser is offline.",
    ok: false,
  });
});
