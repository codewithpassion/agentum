import { beforeEach, expect, test } from "bun:test";
import { sqliteAtomic } from "@repo/db/atomic";
import { agents as agentRows } from "@repo/db/schema/agents";
import { browserStates } from "@repo/db/schema/browser";
import { machines } from "@repo/db/schema/machines";
import { runRequests } from "@repo/db/schema/requests";
import { runs as runRows } from "@repo/db/schema/runs";
import { sessions } from "@repo/db/schema/sessions";
import { workspaces } from "@repo/db/schema/workspaces";
import {
  APPROVAL_TTL_MS,
  QUESTION_TTL_MS,
  TAKEOVER_TTL_MS,
} from "@repo/db/shared";
import { migrated } from "@repo/db/test-db";
import { createMasker } from "@repo/protocol/masker";

import { eq, sql } from "drizzle-orm";
import { createAgentsService } from "./agents.ts";

import { createEventsService } from "./events.ts";
import { type TakeoverLease, takeoverHolder } from "./machines/lease.ts";
import type { RequestRecord } from "./requests.ts";
import { createRequestsService } from "./requests.ts";
import type { RuntimeAdapter } from "./runs/types.ts";
import { createRunsService } from "./runs.ts";
import { createTakeoverService } from "./takeover.ts";
import { type Principal, SYSTEM_PRINCIPAL as system } from "./workspaces.ts";

const user = {
  kind: "user",
  userId: "u1",
  via: "session",
  workspaceId: "w1",
} as const;
let db: ReturnType<typeof migrated>;
let now: number;
let resumed: RequestRecord[];
let requests: ReturnType<typeof createRequestsService>;
let runs: ReturnType<typeof createRunsService>;
let agentId: string;
let opened: string[];
let events: ReturnType<typeof createEventsService>;

beforeEach(async () => {
  db = migrated();
  now = Date.parse("2026-10-26T00:00:00Z");
  resumed = [];
  opened = [];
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
  events.onAppend((event) => {
    opened.push(event.type);
    return Promise.resolve();
  });
  const adapter: RuntimeAdapter = {
    cancel: () => Promise.resolve(),
    dispatch: () => Promise.resolve(),
    kind: "cloud",
    resume: (_run, request) => {
      resumed.push(request);
      return Promise.resolve();
    },
  };
  runs = createRunsService({
    adapters: [adapter],
    atomic: sqliteAtomic(db),
    blobs,
    clock,
    db,
    devFakeRuntime: false,
    gateways: [],
  });
  const agents = createAgentsService({ db, events });
  agentId = (
    await agents.create(user, { model: "m", name: "Cloud", runtime: "cloud" })
  ).id;
  requests = createRequestsService({
    atomic: sqliteAtomic(db),
    clock,
    db,
    events,
    runs,
    secrets: {
      maskerFor: () =>
        Promise.resolve(createMasker({ NAME: "granted-value-123" })),
    },
  });
});

const start = async () => {
  const run = await runs.startRun(user, {
    agentId,
    input: { text: "go" },
    session: { origin: "ui" },
  });
  await runs.claimRun(system, run.runId);
  return run.runId;
};

const attachComputer = async () => {
  await db.insert(machines).values({
    capabilities: "{}",
    createdAt: new Date(now).toISOString(),
    credentialHash: "hash",
    enrolledBy: "u1",
    id: "computer",
    name: "Computer",
    singleUser: false,
    status: "online",
    workspaceId: "w1",
  });
  await db
    .update(agentRows)
    .set({ computerMachineId: "computer" })
    .where(eq(agentRows.id, agentId));
};
const open = (runId: string, toolUseId = "takeover") =>
  requests.open(system, {
    kind: "takeover",
    reason: "Log in granted-value-123",
    runId,
    toolUseId,
  });
/** The machine id of a computer target, the conversation id of a browser one. */
const machineOf = (target: Parameters<TakeoverLease["release"]>[0]) =>
  target.kind === "computer" ? target.machineId : target.conversationId;
const service = (lease?: TakeoverLease) =>
  createTakeoverService({ db, events, lease, requests });

test("takeover requires a computer, waits, scrubs reason, and refuses another pending request", async () => {
  const runId = await start();
  // With the browser on and no computer the takeover would target the browser.
  await db
    .update(agentRows)
    .set({
      runtimeConfig: sql`json_set(${agentRows.runtimeConfig}, '$.browser', json('false'))`,
    })
    .where(eq(agentRows.id, agentId));
  await expect(open(runId)).rejects.toMatchObject({ code: "conflict" });
  await attachComputer();
  const request = await open(runId);
  expect(request.display).toEqual({
    reason: "Log in [secret:NAME]",
    target: { kind: "computer", machineId: "computer" },
  });
  expect(request.toolName).toBe("request_human_takeover");
  expect(request.toolKey).toBeNull();
  expect(Date.parse(request.expiresAt) - now).toBe(TAKEOVER_TTL_MS);
  expect(
    (await db.select().from(runRows).where(eq(runRows.id, runId)))[0]?.status
  ).toBe("waiting");
  expect(await open(runId)).toEqual(request);
  await expect(open(runId, "second")).rejects.toMatchObject({
    code: "conflict",
  });
  expect(opened).toContain("computer.takeover_requested");
});

test("take and first hand-back call the lease and events; resume carries the raw note", async () => {
  await attachComputer();
  const request = await open(await start());
  const calls: unknown[] = [];
  const takeover = service({
    release: (...args) => {
      calls.push(args);
      return Promise.resolve();
    },
    take: (...args) => {
      calls.push(args);
      return Promise.resolve();
    },
  });
  await takeover.take(user, request.id);
  const results = await Promise.allSettled([
    takeover.handBack(user, request.id, "done granted-value-123"),
    takeover.handBack(user, request.id, "done granted-value-123"),
  ]);
  expect(
    results.filter((result) => result.status === "fulfilled")
  ).toHaveLength(1);
  expect(results.find((result) => result.status === "rejected")).toMatchObject({
    reason: { code: "conflict", message: "Already answered" },
  });
  expect(resumed).toHaveLength(1);
  expect(resumed[0]?.outcome).toEqual({
    answer: { note: "done granted-value-123" },
    status: "answered",
  });
  expect(calls).toEqual([
    [{ kind: "computer", machineId: "computer" }, "u1"],
    [{ kind: "computer", machineId: "computer" }],
  ]);
  const computerEvents = (
    await events.query(user, "w1", { runId: request.runId })
  ).filter((event) => event.type.startsWith("computer."));
  expect(computerEvents.map((event) => event.type)).toEqual([
    "computer.takeover_requested",
    "computer.taken",
    "computer.handed_back",
  ]);
  expect(computerEvents[1]?.actor).toEqual({ id: "u1", kind: "user" });
  expect(computerEvents[2]?.payload.note).toBe("done [secret:NAME]");
  await expect(takeover.take(user, request.id)).rejects.toMatchObject({
    code: "conflict",
  });
});

test("cancel resumes the cancelled outcome and releases the lease once", async () => {
  await attachComputer();
  const request = await open(await start());
  const calls: string[] = [];
  const takeover = service({
    release: (id) => {
      calls.push(machineOf(id));
      return Promise.resolve();
    },
    take: () => Promise.resolve(),
  });
  await takeover.cancel(user, request.id);
  expect(resumed[0]?.outcome).toEqual({ status: "cancelled" });
  expect(calls).toEqual(["computer"]);
  expect(opened).toContain("request.cancelled");
  await expect(takeover.cancel(user, request.id)).rejects.toMatchObject({
    message: "Already answered",
  });
});

test("expiry resumes a takeover with the expired outcome", async () => {
  await attachComputer();
  await open(await start());
  now += TAKEOVER_TTL_MS;
  await requests.expireDue(system);
  expect(resumed[0]?.outcome).toEqual({ status: "expired" });
});

test("takeover methods require a visible takeover and user principal", async () => {
  await attachComputer();
  const request = await open(await start());
  const takeover = service();
  for (const principal of [
    { ...user, userId: "other" },
    { ...user, workspaceId: "other" },
  ]) {
    // biome-ignore lint/performance/noAwaitInLoops: checking each isolated principal
    await expect(takeover.take(principal, request.id)).rejects.toMatchObject({
      code: "not_found",
    });
    await expect(
      takeover.handBack(principal, request.id)
    ).rejects.toMatchObject({ code: "not_found" });
    await expect(takeover.cancel(principal, request.id)).rejects.toMatchObject({
      code: "not_found",
    });
  }
  await expect(takeover.take(system, request.id)).rejects.toMatchObject({
    code: "forbidden",
  });
});

test("concurrent opens for the same computer admit only one", async () => {
  await attachComputer();
  const runId = await start();
  const results = await Promise.allSettled([
    open(runId, "first"),
    open(runId, "second"),
  ]);
  expect(
    results.filter((result) => result.status === "fulfilled")
  ).toHaveLength(1);
  expect(results.find((result) => result.status === "rejected")).toMatchObject({
    reason: { code: "conflict" },
  });
});

const PENDING_ON_COMPUTER =
  "A person is already being asked to take over this computer. Wait for that to finish.";

/** A second cloud agent on computer `machineId`, seeding that machine when it is new. */
const agentOn = async (machineId: string, name: string) => {
  const [machine] = await db
    .select()
    .from(machines)
    .where(eq(machines.id, machineId));
  if (!machine) {
    await db.insert(machines).values({
      capabilities: "{}",
      createdAt: new Date(now).toISOString(),
      credentialHash: `hash-${machineId}`,
      enrolledBy: "u1",
      id: machineId,
      name: machineId,
      singleUser: false,
      status: "online",
      workspaceId: "w1",
    });
  }
  const agent = await createAgentsService({ db, events }).create(user, {
    model: "m",
    name,
    runtime: "cloud",
  });
  await db
    .update(agentRows)
    .set({ computerMachineId: machineId })
    .where(eq(agentRows.id, agent.id));
  return agent.id;
};

/** Starts and claims a run of `forAgent`. */
const startOf = async (forAgent: string) => {
  const run = await runs.startRun(user, {
    agentId: forAgent,
    input: { text: "go" },
    session: { origin: "ui" },
  });
  await runs.claimRun(system, run.runId);
  return run.runId;
};

test("a second takeover on the same computer is refused, from another agent too", async () => {
  await attachComputer();
  await open(await start());
  const other = await agentOn("computer", "Other");

  await expect(open(await startOf(other))).rejects.toMatchObject({
    code: "conflict",
    message: PENDING_ON_COMPUTER,
  });
});

test("a takeover on another computer is allowed while one is pending", async () => {
  await attachComputer();
  await open(await start());
  const other = await agentOn("computer-2", "Other");

  const request = await open(await startOf(other));
  expect(request.display).toMatchObject({
    target: { kind: "computer", machineId: "computer-2" },
  });
});

test("a hand-back frees the desktop for another agent on the same computer", async () => {
  await attachComputer();
  const first = await open(await start());
  const other = await agentOn("computer", "Other");
  const calls: unknown[][] = [];
  const takeover = service({
    release: (target) => {
      calls.push(["release", machineOf(target)]);
      return Promise.resolve();
    },
    take: (target, userId) => {
      calls.push(["take", machineOf(target), userId]);
      return Promise.resolve();
    },
  });
  await takeover.take(user, first.id);
  await takeover.handBack(user, first.id, "done");

  const second = await open(await startOf(other));
  await takeover.take(user, second.id);

  expect(calls).toEqual([
    ["take", "computer", "u1"],
    ["release", "computer"],
    ["take", "computer", "u1"],
  ]);
});

test("a refused take logs no computer.taken event", async () => {
  await attachComputer();
  const request = await open(await start());
  const takeover = service({
    release: () => Promise.resolve(),
    take: () => Promise.reject(new Error("lease refused")),
  });
  await expect(takeover.take(user, request.id)).rejects.toThrow(
    "lease refused"
  );
  const taken = (
    await events.query(user, "w1", { runId: request.runId })
  ).filter((event) => event.type === "computer.taken");
  expect(taken).toEqual([]);
});

test("an expired takeover releases the lease", async () => {
  await attachComputer();
  await open(await start());
  const calls: string[] = [];
  const takeover = service({
    release: (id) => {
      calls.push(machineOf(id));
      return Promise.resolve();
    },
    take: () => Promise.resolve(),
  });
  events.onAppend(takeover.onEvent);
  now += TAKEOVER_TTL_MS;
  await requests.expireDue(system);
  expect(calls).toEqual(["computer"]);
});

test("a takeover pending when its run ends is cancelled and releases the lease once", async () => {
  await attachComputer();
  const runId = await start();
  await open(runId);
  const calls: string[] = [];
  const takeover = service({
    release: (id) => {
      calls.push(machineOf(id));
      return Promise.resolve();
    },
    take: () => Promise.resolve(),
  });
  events.onAppend(takeover.onEvent);
  await runs.cancelRun(user, runId);
  expect(opened).toContain("request.cancelled");
  expect(calls).toEqual(["computer"]);
});

test("an expired approval does not release the lease", async () => {
  await attachComputer();
  const runId = await start();
  await requests.open(system, {
    input: { command: "ls" },
    kind: "approval",
    runId,
    toolKey: "bash",
    toolName: "bash",
    toolUseId: "approval",
  });
  const calls: string[] = [];
  events.onAppend(
    service({
      release: (id) => {
        calls.push(machineOf(id));
        return Promise.resolve();
      },
      take: () => Promise.resolve(),
    }).onEvent
  );
  now += APPROVAL_TTL_MS;
  await requests.expireDue(system);
  expect(opened).toContain("request.expired");
  expect(calls).toEqual([]);
});

test("an expired question does not release the lease", async () => {
  await attachComputer();
  const runId = await start();
  await requests.open(system, {
    kind: "question",
    questions: [{ question: "Which?" }],
    runId,
    toolName: "ask_user",
    toolUseId: "question",
  });
  const calls: string[] = [];
  events.onAppend(
    service({
      release: (id) => {
        calls.push(machineOf(id));
        return Promise.resolve();
      },
      take: () => Promise.resolve(),
    }).onEvent
  );
  now += QUESTION_TTL_MS;
  await requests.expireDue(system);
  expect(opened).toContain("request.expired");
  expect(calls).toEqual([]);
});

test("only the member holding a machine browser takeover can hand it back or cancel it", async () => {
  await db
    .update(agentRows)
    .set({
      runtimeConfig: sql`json_set(${agentRows.runtimeConfig}, '$.browser', json('true'), '$.browserLocation', 'machine')`,
    })
    .where(eq(agentRows.id, agentId));
  // A shared session, so a second member can see the request.
  const run = await runs.startRun(user, {
    agentId,
    input: { text: "go" },
    session: { origin: "mcp" },
  });
  await runs.claimRun(system, run.runId);
  const holders = new Map<string, string>();
  const guarded = createRequestsService({
    atomic: sqliteAtomic(db),
    clock: { now: () => new Date(now), sleep: () => Promise.resolve() },
    db,
    events,
    runs,
    secrets: { maskerFor: () => Promise.resolve(createMasker({})) },
    takeoverHolder: (target) =>
      Promise.resolve(holders.get(machineOf(target)) ?? null),
  });
  const request = await guarded.open(system, {
    kind: "takeover",
    reason: "Log in",
    runId: run.runId,
    target: "browser",
    toolUseId: "takeover",
  });
  expect(request.display).toMatchObject({
    target: {
      backend: "machine",
      conversationId: run.sessionId,
      kind: "browser",
    },
  });
  const released: string[] = [];
  const takeover = createTakeoverService({
    db,
    events,
    lease: {
      release: (target) => {
        released.push(machineOf(target));
        holders.delete(machineOf(target));
        return Promise.resolve();
      },
      take: (target, userId) => {
        holders.set(machineOf(target), userId);
        return Promise.resolve();
      },
    },
    requests: guarded,
  });
  await takeover.take(user, request.id);
  const bob = { ...user, userId: "u2" };
  await expect(takeover.handBack(bob, request.id)).rejects.toMatchObject({
    code: "forbidden",
  });
  await expect(takeover.cancel(bob, request.id)).rejects.toMatchObject({
    code: "forbidden",
  });
  await expect(
    guarded.answer(bob, { answer: {}, requestId: request.id, via: "web" })
  ).rejects.toMatchObject({ code: "forbidden" });
  await expect(guarded.cancel(bob, request.id)).rejects.toMatchObject({
    code: "forbidden",
  });
  const [pending] = await db
    .select({ status: runRequests.status })
    .from(runRequests)
    .where(eq(runRequests.id, request.id));
  expect(pending?.status).toBe("pending");
  expect(released).toEqual([]);
  expect(holders.get(run.sessionId)).toBe("u1");
  holders.clear(); // The display lease expired while the request is still pending.
  await expect(takeover.handBack(bob, request.id)).rejects.toMatchObject({
    code: "forbidden",
  });
  await expect(takeover.take(bob, request.id)).rejects.toMatchObject({
    code: "conflict",
  });
  await takeover.handBack(user, request.id, "done");
  expect(released).toEqual([run.sessionId]);
  expect(resumed.at(-1)?.outcome).toEqual({
    answer: { note: "done" },
    status: "answered",
  });
});

test("takeoverHolder asks the machine that runs the conversation's browser", async () => {
  await attachComputer();
  const runId = await start();
  const [row] = await db.select().from(runRows).where(eq(runRows.id, runId));
  const conversationId = row?.sessionId ?? "";
  const asked: string[][] = [];
  const holder = takeoverHolder(db, (machineId, profileId) => {
    asked.push([machineId, profileId]);
    return Promise.resolve("u1");
  });
  const browser = {
    backend: "machine",
    conversationId,
    kind: "browser",
  } as const;
  expect(await holder(browser)).toBeNull();
  const iso = new Date(now).toISOString();
  await db.insert(browserStates).values({
    agentId,
    backend: "machine",
    conversationId,
    createdAt: iso,
    expiresAt: new Date(now + 86_400_000).toISOString(),
    id: "state",
    lastCallAt: iso,
    location: "machine",
    machineId: "computer",
    mode: "private",
    profileId: "profile",
    updatedAt: iso,
    workspaceId: "w1",
  });
  expect(await holder(browser)).toBe("u1");
  expect(await holder({ kind: "computer", machineId: "computer" })).toBeNull();
  expect(
    await holder({ backend: "browser_run", conversationId, kind: "browser" })
  ).toBeNull();
  expect(asked).toEqual([["computer", "profile"]]);
});

/** A browser takeover fake: one claim per browser, as the host keeps it. */
const browserFake = () => {
  let holder: string | null = null;
  const calls: unknown[][] = [];
  const browser = {
    claimant: () => Promise.resolve(holder),
    liveView: (principal: Principal, target: unknown) => {
      calls.push([
        "liveView",
        principal.kind === "user" ? principal.userId : null,
        target,
      ]);
      return Promise.resolve({
        expiresAt: "2026-10-26T00:05:00.000Z",
        url: "https://live.example/view",
      });
    },
  };
  const lease: TakeoverLease = {
    release: (target) => {
      calls.push(["release", machineOf(target)]);
      holder = null;
      return Promise.resolve();
    },
    take: (target, userId) => {
      calls.push(["take", machineOf(target), userId]);
      if (holder !== null && holder !== userId) {
        return Promise.reject(new Error("busy"));
      }
      holder = userId;
      return Promise.resolve();
    },
  };
  const takeover = createTakeoverService({
    browser,
    db,
    events,
    lease,
    requests,
  });
  return { calls, takeover };
};

const other = { ...user, userId: "u2" } as const;

/** A browser takeover in a shared conversation, so another member sees it too. */
const openBrowser = async () => {
  const request = await open(await start());
  await db
    .update(sessions)
    .set({ origin: "routine" })
    .where(eq(sessions.id, request.sessionId));
  if (
    !("target" in request.display) ||
    request.display.target.kind !== "browser"
  ) {
    throw new Error("Expected a browser takeover");
  }
  return request;
};

test("a second member cannot claim a claimed browser takeover", async () => {
  const request = await openBrowser();
  const { calls, takeover } = browserFake();
  await takeover.take(user, request.id);
  await expect(takeover.take(other, request.id)).rejects.toMatchObject({
    code: "conflict",
  });
  expect(calls).toEqual([["take", request.sessionId, "u1"]]);
});

test("only the claiming member hands a browser back", async () => {
  const request = await openBrowser();
  const { calls, takeover } = browserFake();
  // Nobody has claimed it yet.
  await expect(takeover.handBack(user, request.id)).rejects.toMatchObject({
    code: "forbidden",
  });
  await takeover.take(user, request.id);
  await expect(takeover.handBack(other, request.id)).rejects.toMatchObject({
    code: "forbidden",
  });
  expect(resumed).toEqual([]);
  await takeover.handBack(user, request.id, "done");
  expect(resumed[0]?.outcome).toEqual({
    answer: { note: "done" },
    status: "answered",
  });
  expect(calls).toEqual([
    ["take", request.sessionId, "u1"],
    ["release", request.sessionId],
  ]);
});

test("any member may cancel a claimed browser takeover, which hands it back", async () => {
  const request = await openBrowser();
  const { calls, takeover } = browserFake();
  await takeover.take(user, request.id);
  await takeover.cancel(other, request.id);
  expect(resumed[0]?.outcome).toEqual({ status: "cancelled" });
  expect(calls.at(-1)).toEqual(["release", request.sessionId]);
});

test("liveView asks the browser service for a pending browser takeover", async () => {
  const request = await openBrowser();
  const { calls, takeover } = browserFake();
  await takeover.take(user, request.id);
  expect(await takeover.liveView(user, request.id)).toEqual({
    expiresAt: "2026-10-26T00:05:00.000Z",
    url: "https://live.example/view",
  });
  expect(calls.at(-1)).toEqual([
    "liveView",
    "u1",
    { backend: "browser_run", conversationId: request.sessionId },
  ]);
  await takeover.handBack(user, request.id);
  await expect(takeover.liveView(user, request.id)).rejects.toMatchObject({
    code: "conflict",
  });
});

test("liveView refuses a computer takeover", async () => {
  await attachComputer();
  const request = await open(await start());
  const { takeover } = browserFake();
  await expect(takeover.liveView(user, request.id)).rejects.toMatchObject({
    code: "conflict",
  });
});

test("the generic answer route cannot hand back a claimed browser", async () => {
  const request = await openBrowser();
  const { takeover } = browserFake();
  await takeover.take(user, request.id);
  await expect(
    requests.answer(other, { answer: {}, requestId: request.id, via: "web" })
  ).rejects.toMatchObject({ code: "forbidden" });
  await takeover.handBack(user, request.id);
});
