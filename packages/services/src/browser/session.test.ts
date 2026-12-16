import { beforeEach, expect, test } from "bun:test";
import type {
  DriverEndReason,
  DriverScope,
  EngineCommand,
  EngineResult,
} from "@repo/browser-engine";
import { sqliteAtomic } from "@repo/db/atomic";
import { agents as agentRows } from "@repo/db/schema/agents";
import { browserStates } from "@repo/db/schema/browser";
import { events as eventRows } from "@repo/db/schema/events";
import { runRequests } from "@repo/db/schema/requests";
import { runs as runRows } from "@repo/db/schema/runs";
import { workspaces } from "@repo/db/schema/workspaces";
import { migrated } from "@repo/db/test-db";
import { createMasker } from "@repo/protocol/masker";
import { and, eq } from "drizzle-orm";
import { createAgentsService } from "../agents.ts";
import { ForbiddenError } from "../authz.ts";
import { ServiceError } from "../errors.ts";
import { createEventsService } from "../events.ts";
import { memoryLibraryBlobs } from "../library/memory.ts";
import { createLibraryService } from "../library.ts";
import { createRequestsService } from "../requests.ts";
import type { RuntimeAdapter } from "../runs/types.ts";
import { createRunsService } from "../runs.ts";
import { createSecretsService } from "../secrets.ts";
import type { Principal } from "../workspaces.ts";
import { SYSTEM_PRINCIPAL as system } from "../workspaces.ts";
import { createBrowserStateStore } from "./browser-state.ts";
import { createBrowserCaptures } from "./captures.ts";
import { createBrowserGate } from "./gate.ts";
import { createBrowserIntents } from "./intents.ts";
import {
  type BrowserRunHost,
  type BrowserRunPolicy,
  memoryBrowserObjects,
} from "./ports.ts";
import { createBrowserSessions } from "./session.ts";

const SECRETS_KEY = btoa(String.fromCharCode(...new Uint8Array(32).fill(7)));
const member = {
  kind: "user",
  userId: "u1",
  via: "session",
  workspaceId: "w1",
} as const;
const other = { ...member, userId: "u2" } as const;

interface HostCall {
  command?: EngineCommand;
  method: string;
  policy?: BrowserRunPolicy;
  reason?: DriverEndReason;
  scope?: DriverScope;
}

const fakeHost = () => {
  const calls: HostCall[] = [];
  let claimant: string | null = null;
  const state: {
    answer: (command: EngineCommand) => EngineResult;
  } = {
    answer: (command) => ({
      newOrigins: [],
      outcome:
        command.tool === "browser_navigate"
          ? {
              documentId: "d1",
              ok: true,
              origin: "https://example.com",
              summary: "Secret Page Title",
              tabId: "t1",
            }
          : { documentId: "d1", ok: true, tabId: "t1" },
    }),
  };
  const host: BrowserRunHost = {
    capabilities: (scope) => {
      calls.push({ method: "capabilities", scope });
      return Promise.resolve({
        enforcement: "enforced",
        operations: ["browser_navigate"],
        popupsAttached: true,
        recording: "idle",
        restore: "fresh",
        takeover: true,
      });
    },
    claim: (scope, policy, userId) => {
      calls.push({ method: "claim", policy, scope });
      claimant = userId;
      return Promise.resolve({ ok: true });
    },
    claimant: () => Promise.resolve(claimant),
    end: (scope, reason) => {
      calls.push({ method: "end", reason, scope });
      return Promise.resolve();
    },
    execute: (scope, policy, command) => {
      calls.push({ command, method: "execute", policy, scope });
      return Promise.resolve(state.answer(command));
    },
    handBack: () => {
      calls.push({ method: "handBack" });
      const held = claimant;
      claimant = null;
      return Promise.resolve({ claimant: held });
    },
    liveView: () =>
      Promise.resolve({
        expiresAt: "2026-12-16T01:00:00.000Z",
        url: "https://live.example/view",
      }),
    open: (scope, policy) => {
      calls.push({ method: "open", policy, scope });
      return Promise.resolve({ resumed: false });
    },
    release: (scope) => {
      calls.push({ method: "release", scope });
      return Promise.resolve();
    },
    save: () => {
      calls.push({ method: "save" });
      return Promise.resolve({ reason: "unchanged", saved: false });
    },
  };
  return { calls, host, state };
};

let db: ReturnType<typeof migrated>;
let now: number;
let agentId: string;
let runs: ReturnType<typeof createRunsService>;
let secrets: ReturnType<typeof createSecretsService>;
let library: ReturnType<typeof createLibraryService>;
let requests: ReturnType<typeof createRequestsService>;
let sessionsApi: ReturnType<typeof createBrowserSessions>;
let events: ReturnType<typeof createEventsService>;
let fake: ReturnType<typeof fakeHost>;

beforeEach(async () => {
  db = migrated();
  now = Date.parse("2026-12-16T00:00:00Z");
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
  events = createEventsService({ blobs, db });
  const adapter = (kind: "cloud" | "managed"): RuntimeAdapter => ({
    cancel: () => Promise.resolve(),
    dispatch: () => Promise.resolve(),
    kind,
    resume: () => Promise.resolve(),
  });
  const atomic = sqliteAtomic(db);
  runs = createRunsService({
    adapters: [adapter("cloud"), adapter("managed")],
    atomic,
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
  const intents = createBrowserIntents({
    atomic,
    clock,
    db,
    secretsKey: SECRETS_KEY,
  });
  requests = createRequestsService({
    atomic,
    browserIntents: intents,
    clock,
    db,
    events,
    runs,
    secrets: { maskerFor: () => Promise.resolve(createMasker({})) },
  });
  const objects = memoryBrowserObjects();
  const states = createBrowserStateStore({
    atomic,
    clock,
    db,
    objects,
    secretsKey: SECRETS_KEY,
  });
  secrets = createSecretsService({
    atomic,
    clock,
    db,
    events,
    secretsKey: SECRETS_KEY,
  });
  library = createLibraryService({
    atomic,
    blobs: memoryLibraryBlobs(),
    clock,
    db,
    events,
  });
  const gate = createBrowserGate({
    clock,
    db,
    intents,
    library,
    requests,
    secrets,
    states,
  });
  fake = fakeHost();
  sessionsApi = createBrowserSessions({
    atomic,
    captures: createBrowserCaptures({
      atomic,
      clock,
      db,
      library: { write: () => Promise.reject(new Error("unused")) },
      objects,
    }),
    clock,
    db,
    events,
    gate,
    hosts: { browser_run: fake.host },
    intents,
    library,
    objects,
    secrets,
    states,
  });
  // Both listeners, as compose registers them.
  runs.onEvent(sessionsApi.onEvent);
  events.onAppend(sessionsApi.onEvent);
  await setConfig({ browserNewDestinations: false });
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
  const row = await runs.getRun(member, run.runId);
  return {
    conversationId: (row as { sessionId: string }).sessionId,
    principal: {
      agentId,
      kind: "run",
      runId: run.runId,
      workspaceId: "w1",
    } as const,
    runId: run.runId,
  };
};

const stateRows = () => db.select().from(browserStates);
const callsOf = (method: string) =>
  fake.calls.filter((call) => call.method === method);
const audits = () =>
  db.select().from(eventRows).where(eq(eventRows.type, "browser.action"));

const snapshot = (principal: Principal) =>
  sessionsApi.call(principal, { input: {}, tool: "browser_snapshot" });
const navigate = (principal: Principal, url: string) =>
  sessionsApi.call(principal, { input: { url }, tool: "browser_navigate" });

test("only a live run of an active agent with its browser on gets in", async () => {
  const { principal, runId } = await start();
  expect((await snapshot(member)).outcome).toMatchObject({
    code: "denied",
    ok: false,
  });
  expect(
    (await snapshot({ ...principal, runId: "missing" })).outcome
  ).toMatchObject({ code: "denied" });

  await setConfig({ browser: false });
  expect((await snapshot(principal)).outcome).toMatchObject({
    code: "denied",
  });
  await setConfig({});
  await db
    .update(agentRows)
    .set({ status: "archived" })
    .where(eq(agentRows.id, agentId));
  expect((await snapshot(principal)).outcome).toMatchObject({
    code: "denied",
  });
  await db
    .update(agentRows)
    .set({ status: "active" })
    .where(eq(agentRows.id, agentId));
  await db.update(runRows).set({ status: "done" }).where(eq(runRows.id, runId));
  expect((await snapshot(principal)).outcome).toMatchObject({
    code: "denied",
  });

  expect(fake.calls).toEqual([]);
  expect(await stateRows()).toEqual([]);
  // Refusals of a known run are audited; the unknown run and the member are not.
  expect((await audits()).map((row) => row.runId)).toEqual([
    runId,
    runId,
    runId,
  ]);
});

test("the first call pins location and mode, and a change ends the old browser", async () => {
  const { principal } = await start();
  expect((await snapshot(principal)).outcome).toMatchObject({ ok: true });
  const [pinned] = await stateRows();
  expect(pinned).toMatchObject({
    backend: "browser_run",
    claimRunId: principal.runId,
    location: "browser_run",
    mode: "private",
  });

  await setConfig({ browserLocation: "vm" });
  // The VM has no host in this deployment, so it answers offline.
  expect((await snapshot(principal)).outcome).toMatchObject({
    code: "offline",
  });
  expect(callsOf("end").map((call) => call.reason)).toEqual([
    "settings_changed",
  ]);
  const rows = await stateRows();
  expect(rows.map((row) => row.backend)).toEqual(["vm"]);
});

test("the driver gets the row's generation and the run in its engine scope", async () => {
  const { principal } = await start();
  await snapshot(principal);
  const [row] = await stateRows();
  const [execute] = callsOf("execute");
  expect(execute?.scope).toMatchObject({
    generation: row?.generation,
    grantEpoch: 0,
    machineId: null,
    profileId: null,
    runId: principal.runId,
    stateId: row?.id,
  });
  expect(execute?.command?.scope).toEqual({
    backend: "browser_run",
    conversationId: row?.conversationId as string,
    generation: row?.generation as number,
    grantEpoch: 0,
    runId: principal.runId,
  });
  expect(execute?.command?.deadlineMs).toBe(now + 15_000);
});

test("capabilities with no browser yet open nothing", async () => {
  const { principal } = await start();
  const { outcome } = await sessionsApi.call(principal, {
    input: {},
    tool: "browser_capabilities",
  });
  expect(outcome).toMatchObject({
    durability: "none",
    location: "browser_run",
    loginUserId: null,
    mode: "private",
    ok: true,
    takeover: true,
  });
  expect(callsOf("open")).toEqual([]);
  expect(await stateRows()).toEqual([]);
});

test("an input-dependent call needs an intent, and each intent is used once", async () => {
  await setConfig({ browserNewDestinations: true });
  const { principal } = await start();
  const url = "https://new.example/path";

  // No intent: the gate opens a request and the call fails closed.
  const first = await navigate(principal, url);
  expect(first.outcome).toMatchObject({ code: "approval_required" });
  const { requestId } = first.outcome as { requestId?: string };
  expect(requestId).toBeString();
  expect(callsOf("execute")).toEqual([]);
  expect(
    await sessionsApi.waitsPending({
      conversationId: (await stateRowsConversation(principal.runId)) ?? "",
      workspaceId: "w1",
    })
  ).toBe(true);

  await requests.answer(member, {
    answer: { decision: "allow_once" },
    requestId: requestId as string,
    via: "web",
  });
  expect((await navigate(principal, url)).outcome).toMatchObject({ ok: true });
  const [execute] = callsOf("execute");
  expect(execute?.command?.navigationAuthorized).toBe(true);
  expect(execute?.policy?.approvedOrigins).toContain("https://new.example");

  // The intent is spent: the same call asks again.
  const third = await navigate(principal, url);
  expect(third.outcome).toMatchObject({ code: "approval_required" });
  expect((third.outcome as { requestId?: string }).requestId).not.toBe(
    requestId
  );
  expect(callsOf("execute")).toHaveLength(1);
});

test("retries while a request is pending still need one approval per call", async () => {
  await setConfig({ browserNewDestinations: true });
  const { principal } = await start();
  const url = "https://new.example/path";
  const first = await navigate(principal, url);
  const second = await navigate(principal, url);
  const { requestId } = first.outcome as { requestId?: string };
  expect((second.outcome as { requestId?: string }).requestId).toBe(requestId);
  await requests.answer(member, {
    answer: { decision: "allow_once" },
    requestId: requestId as string,
    via: "web",
  });
  for (const _ of [1, 2, 3]) {
    // biome-ignore lint/performance/noAwaitInLoops: calls in order
    await navigate(principal, url);
  }
  expect(callsOf("execute")).toHaveLength(1);
});

test("a host failure on a location change still answers a code", async () => {
  const { principal } = await start();
  await snapshot(principal);
  fake.host.end = () => Promise.reject(new Error("host text"));
  await setConfig({ browserLocation: "vm" });
  expect((await snapshot(principal)).outcome).toMatchObject({
    code: "offline",
  });
  fake.host.capabilities = () => Promise.reject(new Error("host text"));
  await setConfig({});
  const { outcome } = await sessionsApi.call(principal, {
    input: {},
    tool: "browser_capabilities",
  });
  expect(outcome).toMatchObject({ code: "outcome_unknown" });
  expect(JSON.stringify(outcome)).not.toContain("host text");
});

const stateRowsConversation = async (runId: string) => {
  const [run] = await db
    .select({ sessionId: runRows.sessionId })
    .from(runRows)
    .where(eq(runRows.id, runId));
  return run?.sessionId;
};

test("late discovery opens one request, reuses it, and its approval is used once", async () => {
  const { principal } = await start();
  const late = "https://late.example";
  fake.state.answer = () => ({
    newOrigins: [],
    outcome: {
      code: "approval_required",
      message: "engine text",
      ok: false,
      origin: late,
    },
  });
  const click = () =>
    sessionsApi.call(principal, {
      input: { ref: "r1" },
      tool: "browser_click",
    });
  const first = await click();
  const second = await click();
  expect(first.outcome).toMatchObject({
    code: "approval_required",
    origin: late,
  });
  const { requestId } = first.outcome as { requestId?: string };
  expect(requestId).toBeString();
  expect((second.outcome as { requestId?: string }).requestId).toBe(requestId);
  expect(
    await db.select().from(runRequests).where(eq(runRequests.status, "pending"))
  ).toHaveLength(1);

  await requests.answer(member, {
    answer: { decision: "allow_once" },
    requestId: requestId as string,
    via: "web",
  });
  fake.state.answer = () => ({
    newOrigins: [late],
    outcome: {
      documentId: "d2",
      navigation: "new_document",
      ok: true,
      pendingDialogId: null,
      tabId: "t1",
    },
  });
  expect((await click()).outcome).toMatchObject({ ok: true });
  expect((await click()).outcome).toMatchObject({ ok: true });
  const policies = callsOf("execute").map(
    (call) => call.policy?.approvedOrigins
  );
  expect(policies.slice(-2)).toEqual([[late], []]);
});

test("a late-discovery approval lets the agent's retry navigate there once, with no second request", async () => {
  await setConfig({ browserNewDestinations: true });
  const { principal } = await start();
  const late = "https://late.example";
  fake.state.answer = (command) => ({
    newOrigins: [],
    outcome:
      command.tool === "browser_click"
        ? {
            code: "approval_required",
            message: "engine text",
            ok: false,
            origin: late,
          }
        : { documentId: "d2", ok: true, origin: late, tabId: "t1" },
  });
  const clicked = await sessionsApi.call(principal, {
    input: { ref: "r1" },
    tool: "browser_click",
  });
  const { requestId } = clicked.outcome as { requestId?: string };
  // While pending, navigating there waits on the same request.
  expect(
    (
      (await navigate(principal, `${late}/next`)).outcome as {
        requestId?: string;
      }
    ).requestId
  ).toBe(requestId);
  await requests.answer(member, {
    answer: { decision: "allow_once" },
    requestId: requestId as string,
    via: "web",
  });
  expect((await navigate(principal, `${late}/next`)).outcome).toMatchObject({
    ok: true,
  });
  expect(
    await db.select().from(runRequests).where(eq(runRequests.status, "pending"))
  ).toHaveLength(0);
  // Used once: another navigation there asks again.
  expect((await navigate(principal, `${late}/again`)).outcome).toMatchObject({
    code: "approval_required",
  });
  expect(callsOf("execute").map((call) => call.command?.tool)).toEqual([
    "browser_click",
    "browser_navigate",
  ]);
});

test("a browser that fails to open keeps the approval for the retry", async () => {
  await setConfig({ browserNewDestinations: true });
  const { principal } = await start();
  const url = "https://new.example/path";
  const first = await navigate(principal, url);
  await requests.answer(member, {
    answer: { decision: "allow_once" },
    requestId: (first.outcome as { requestId: string }).requestId,
    via: "web",
  });
  const { open } = fake.host;
  fake.host.open = () =>
    Promise.resolve({ code: "busy", message: "busy", ok: false });
  expect((await navigate(principal, url)).outcome).toMatchObject({
    code: "busy",
  });
  fake.host.open = open;
  expect((await navigate(principal, url)).outcome).toMatchObject({ ok: true });
  expect(callsOf("execute")).toHaveLength(1);
  // Spent now: the same call asks again.
  expect((await navigate(principal, url)).outcome).toMatchObject({
    code: "approval_required",
  });
});

test("a run end through the runs service fences the run and releases the browser once", async () => {
  const { principal, runId } = await start();
  await snapshot(principal);
  await runs.completeRun(system, runId, { status: "done" });
  expect(callsOf("release")).toHaveLength(1);
  // The second listener (and any repeat) finds the claim gone.
  const [ended] = await db
    .select()
    .from(eventRows)
    .where(and(eq(eventRows.runId, runId), eq(eventRows.type, "run.finished")));
  expect(ended).toBeDefined();
  await sessionsApi.onEvent({
    actor: { id: "system", kind: "system" },
    agentId,
    createdAt: new Date(now).toISOString(),
    id: "e1",
    payload: {},
    payloadRef: null,
    runId,
    seq: null,
    sessionId: null,
    type: "run.finished",
    workspaceId: "w1",
  });
  const [row] = await stateRows();
  expect(row).toMatchObject({ claimRunId: null, grantEpoch: 0, runFence: 1 });
  expect(callsOf("release")).toHaveLength(1);
  expect(callsOf("release")[0]?.scope?.runId).toBe(runId);
});

test("the tick finishes a run end the listeners missed", async () => {
  const { principal, runId } = await start();
  await snapshot(principal);
  await db
    .update(runRows)
    .set({ status: "failed" })
    .where(eq(runRows.id, runId));
  await sessionsApi.tick();
  await sessionsApi.tick();
  const [row] = await stateRows();
  expect(row).toMatchObject({ claimRunId: null, runFence: 1 });
  expect(callsOf("release")).toHaveLength(1);
});

test("a peer run never reaches the conversation's browser", async () => {
  const { conversationId, runId } = await start();
  const iso = new Date(now).toISOString();
  await db.insert(runRows).values({
    actorId: "conn1",
    actorKind: "peer",
    agentId,
    createdAt: iso,
    id: "peer-run",
    inputText: "hi",
    sessionId: conversationId,
    status: "running",
    workspaceId: "w1",
  });
  await db.insert(runRows).values({
    actorId: agentId,
    actorKind: "agent",
    agentId,
    createdAt: iso,
    id: "peer-child",
    inputText: "hi",
    parentRunId: "peer-run",
    sessionId: conversationId,
    status: "running",
    workspaceId: "w1",
  });
  await db.update(runRows).set({ status: "done" }).where(eq(runRows.id, runId));
  for (const id of ["peer-run", "peer-child"]) {
    const principal = { agentId, kind: "run", runId: id, workspaceId: "w1" };
    // biome-ignore lint/performance/noAwaitInLoops: two runs, in order
    expect((await snapshot(principal as Principal)).outcome).toMatchObject({
      code: "denied",
    });
    expect(
      (
        await sessionsApi.call(principal as Principal, {
          input: {},
          tool: "browser_capabilities",
        })
      ).outcome
    ).toMatchObject({ code: "denied" });
  }
  expect(fake.calls).toEqual([]);
  expect(await stateRows()).toEqual([]);
});

test("the audit row names the action and host, never the URL or the page", async () => {
  const { principal } = await start();
  await navigate(principal, "https://example.com/private/path?token=abc");
  const [row] = await audits();
  expect(row?.payload).toBeDefined();
  const payload = JSON.parse(row?.payload as string);
  expect(payload).toEqual({
    action: "browser_navigate",
    host: "example.com",
    mode: "private",
    outcome: "success",
    reason: "dispatched",
  });
  expect(row?.payload).not.toContain("/private");
  expect(row?.payload).not.toContain("Secret Page Title");
});

test("a screenshot is stored as a capture and returns its bytes", async () => {
  const { principal } = await start();
  const bytes = new Uint8Array([137, 80, 78, 71]);
  fake.state.answer = () => ({
    capture: { bytes, kind: "screenshot", mimeType: "image/png" },
    newOrigins: [],
    outcome: { ok: true, tabId: "t1" },
  });
  const result = await sessionsApi.call(principal, {
    input: {},
    tool: "browser_screenshot",
  });
  expect(result.image).toEqual({ bytes, mimeType: "image/png" });
  expect(result.outcome).toMatchObject({
    capture: { byteSize: 4, mimeType: "image/png" },
    ok: true,
  });
});

test("forget ends the browser and deletes its state, for a member who can read it", async () => {
  const { conversationId, principal } = await start();
  await snapshot(principal);
  expect(await sessionsApi.status(member, conversationId)).toMatchObject({
    backend: "browser_run",
    durability: "none",
  });
  await expect(sessionsApi.forget(principal, conversationId)).rejects.toThrow(
    ForbiddenError
  );
  await sessionsApi.forget(member, conversationId);
  expect(callsOf("end").map((call) => call.reason)).toEqual(["forgotten"]);
  expect(await stateRows()).toEqual([]);
  expect(await sessionsApi.status(member, conversationId)).toBeNull();
});

test("ending a conversation never throws into the archive", async () => {
  const { conversationId, principal } = await start();
  await snapshot(principal);
  fake.host.end = () => Promise.reject(new Error("host down"));
  await sessionsApi.endConversation({
    cause: "conversation_archived",
    conversationId,
    workspaceId: "w1",
  });
  expect(await stateRows()).toEqual([]);
});

test("archiving the agent ends its browsers", async () => {
  const { principal } = await start();
  await snapshot(principal);
  await createAgentsService({
    db,
    events: createEventsService({
      blobs: { get: () => Promise.resolve(null), put: () => Promise.resolve() },
      db,
    }),
  }).archive(member, agentId);
  // That events service has no listener; deliver the event as compose would.
  const [archived] = await db
    .select()
    .from(eventRows)
    .where(eq(eventRows.type, "agent.updated"));
  await sessionsApi.onEvent({
    actor: { id: "u1", kind: "user" },
    agentId,
    createdAt: archived?.createdAt as string,
    id: archived?.id as string,
    payload: { status: "archived" },
    payloadRef: null,
    runId: null,
    seq: null,
    sessionId: null,
    type: "agent.updated",
    workspaceId: "w1",
  });
  expect(callsOf("end").map((call) => call.reason)).toEqual(["ended"]);
  expect(await stateRows()).toEqual([]);
});

test("a takeover claims through the host and shows Live View to the claimant only", async () => {
  const { conversationId, principal } = await start();
  const target = { backend: "browser_run", conversationId } as const;
  await expect(sessionsApi.takeovers.claim(target, "u1")).rejects.toThrow(
    ServiceError
  );
  await requests.open(principal, {
    kind: "takeover",
    reason: "Sign in",
    runId: principal.runId,
    target: "browser",
    toolUseId: "take",
  });
  await sessionsApi.takeovers.claim(target, "u1");
  expect(callsOf("claim")).toHaveLength(1);
  expect(await sessionsApi.takeovers.claimant(target)).toBe("u1");
  expect(await sessionsApi.takeovers.liveView(member, target)).toEqual({
    expiresAt: "2026-12-16T01:00:00.000Z",
    url: "https://live.example/view",
  });
  await expect(sessionsApi.takeovers.liveView(other, target)).rejects.toThrow(
    ForbiddenError
  );
  await expect(
    sessionsApi.takeovers.liveView(principal, target)
  ).rejects.toThrow(ForbiddenError);
  await expect(
    sessionsApi.takeovers.claim({ backend: "vm", conversationId }, "u1")
  ).rejects.toThrow(ServiceError);
  await sessionsApi.takeovers.handBack(target);
  expect(await sessionsApi.takeovers.claimant(target)).toBeNull();
  const records = await audits();
  expect(records[0]?.runId).toBe(principal.runId);
  expect(records.map((r) => JSON.parse(r.payload ?? "{}").reason)).toEqual([
    "claimed",
    "handed_back",
  ]);
  expect(JSON.stringify(records)).not.toContain("live.example");
});

test("a click with an ask rule consumes one approval and audits the decision without page data", async () => {
  const { principal } = await start();
  await requests.setRule(member, {
    agentId,
    mode: "ask",
    toolKey: "harbourmaster/browser_click",
  });
  const click = () =>
    sessionsApi.call(principal, {
      input: { selector: "#private-selector" },
      tool: "browser_click",
    });
  const first = await click();
  expect(first.outcome).toMatchObject({ code: "approval_required" });
  expect(callsOf("open")).toHaveLength(0);
  await requests.answer(member, {
    answer: { decision: "allow_once" },
    requestId: (first.outcome as { requestId: string }).requestId,
    via: "web",
  });
  expect((await click()).outcome.ok).toBe(true);
  const again = await click();
  expect(again.outcome).toMatchObject({ code: "approval_required" });
  await requests.answer(member, {
    answer: { decision: "deny", note: "private-note" },
    requestId: (again.outcome as { requestId: string }).requestId,
    via: "web",
  });
  expect(callsOf("execute")).toHaveLength(1);
  const records = await audits();
  expect(records.map((row) => JSON.parse(row.payload ?? "{}").action)).toEqual([
    "browser_click",
    "grant",
    "browser_click",
    "browser_click",
    "denial",
  ]);
  expect(JSON.stringify(records)).not.toContain("private-");
});

test("session loss at open cancels outstanding browser waits", async () => {
  await setConfig({ browserNewDestinations: true });
  const { principal } = await start();
  await navigate(principal, "https://new.example/path");
  fake.host.open = async () => ({
    code: "session_lost",
    message: "lost",
    ok: false,
  });
  await snapshot(principal);
  expect((await db.select().from(runRequests))[0]?.status).toBe("cancelled");
});

test("a run ending during open prevents dispatch", async () => {
  const { principal, runId } = await start();
  fake.host.open = async () => {
    await runs.completeRun(system, runId, { status: "done" });
    return { resumed: true };
  };
  expect((await snapshot(principal)).outcome.ok).toBe(false);
  expect(callsOf("execute")).toHaveLength(0);
});

test("a Guardrails change closes the session but keeps the conversation checkpoint", async () => {
  const { principal, conversationId } = await start();
  await snapshot(principal);
  const [before] = await stateRows();
  await sessionsApi.endConversation({
    cause: "guardrails_changed",
    conversationId,
    workspaceId: "w1",
  });
  const [after] = await stateRows();
  if (!(before && after)) {
    throw new Error("Missing checkpoint");
  }
  expect(after.id).toBe(before.id);
  expect(after.generation).not.toBe(before.generation);
  expect(callsOf("save")).toHaveLength(1);
  expect(callsOf("end")).toHaveLength(1);
});

test("a missing machine assignment is refused and the uninstalled machine driver answers offline", async () => {
  const { principal } = await start();
  await setConfig({ browserLocation: "machine", browserMachineId: "other" });
  expect((await snapshot(principal)).outcome).toMatchObject({ code: "denied" });
  expect(await stateRows()).toHaveLength(0);
  expect(
    await sessionsApi.drivers("machine").open({} as DriverScope)
  ).toMatchObject({ code: "offline" });
});

test("an appended interruption releases and audits the claim once across both listeners", async () => {
  const { principal, runId } = await start();
  await snapshot(principal);
  const event = await events.append({
    actor: { id: "system", kind: "system" },
    agentId,
    runId,
    type: "run.interrupted",
    workspaceId: "w1",
  });
  await sessionsApi.onEvent(event);
  expect(callsOf("release")).toHaveLength(1);
  expect(
    (await audits()).map((row) => JSON.parse(row.payload ?? "{}").reason)
  ).toEqual(["dispatched", "run_ended"]);
});

async function approveBrowser(result: { outcome: unknown }) {
  if ((result.outcome as { code?: string }).code !== "approval_required") {
    throw new Error("Expected an approval");
  }
  const { requestId } = result.outcome as { requestId: string };
  await requests.answer(member, {
    answer: { decision: "allow_once" },
    requestId,
    via: "web",
  });
}
test("fill pins the granted env revision and rechecks run access at dispatch", async () => {
  const admin = { ...member, isAdmin: true };
  const { principal, runId } = await start();
  const name = "LOGIN_PASS";
  const fill = () =>
    sessionsApi.call(principal, {
      input: { ref: "account", secret: name },
      tool: "browser_fill_secret",
    });
  const secret = await secrets.create(admin, {
    mode: "env",
    name,
    value: "fixture-123456789",
  });
  expect((await fill()).outcome).toMatchObject({ code: "denied" });
  await secrets.grant(admin, agentId, secret.id);
  expect((await fill()).outcome).toMatchObject({ code: "denied" });
  await secrets.update(admin, secret.id, { allowedHosts: ["login.example"] });
  await approveBrowser(await fill());
  await secrets.update(admin, secret.id, { value: "rotated-123456789" });
  await approveBrowser(await fill());
  expect(callsOf("execute")).toHaveLength(0);
  await db
    .update(runRows)
    .set({ accessScope: JSON.stringify({ secrets: [] }) })
    .where(eq(runRows.id, runId));
  expect((await fill()).outcome).toMatchObject({ code: "denied" });
  await db
    .update(runRows)
    .set({ accessScope: null })
    .where(eq(runRows.id, runId));
  expect((await fill()).outcome.ok).toBe(true);
  expect(callsOf("execute")[0]?.command?.secret).toEqual({
    allowedHosts: ["login.example"],
    name,
    value: "rotated-123456789",
  });
  await secrets.update(admin, secret.id, {
    mode: "proxy",
    rules: [
      {
        header: "Authorization",
        host: "login.example",
        template: "Bearer {value}",
      },
    ],
  });
  expect((await fill()).outcome).toMatchObject({ code: "denied" });
  expect(JSON.stringify(await audits())).not.toContain("rotated");
});
test("upload checks library visibility, etag, MIME and exact approved bytes", async () => {
  const { principal } = await start();
  const path = "agents/browser/fixture.txt";
  const upload = (file = path, etag?: string) =>
    sessionsApi.call(principal, {
      input: {
        path: `/library/${file}`,
        ref: "file",
        ...(etag ? { etag } : {}),
      },
      tool: "browser_upload",
    });
  const bytes = new TextEncoder().encode("file body");
  await library.write(member, path, bytes);
  await library.write(member, "agents/other/fixture.txt", bytes);
  await library.write(member, "agents/browser/fixture.exe", bytes);
  expect((await upload("agents/other/fixture.txt")).outcome).toMatchObject({
    code: "denied",
  });
  for (const outside of [
    "agents/browser/../other/fixture.txt",
    "/agents/other/fixture.txt",
    "agents/browser/%2e%2e/other/fixture.txt",
  ]) {
    // biome-ignore lint/performance/noAwaitInLoops: one refusal per path form
    expect((await upload(outside)).outcome).toMatchObject({ code: "denied" });
  }
  expect((await upload("agents/browser/fixture.exe")).outcome).toMatchObject({
    code: "denied",
  });
  expect((await upload(path, "stale")).outcome).toMatchObject({
    code: "denied",
  });
  await approveBrowser(await upload());
  const replacement = new TextEncoder().encode("updated file");
  await library.write(member, path, replacement);
  await approveBrowser(await upload());
  expect(callsOf("execute")).toHaveLength(0);
  expect((await upload()).outcome.ok).toBe(true);
  expect(callsOf("execute")[0]?.command?.upload).toEqual({
    bytes: replacement,
    fileName: "fixture.txt",
    mimeType: "text/plain",
    sha256: (await library.versions(member, path))[0]?.sha256 ?? "",
  });
});
test("a stopped recording returns a private GIF handle only", async () => {
  const { principal } = await start();
  const stop = () =>
    sessionsApi.call(principal, {
      input: { action: "stop", recordingId: "g" },
      tool: "browser_gif",
    });
  fake.state.answer = () => ({
    capture: {
      bytes: new Uint8Array([71, 73, 70]),
      kind: "gif",
      mimeType: "image/gif",
    },
    newOrigins: [],
    outcome: { action: "stop", ok: true },
  });
  await approveBrowser(await stop());
  const result = await stop();
  expect(result.image).toBeUndefined();
  expect(result.outcome).toMatchObject({
    capture: { byteSize: 3, mimeType: "image/gif" },
    ok: true,
  });
});
