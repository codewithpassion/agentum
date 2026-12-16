import { beforeEach, expect, test } from "bun:test";
import { sqliteAtomic } from "@repo/db/atomic";
import { agents as agentRows } from "@repo/db/schema/agents";
import { browserIntents, browserStates } from "@repo/db/schema/browser";
import { runRequests } from "@repo/db/schema/requests";
import { agentToolRules } from "@repo/db/schema/tool-rules";
import { workspaces } from "@repo/db/schema/workspaces";
import { migrated } from "@repo/db/test-db";
import { createMasker } from "@repo/protocol/masker";
import { eq } from "drizzle-orm";
import { createAgentsService } from "../agents.ts";
import { createEventsService } from "../events.ts";
import { createRequestsService } from "../requests.ts";
import type { RuntimeAdapter } from "../runs/types.ts";
import { createRunsService } from "../runs.ts";
import type { Principal } from "../workspaces.ts";
import { SYSTEM_PRINCIPAL as system } from "../workspaces.ts";
import { createBrowserGate } from "./gate.ts";
import { createBrowserIntents } from "./intents.ts";

const SECRETS_KEY = btoa(String.fromCharCode(...new Uint8Array(32).fill(7)));
const member = {
  kind: "user",
  userId: "u1",
  via: "session",
  workspaceId: "w1",
} as const;
const NAVIGATE = "harbourmaster/browser_navigate";

let db: ReturnType<typeof migrated>;
let now: number;
let agentId: string;
let runs: ReturnType<typeof createRunsService>;
let requests: ReturnType<typeof createRequestsService>;
let intents: ReturnType<typeof createBrowserIntents>;
let gate: ReturnType<typeof createBrowserGate>;
let visited: string[];
let granted: { hosts: string[]; name: string }[];

beforeEach(async () => {
  db = migrated();
  now = Date.parse("2026-12-16T00:00:00Z");
  visited = [];
  granted = [];
  await db.insert(workspaces).values({
    clerkOrgId: "org1",
    createdAt: new Date(now).toISOString(),
    id: "w1",
    name: "Test",
    timezone: "UTC",
  });
  const clock = {
    now: () => new Date(now),
    sleep: (ms: number) => {
      now += ms;
      return Promise.resolve();
    },
  };
  const blobs = {
    get: () => Promise.resolve(null),
    put: () => Promise.resolve(),
  };
  const events = createEventsService({ blobs, db });
  const adapter = (kind: "cloud" | "managed"): RuntimeAdapter => ({
    cancel: () => Promise.resolve(),
    dispatch: () => Promise.resolve(),
    kind,
    resume: () => Promise.resolve(),
  });
  runs = createRunsService({
    adapters: [adapter("cloud"), adapter("managed")],
    atomic: sqliteAtomic(db),
    blobs,
    clock,
    db,
    devFakeRuntime: false,
    gateways: [],
  });
  agentId = (
    await createAgentsService({ db, events }).create(member, {
      model: "m",
      name: "Browser",
      runtime: "cloud",
    })
  ).id;
  const deps = {
    atomic: sqliteAtomic(db),
    clock,
    db,
    secretsKey: SECRETS_KEY,
  };
  intents = createBrowserIntents(deps);
  requests = createRequestsService({
    atomic: sqliteAtomic(db),
    browserIntents: createBrowserIntents(deps),
    clock,
    db,
    events,
    runs,
    secrets: { maskerFor: () => Promise.resolve(createMasker({})) },
  });
  gate = createBrowserGate({
    clock,
    db,
    intents,
    requests,
    secrets: {
      browserGrantFor: () =>
        Promise.resolve(
          granted[0]
            ? {
                allowedHosts: granted[0].hosts,
                name: granted[0].name,
                revision: "r",
                value: undefined,
              }
            : null
        ),
    },
    states: { origins: () => Promise.resolve(visited) },
  });
});

const setConfig = (config: Record<string, unknown>) =>
  db
    .update(agentRows)
    .set({ runtimeConfig: JSON.stringify(config) })
    .where(eq(agentRows.id, agentId));

const start = async () => {
  const run = await runs.startRun(member, {
    agentId,
    input: { text: "go" },
    session: { origin: "ui" },
  });
  await runs.claimRun(system, run.runId);
  return run.runId;
};

/** The conversation's saved state, whose visited origins the gate reads. */
const browserState = async (runId: string) => {
  const run = (await runs.getRun(member, runId)) as { sessionId: string };
  const iso = new Date(now).toISOString();
  await db.insert(browserStates).values({
    agentId,
    backend: "browser_run",
    conversationId: run.sessionId,
    createdAt: iso,
    expiresAt: new Date(now + 86_400_000).toISOString(),
    id: `state-${runId}`,
    lastCallAt: iso,
    location: "browser_run",
    mode: "private",
    updatedAt: iso,
    workspaceId: "w1",
  });
  return run.sessionId;
};

const navigate = (
  runId: string,
  url: string,
  toolUseId = "t1",
  principal: Principal = system
) =>
  gate.evaluate(principal, {
    input: { url },
    kind: "tool",
    runId,
    toolKey: NAVIGATE,
    toolUseId,
  });

const approve = (requestId: string, decision = "allow_once") =>
  requests.answer(member, {
    answer: { decision: decision as "allow_once" },
    requestId,
    via: "web",
  });

const consume = (runId: string, url: string) =>
  intents.consume({
    grantEpoch: null,
    input: { url },
    runId,
    toolKey: NAVIGATE,
    workspaceId: "w1",
  });

const pendingRows = () =>
  db.select().from(runRequests).where(eq(runRequests.status, "pending"));

test("a tool nobody asks about is allowed, and an asked one waits on a request the server opened", async () => {
  const runId = await start();
  expect(
    await gate.evaluate(system, {
      input: { command: "ls" },
      runId,
      toolKey: "bash",
      toolUseId: "b1",
    })
  ).toEqual({ action: "allow" });
  await db.insert(agentToolRules).values({
    agentId,
    id: "r1",
    mode: "ask",
    toolKey: "bash",
    updatedAt: new Date(now).toISOString(),
    updatedBy: "u1",
    workspaceId: "w1",
  });
  const decision = await gate.evaluate(system, {
    input: { command: "ls" },
    runId,
    toolKey: "bash",
    toolUseId: "b2",
  });
  expect(decision).toMatchObject({ action: "wait", requestKind: "approval" });
  expect(await pendingRows()).toHaveLength(1);
});

test("an unflagged client learns only whether to ask, and nothing is opened", async () => {
  const runId = await start();
  expect(
    await gate.required(system, {
      runId,
      toolKey: "harbourmaster/browser_snapshot",
    })
  ).toBe(false);
  // An old client sends no input, so a tool with input rules always asks.
  expect(await gate.required(system, { runId, toolKey: NAVIGATE })).toBe(true);
  expect(await pendingRows()).toHaveLength(0);
});

test("an allowed input-rule call gets an intent that is consumed once, and two identical calls need two intents", async () => {
  // An agent that already existed: new destinations are off.
  await setConfig({});
  const runId = await start();
  const first = await navigate(runId, "https://example.com/a", "t1");
  const second = await navigate(runId, "https://example.com/a", "t2");
  expect(first).toMatchObject({ action: "allow" });
  expect(second).toMatchObject({ action: "allow" });
  expect(first).toHaveProperty("intentId");
  expect(await consume(runId, "https://example.com/a")).not.toBeNull();
  expect(await consume(runId, "https://example.com/a")).not.toBeNull();
  expect(await consume(runId, "https://example.com/a")).toBeNull();
  // Another input finds no intent.
  await navigate(runId, "https://example.com/a", "t3");
  expect(await consume(runId, "https://example.com/b")).toBeNull();
});

test("an expired intent is not consumed", async () => {
  const runId = await start();
  await navigate(runId, "https://example.com/");
  now += 11 * 60 * 1000;
  expect(await consume(runId, "https://example.com/")).toBeNull();
});

test("a new destination waits; the request names the origin but holds no input; approval makes one intent live", async () => {
  await setConfig({ browserNewDestinations: true });
  visited = ["https://known.example"];
  const runId = await start();
  await browserState(runId);
  expect(
    await navigate(runId, "https://known.example/page", "t0")
  ).toMatchObject({ action: "allow" });
  const decision = await navigate(runId, "https://new.example/login?token=x");
  if (decision.action !== "wait") {
    throw new Error("expected a wait");
  }
  const [row] = await db
    .select()
    .from(runRequests)
    .where(eq(runRequests.id, decision.requestId));
  const display = JSON.parse(row?.display ?? "{}");
  expect(display.input).toEqual({});
  expect(display.summary).toContain("https://new.example");
  expect(row?.display).not.toContain("token=x");
  const [staged] = await db
    .select()
    .from(browserIntents)
    .where(eq(browserIntents.requestId, decision.requestId));
  expect(staged?.status).toBe("void");
  expect(staged?.effectEnc).not.toContain("new.example");
  // Nothing is consumable before the person answers.
  expect(await consume(runId, "https://new.example/login?token=x")).toBeNull();
  await approve(decision.requestId);
  expect(
    await consume(runId, "https://new.example/login?token=x")
  ).not.toBeNull();
  expect(await consume(runId, "https://new.example/login?token=x")).toBeNull();
});

test("a denied wait leaves its intent void", async () => {
  await setConfig({ browserNewDestinations: true });
  const runId = await start();
  const decision = await navigate(runId, "https://new.example/");
  if (decision.action !== "wait") {
    throw new Error("expected a wait");
  }
  await requests.answer(member, {
    answer: { decision: "deny" },
    requestId: decision.requestId,
    via: "web",
  });
  expect(await consume(runId, "https://new.example/")).toBeNull();
});

test("identical waits of one run combine into one request, with an intent each", async () => {
  await setConfig({ browserNewDestinations: true });
  const runId = await start();
  const first = await navigate(runId, "https://new.example/", "t1");
  const again = await navigate(runId, "https://new.example/", "t1");
  const second = await navigate(runId, "https://new.example/", "t2");
  expect(again).toEqual(first);
  expect(second).toEqual(first);
  expect(await pendingRows()).toHaveLength(1);
  if (first.action !== "wait") {
    throw new Error("expected a wait");
  }
  await approve(first.requestId);
  expect(await consume(runId, "https://new.example/")).not.toBeNull();
  expect(await consume(runId, "https://new.example/")).not.toBeNull();
  expect(await consume(runId, "https://new.example/")).toBeNull();
});

test("a managed run's identical calls each get their own request, so each tool use is confirmed", async () => {
  await db
    .update(agentRows)
    .set({
      runtime: "managed",
      runtimeConfig: JSON.stringify({ browserNewDestinations: true }),
    })
    .where(eq(agentRows.id, agentId));
  const runId = await start();
  const first = await navigate(runId, "https://new.example/", "t1");
  const second = await navigate(runId, "https://new.example/", "t2");
  expect(first).not.toEqual(second);
  expect(await pendingRows()).toHaveLength(2);
});

test("a client that sends no input waits, and even an approval leaves nothing to consume", async () => {
  const runId = await start();
  const decision = await gate.evaluate(system, {
    runId,
    toolKey: NAVIGATE,
    toolUseId: "old",
  });
  if (decision.action !== "wait") {
    throw new Error("expected a wait");
  }
  await approve(decision.requestId);
  expect(await consume(runId, "https://example.com/")).toBeNull();
  expect(await db.select().from(browserIntents)).toHaveLength(0);
});

test("accepting a dialog waits; dismissing it is allowed", async () => {
  const runId = await start();
  const dialog = (action: string, toolUseId: string) =>
    gate.evaluate(system, {
      input: { action, dialogId: "d1" },
      runId,
      toolKey: "harbourmaster/browser_dialog",
      toolUseId,
    });
  expect(await dialog("accept", "a")).toMatchObject({ action: "wait" });
  expect(await dialog("dismiss", "b")).toMatchObject({ action: "allow" });
});

test("late discovery reuses its request per run and origin, and the approval is consumed by one navigation", async () => {
  const runId = await start();
  const first = await gate.lateOrigin(system, {
    origin: "https://popup.example",
    runId,
  });
  const second = await gate.lateOrigin(system, {
    origin: "https://popup.example",
    runId,
  });
  expect(second).toEqual(first);
  expect(await pendingRows()).toHaveLength(1);
  await approve(first.requestId);
  const take = () =>
    intents.consumeOrigin({
      origin: "https://popup.example",
      runId,
      workspaceId: "w1",
    });
  expect(await take()).not.toBeNull();
  expect(await take()).toBeNull();
});

test("a navigation to a late-discovered origin waits on that request, and its approval allows one navigation", async () => {
  await setConfig({ browserNewDestinations: true });
  const runId = await start();
  const late = await gate.lateOrigin(system, {
    origin: "https://popup.example",
    runId,
  });
  // Pending: the agent's navigation there shares the page's request.
  expect(await navigate(runId, "https://popup.example/a", "n0")).toEqual({
    action: "wait",
    requestId: late.requestId,
    requestKind: "approval",
  });
  expect(await pendingRows()).toHaveLength(1);
  await approve(late.requestId);
  const allowed = await navigate(runId, "https://popup.example/a", "n1");
  expect(allowed).toMatchObject({ action: "allow" });
  expect((allowed as { intentId?: string }).intentId).toBeString();
  expect(await pendingRows()).toHaveLength(0);
  // Consumed once: the next navigation there asks a person again.
  const again = await navigate(runId, "https://popup.example/b", "n2");
  expect(again).toMatchObject({ action: "wait" });
  expect((again as { requestId?: string }).requestId).not.toBe(late.requestId);
  expect(
    await intents.consumeOrigin({
      origin: "https://popup.example",
      runId,
      workspaceId: "w1",
    })
  ).toBeNull();
});

test("a wait whose browser session is lost resolves cancelled and voids its intents", async () => {
  await setConfig({ browserNewDestinations: true });
  visited = ["https://example.com"];
  const runId = await start();
  const conversationId = await browserState(runId);
  expect(await navigate(runId, "https://example.com/", "t0")).toMatchObject({
    action: "allow",
  });
  const decision = await navigate(runId, "https://new.example/", "t1");
  if (decision.action !== "wait") {
    throw new Error("expected a wait");
  }
  expect(await gate.loseSession({ conversationId, workspaceId: "w1" })).toBe(1);
  const outcome = await requests.outcome(member, decision.requestId);
  expect(outcome?.status).toBe("cancelled");
  await expect(approve(decision.requestId)).rejects.toThrow();
  expect(await consume(runId, "https://new.example/")).toBeNull();
  // The earlier allowed call's tab is gone too.
  expect(await consume(runId, "https://example.com/")).toBeNull();
});

test("fill_secret needs a granted env secret with hosts, always asks and can't be always allowed", async () => {
  const runId = await start();
  const fill = (toolUseId: string) =>
    gate.evaluate(system, {
      input: { ref: "r1", secret: "SITE_PASSWORD" },
      runId,
      toolKey: "harbourmaster/browser_fill_secret",
      toolUseId,
    });
  // Model-controlled input is denied with a reason, never thrown.
  expect(await fill("f0")).toEqual({
    action: "deny",
    reason: expect.stringContaining("not granted"),
  });
  granted = [{ hosts: ["login.example"], name: "SITE_PASSWORD" }];
  const decision = await fill("f1");
  if (decision.action !== "wait") {
    throw new Error("expected a wait");
  }
  await expect(
    approve(decision.requestId, "always_allow")
  ).rejects.toMatchObject({ code: "invalid" });
  await expect(
    requests.setRule(member, {
      agentId,
      mode: "allow",
      toolKey: "harbourmaster/browser_fill_secret",
    })
  ).rejects.toMatchObject({ code: "invalid" });
  await approve(decision.requestId);
  expect(
    await intents.consume({
      grantEpoch: null,
      input: { input: { ref: "r1", secret: "SITE_PASSWORD" }, revision: "r" },
      runId,
      toolKey: "harbourmaster/browser_fill_secret",
      workspaceId: "w1",
    })
  ).not.toBeNull();
});

test("Always allow on navigate does not skip the new-destination rule", async () => {
  await setConfig({ browserNewDestinations: true });
  const runId = await start();
  const first = await navigate(runId, "https://new.example/", "t1");
  if (first.action !== "wait") {
    throw new Error("expected a wait");
  }
  await approve(first.requestId, "always_allow");
  expect(await navigate(runId, "https://other.example/", "t2")).toMatchObject({
    action: "wait",
  });
});

test("browser rule changes are refused over OAuth, API keys and desk keys", async () => {
  for (const via of ["oauth", "api_key", "slack"] as const) {
    const key = { ...member, isAdmin: true, via } as Principal;
    // biome-ignore lint/performance/noAwaitInLoops: one principal at a time
    await expect(
      requests.setRule(key, { agentId, mode: "ask", toolKey: NAVIGATE })
    ).rejects.toThrow();
    await expect(
      requests.removeRule(key, { agentId, toolKey: NAVIGATE })
    ).rejects.toThrow();
  }
  await requests.setRule(member, { agentId, mode: "ask", toolKey: NAVIGATE });
  expect(await requests.listRules(member, { agentId })).toHaveLength(1);
});

test("Always allow on a browser approval is refused from a key acting for the member", async () => {
  await setConfig({ browserNewDestinations: true });
  const runId = await start();
  const decision = await navigate(runId, "https://new.example/");
  if (decision.action !== "wait") {
    throw new Error("expected a wait");
  }
  await expect(
    requests.answer({ ...member, via: "api_key" } as Principal, {
      answer: { decision: "always_allow" },
      requestId: decision.requestId,
      via: "web",
    })
  ).rejects.toThrow();
});

test("a takeover goes through the gate: the browser when the agent has no computer, refused on the VM", async () => {
  const runId = await start();
  const decision = await gate.evaluate(system, {
    input: { reason: "Log in please" },
    kind: "custom_tool",
    runId,
    toolKey: "request_human_takeover",
    toolUseId: "k1",
  });
  if (decision.action !== "wait") {
    throw new Error("expected a wait");
  }
  expect(decision.requestKind).toBe("takeover");
  const [row] = await db
    .select()
    .from(runRequests)
    .where(eq(runRequests.id, decision.requestId));
  expect(JSON.parse(row?.display ?? "{}").target).toMatchObject({
    backend: "browser_run",
    kind: "browser",
  });
});

test("a takeover of a VM browser is refused", async () => {
  await setConfig({ browserLocation: "vm" });
  const runId = await start();
  await expect(
    gate.evaluate(system, {
      input: { reason: "Log in please", target: "browser" },
      kind: "custom_tool",
      runId,
      toolKey: "request_human_takeover",
      toolUseId: "k2",
    })
  ).rejects.toMatchObject({ code: "conflict" });
});

test("shared mode without a grant waits on a tab grant", async () => {
  await setConfig({
    browserLocation: "machine",
    browserMachineId: "m1",
    browserMode: "shared_tab",
  });
  const runId = await start();
  expect(
    await gate.evaluate(system, {
      input: {},
      runId,
      toolKey: "harbourmaster/browser_tabs",
      toolUseId: "g1",
    })
  ).toMatchObject({ action: "wait", requestKind: "browser_grant" });
});

test("a big input passes for other tools and is denied for browser tools", async () => {
  const runId = await start();
  const big = { text: "a".repeat(70_000) };
  expect(
    await gate.evaluate(system, {
      input: big,
      runId,
      toolKey: "write",
      toolUseId: "w1",
    })
  ).toEqual({ action: "allow" });
  expect(
    await gate.evaluate(system, {
      input: big,
      runId,
      toolKey: "harbourmaster/browser_type",
      toolUseId: "w2",
    })
  ).toEqual({ action: "deny", reason: expect.stringContaining("bytes") });
});

test("an intent is bound to the grant epoch it was approved under", async () => {
  const runId = await start();
  const run = (await runs.getRun(member, runId)) as { sessionId: string };
  const base = {
    conversationId: run.sessionId,
    documentId: null,
    effect: { kind: "browser_type" },
    input: { text: "hi" },
    kind: "call" as const,
    runId,
    tabId: null,
    toolKey: "harbourmaster/browser_type",
    workspaceId: "w1",
  };
  const take = (grantEpoch: number | null) =>
    intents.consume({ ...base, grantEpoch });
  await intents.mint({ ...base, grantEpoch: 3, requestId: null });
  expect(await take(4)).toBeNull();
  expect(await take(null)).toBeNull();
  expect(await take(3)).not.toBeNull();
});

test("a call staged while a tab grant is pending is usable only under the epoch the grant binds", async () => {
  await setConfig({
    browserLocation: "machine",
    browserMachineId: "m1",
    browserMode: "shared_tab",
  });
  const runId = await start();
  const decision = await gate.evaluate(system, {
    input: {},
    runId,
    toolKey: "harbourmaster/browser_tabs",
    toolUseId: "g1",
  });
  if (decision.action !== "wait") {
    throw new Error("expected a wait");
  }
  await intents.activate({
    grantEpoch: 5,
    requestId: decision.requestId,
    workspaceId: "w1",
  });
  const take = (grantEpoch: number | null) =>
    intents.consume({
      grantEpoch,
      input: {},
      runId,
      toolKey: "harbourmaster/browser_tabs",
      workspaceId: "w1",
    });
  expect(await take(null)).toBeNull();
  expect(await take(4)).toBeNull();
  expect(await take(5)).not.toBeNull();
});
