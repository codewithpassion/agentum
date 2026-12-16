import { beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { sqliteAtomic } from "@repo/db/atomic";
import { agents as agentRows } from "@repo/db/schema/agents";
import { artifacts } from "@repo/db/schema/artifacts";
import { events as eventRows } from "@repo/db/schema/events";
import { files as fileRows } from "@repo/db/schema/files";
import {
  artifactMembers,
  guestIdentities,
  guestSessions,
} from "@repo/db/schema/live-artifacts";
import { machines } from "@repo/db/schema/machines";
import { memoryChanges } from "@repo/db/schema/memory";
import { runs as runRows } from "@repo/db/schema/runs";
import { sessions as sessionRows } from "@repo/db/schema/sessions";
import { slackEventsSeen } from "@repo/db/schema/slack";
import { agentToolRules } from "@repo/db/schema/tool-rules";
import { workspaces as workspaceRows } from "@repo/db/schema/workspaces";
import { migrated } from "@repo/db/test-db";
import type { GuestGrant } from "@repo/protocol/live";
import { eventsRequestSchema } from "@repo/protocol/machine";
import { file } from "bun";
import { eq, inArray, sql } from "drizzle-orm";
import { type AgentsService, createAgentsService } from "./agents.ts";
import { ForbiddenError } from "./authz.ts";
import { CLOUD_LEASE_MS } from "./cloud/lease.ts";
import { hashToken } from "./crypto.ts";
import { ERROR_REASON, ServiceError } from "./errors.ts";
import {
  type Blobs,
  createEventsService,
  type EventRecord,
  type EventsService,
} from "./events.ts";
import { memoryLibraryBlobs } from "./library/memory.ts";
import { createLibraryService } from "./library.ts";
import { createGuestAccessReader } from "./live-guests/access.ts";
import { createGuestRunStarter } from "./live-guests/runs.ts";
import { createMemoryService } from "./memory/service.ts";
import { createRequestsService } from "./requests.ts";
import type {
  Clock,
  DeliveryContext,
  Gateway,
  RunEventInput,
  RuntimeAdapter,
  StartRunInput,
  StartRunOptions,
} from "./runs/types.ts";
import {
  createRunsService,
  type RunsService,
  type RunsServiceOptions,
} from "./runs.ts";
import { createSecretsService } from "./secrets.ts";
import { createSessionsService } from "./sessions.ts";
import { type Principal, SYSTEM_PRINCIPAL } from "./workspaces.ts";

const WORKSPACE = "w1";
const START = "2026-10-16T10:00:00.000Z";
const SECOND = 1000;
const RUN_TOKEN_KEY = Buffer.from(new Uint8Array(32).fill(7)).toString(
  "base64"
);

const user: Principal = {
  kind: "user",
  userId: "u1",
  via: "session",
  workspaceId: WORKSPACE,
};
const colleague: Principal = {
  kind: "user",
  userId: "u2",
  via: "session",
  workspaceId: WORKSPACE,
};
const outsider: Principal = {
  kind: "user",
  userId: "u1",
  via: "session",
  workspaceId: "w2",
};

type Db = ReturnType<typeof migrated>;

let db: Db;
let nowMs: number;
let clock: Clock;
let blobs: Blobs;
let dispatched: string[];
let spy: RuntimeAdapter;
let events: EventsService;
let agents: AgentsService;
let runs: RunsService;
let spyAgentId: string;
let fakeAgentId: string;

const advance = (ms: number) => {
  nowMs += ms;
};

/** A runtime that only records the runs it was offered. */
const spyAdapter = (): RuntimeAdapter => ({
  cancel: () => Promise.resolve(),
  dispatch: (_db, run) => {
    dispatched.push(run.id);
    return Promise.resolve();
  },
  kind: "machine",
});

/** A runtime that records each run the platform abandons. */
const abandoningAdapter = (abandoned: string[]): RuntimeAdapter => ({
  ...spyAdapter(),
  abandon: (run) => {
    abandoned.push(run.id);
    return Promise.resolve();
  },
});

/** A runtime that records each run it is told to cancel. */
const cancellingAdapter = (cancelled: string[]): RuntimeAdapter => ({
  ...spyAdapter(),
  cancel: (_db, run) => {
    cancelled.push(run.id);
    return Promise.resolve();
  },
});

const buildRuns = (overrides: Partial<RunsServiceOptions> = {}): RunsService =>
  createRunsService({
    adapters: [spy],
    atomic: sqliteAtomic(db),
    blobs,
    clock,
    db,
    devFakeRuntime: true,
    gateways: [],
    ...overrides,
  });

const start = (
  principal: Principal,
  agentId: string,
  extra: Partial<StartRunInput> = {},
  text = "hello",
  options?: StartRunOptions
) =>
  runs.startRun(
    principal,
    {
      agentId,
      input: { text },
      session: { origin: "ui" },
      ...extra,
    },
    options
  );

/** Resolves to the error the promise rejects with. Fails if it resolves. */
const failure = async (promise: Promise<unknown>): Promise<unknown> => {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("Expected the call to reject");
};

/** A second machine agent, so one test can have two runs in flight. */
const addSpyAgent = async () =>
  (
    await agents.create(user, {
      machineId: "m1",
      model: "m",
      name: "Spy 2",
      runtime: "machine",
    })
  ).id;

const runRow = (runId: string) =>
  db.select().from(runRows).where(eq(runRows.id, runId)).get();

const runRowCount = () => db.select().from(runRows).all().length;

const unclaimedRunCount = () =>
  db
    .select({ id: runRows.id })
    .from(runRows)
    .where(inArray(runRows.status, ["queued", "offered"]))
    .all().length;

const runEvents = (runId: string) =>
  db.select().from(eventRows).where(eq(eventRows.runId, runId)).all();

const sessionEvents = (sessionId: string) =>
  db.select().from(eventRows).where(eq(eventRows.sessionId, sessionId)).all();

const insertFile = (
  id: string,
  workspaceId: string,
  createdById: string,
  runId: string | null = null
) =>
  db
    .insert(fileRows)
    .values({
      createdAt: START,
      createdById,
      createdByKind: "user",
      id,
      mime: "text/plain",
      name: id,
      r2Key: `${workspaceId}/files/${id}`,
      runId,
      size: 1,
      source: "upload",
      workspaceId,
    })
    .run();

const insertWorkspace = (id: string) =>
  db
    .insert(workspaceRows)
    .values({
      clerkOrgId: `org_${id}`,
      createdAt: START,
      id,
      name: id,
      timezone: "UTC",
    })
    .run();

const runPrincipal = (
  runId: string,
  agentId: string,
  workspaceId = WORKSPACE
): Principal => ({ agentId, kind: "run", runId, workspaceId });

beforeEach(async () => {
  db = migrated();
  nowMs = Date.parse(START);
  clock = {
    now: () => new Date(nowMs),
    sleep: (ms) => {
      advance(ms);
      return Promise.resolve();
    },
  };
  dispatched = [];
  spy = spyAdapter();
  const store = new Map<string, string>();
  blobs = {
    get: (key) => Promise.resolve(store.get(key) ?? null),
    put: (key, body) => {
      store.set(key, body);
      return Promise.resolve();
    },
  };
  events = createEventsService({ blobs, db });
  agents = createAgentsService({ db, events });
  insertWorkspace(WORKSPACE);
  insertWorkspace("w2");
  db.insert(machines)
    .values({
      capabilities: JSON.stringify({ features: ["parallel-subagents"] }),
      createdAt: START,
      credentialHash: "h",
      enrolledBy: "u1",
      id: "m1",
      name: "m1",
      singleUser: false,
      status: "online",
      workspaceId: WORKSPACE,
    })
    .run();
  spyAgentId = (
    await agents.create(user, {
      machineId: "m1",
      model: "m",
      name: "Spy",
      runtime: "machine",
    })
  ).id;
  fakeAgentId = (
    await agents.create(user, { model: "m", name: "Fake", runtime: "fake" })
  ).id;
  runs = buildRuns();
});

test("a fake-runtime run finishes with the echo", async () => {
  const started = await start(user, fakeAgentId, {}, "hello");
  expect(started.status).toBe("queued");

  const summary = await runs.waitForRun(user, started.runId, 5000);
  expect(summary).toMatchObject({
    resultText: "Echo: hello",
    status: "done",
  });

  const transcript = await events.transcript(
    user,
    WORKSPACE,
    started.sessionId
  );
  expect(transcript.map((event) => event.type)).toEqual([
    "message.user",
    "message.assistant",
  ]);
  expect(transcript[1]?.payload).toEqual({ text: "Echo: hello" });

  const row = runRow(started.runId);
  expect(row).toMatchObject({
    actorKind: "user",
    depth: 0,
    onBehalfOfUserId: "u1",
    parentRunId: null,
  });
  expect(typeof row?.finishedAt).toBe("string");
});

test("the same requestId returns the same run and inserts nothing", async () => {
  const first = await start(user, spyAgentId, { requestId: "r1" });
  const second = await start(user, spyAgentId, { requestId: "r1" });

  expect(second.runId).toBe(first.runId);
  expect(second.sessionId).toBe(first.sessionId);
  expect(runRowCount()).toBe(1);
  const inSession = sessionEvents(first.sessionId).map((event) => event.type);
  expect(inSession.filter((type) => type === "message.user")).toHaveLength(1);
  expect(inSession.filter((type) => type === "run.queued")).toHaveLength(1);
});

test("a second message with the same session key reuses the session", async () => {
  const slackKey = { externalKey: "T1", origin: "slack" as const };
  const slackFirst = await start(user, spyAgentId, { session: slackKey });
  const slackSecond = await start(user, spyAgentId, { session: slackKey });
  expect(slackSecond.sessionId).toBe(slackFirst.sessionId);
  expect(db.select().from(sessionRows).all()).toHaveLength(1);

  const uiFirst = await start(user, spyAgentId);
  const uiSecond = await start(user, spyAgentId, {
    session: { externalKey: uiFirst.sessionId, origin: "ui" },
  });
  expect(uiSecond.sessionId).toBe(uiFirst.sessionId);

  const inbox = await start(user, spyAgentId, {
    session: { externalKey: "T1", origin: "inbox" },
  });
  expect(inbox.sessionId).not.toBe(slackFirst.sessionId);
});

test("a ui session belongs to the user who opened it", async () => {
  const opened = await start(user, spyAgentId);
  const error = await failure(
    start(colleague, spyAgentId, {
      session: { externalKey: opened.sessionId, origin: "ui" },
    })
  );
  expect(error).toBeInstanceOf(ServiceError);
  expect(error).toMatchObject({ code: "not_found" });
});

test("a private session belongs to the user who opened it, a channel thread is shared", async () => {
  const dm = await start(user, spyAgentId, {
    session: { externalKey: "dm-1", origin: "slack", private: true },
  });
  const thread = await start(user, spyAgentId, {
    session: { externalKey: "thread-1", origin: "slack" },
  });

  const error = await failure(
    start(colleague, spyAgentId, {
      session: { externalKey: "dm-1", origin: "slack" },
    })
  );
  const joined = await start(colleague, spyAgentId, {
    session: { externalKey: "thread-1", origin: "slack" },
  });

  expect(error).toMatchObject({ code: "not_found" });
  expect(dm.sessionId).not.toBe(thread.sessionId);
  expect(joined.sessionId).toBe(thread.sessionId);
});

test("a run started with a run principal inherits the subject", async () => {
  const parent = await start(user, spyAgentId);
  const child = await start(
    runPrincipal(parent.runId, spyAgentId),
    fakeAgentId,
    { session: { origin: "mcp" } }
  );
  expect(runRow(child.runId)).toMatchObject({
    actorId: spyAgentId,
    actorKind: "agent",
    depth: 1,
    onBehalfOfUserId: "u1",
    parentRunId: parent.runId,
  });

  const second = await start(
    runPrincipal(child.runId, fakeAgentId),
    fakeAgentId,
    { session: { origin: "mcp" } }
  );
  expect(runRow(second.runId)).toMatchObject({
    depth: 2,
    onBehalfOfUserId: "u1",
  });
  const third = await start(
    runPrincipal(second.runId, fakeAgentId),
    fakeAgentId,
    { session: { origin: "mcp" } }
  );
  expect(runRow(third.runId)).toMatchObject({
    depth: 3,
    onBehalfOfUserId: "u1",
  });

  const countBefore = runRowCount();
  const error = await failure(
    start(runPrincipal(third.runId, fakeAgentId), fakeAgentId, {
      session: { origin: "mcp" },
    })
  );
  expect(error).toMatchObject({ code: "invalid" });
  expect(runRowCount()).toBe(countBefore);
});

test("a run cannot message an agent that is its running ancestor", async () => {
  const parent = await start(user, spyAgentId);
  await runs.claimRun(SYSTEM_PRINCIPAL, parent.runId);
  const child = await start(
    runPrincipal(parent.runId, spyAgentId),
    fakeAgentId,
    { session: { origin: "mcp" } }
  );
  // The fake runtime already finished the child; put it back to running.
  db.update(runRows)
    .set({ status: "running" })
    .where(eq(runRows.id, child.runId))
    .run();
  const countBefore = runRowCount();

  // The child answers back to the agent that is waiting on it, and to itself.
  const toParent = await failure(
    start(runPrincipal(child.runId, fakeAgentId), spyAgentId, {
      session: { origin: "mcp" },
    })
  );
  expect(toParent).toMatchObject({ code: "conflict" });
  const toSelf = await failure(
    start(runPrincipal(child.runId, fakeAgentId), fakeAgentId, {
      session: { origin: "mcp" },
    })
  );
  expect(toSelf).toMatchObject({ code: "conflict" });
  expect(runRowCount()).toBe(countBefore);

  // Once the parent is no longer running it is an ordinary target.
  await runs.completeRun(SYSTEM_PRINCIPAL, parent.runId, { status: "done" });
  const later = await start(
    runPrincipal(child.runId, fakeAgentId),
    spyAgentId,
    { session: { origin: "mcp" } }
  );
  expect(runRow(later.runId)).toMatchObject({ depth: 2 });
});

test("a read-only api key cannot start a run", async () => {
  const readKey: Principal = {
    ...user,
    apiKey: { access: "read", id: "k1" },
    via: "api_key",
  };
  const error = await failure(start(readKey, fakeAgentId));
  expect(error).toBeInstanceOf(ForbiddenError);
  const writeKey: Principal = {
    ...user,
    apiKey: { access: "write", id: "k2" },
    via: "api_key",
  };
  expect((await start(writeKey, fakeAgentId)).runId).toBeString();
});

test("a read-only OAuth client cannot start a run", async () => {
  const readClient: Principal = {
    ...user,
    oauthClient: { access: "read", clientId: "c1" },
    via: "oauth",
  };
  const error = await failure(start(readClient, fakeAgentId));
  expect(error).toBeInstanceOf(ForbiddenError);
  const writeClient: Principal = {
    ...user,
    oauthClient: { access: "write", clientId: "c2" },
    via: "oauth",
  };
  expect((await start(writeClient, fakeAgentId)).runId).toBeString();
});

test("a requestId is handed back only to the caller that used it", async () => {
  const first = await start(user, fakeAgentId, { requestId: "msg-1" });
  const again = await start(user, fakeAgentId, { requestId: "msg-1" });
  expect(again.runId).toBe(first.runId);

  const other = await failure(
    start(colleague, fakeAgentId, { requestId: "msg-1" })
  );
  expect(other).toMatchObject({ code: "conflict" });
  const otherAgent = await failure(
    start(user, spyAgentId, { requestId: "msg-1" })
  );
  expect(otherAgent).toMatchObject({ code: "conflict" });
});

test("two runs of one agent do not share a requestId", async () => {
  const parentOne = await start(user, spyAgentId);
  const parentTwo = await start(colleague, spyAgentId);
  const first = await start(
    runPrincipal(parentOne.runId, spyAgentId),
    fakeAgentId,
    { requestId: "msg-1", session: { origin: "mcp" } }
  );
  const retry = await start(
    runPrincipal(parentOne.runId, spyAgentId),
    fakeAgentId,
    { requestId: "msg-1", session: { origin: "mcp" } }
  );
  expect(retry.runId).toBe(first.runId);

  const sibling = await failure(
    start(runPrincipal(parentTwo.runId, spyAgentId), fakeAgentId, {
      requestId: "msg-1",
      session: { origin: "mcp" },
    })
  );
  expect(sibling).toMatchObject({ code: "conflict" });
});

test("a run reads its own agent's runs and the runs it started, not others", async () => {
  const mine = await start(user, spyAgentId);
  const theirs = await start(user, fakeAgentId);
  await runs.claimRun(SYSTEM_PRINCIPAL, mine.runId);
  const principal = runPrincipal(mine.runId, spyAgentId);
  const child = await start(principal, fakeAgentId, {
    session: { origin: "mcp" },
  });

  expect((await runs.getRun(principal, mine.runId)).id).toBe(mine.runId);
  expect((await runs.getRun(principal, child.runId)).id).toBe(child.runId);
  const error = await failure(runs.getRun(principal, theirs.runId));
  expect(error).toMatchObject({ code: "not_found" });
});

test("a later run of the agent reads a hand-off an earlier run of it started", async () => {
  const earlier = await start(user, spyAgentId);
  await runs.claimRun(SYSTEM_PRINCIPAL, earlier.runId);
  const handoff = await start(
    runPrincipal(earlier.runId, spyAgentId),
    fakeAgentId,
    { session: { origin: "mcp" } }
  );
  // A person asks for the state: a new run of the same agent, with no parent.
  const later = await start(user, spyAgentId);
  const principal = runPrincipal(later.runId, spyAgentId);

  expect((await runs.getRun(principal, handoff.runId)).id).toBe(handoff.runId);

  // A third agent's run does not reach it: the hand-off is not its agent's.
  const thirdAgentId = (
    await agents.create(user, { model: "m", name: "Third", runtime: "fake" })
  ).id;
  const third = await start(user, thirdAgentId);
  const error = await failure(
    runs.getRun(runPrincipal(third.runId, thirdAgentId), handoff.runId)
  );
  expect(error).toMatchObject({ code: "not_found" });
});

test("a trigger-started run has a null subject", async () => {
  const trigger: Principal = {
    agentId: spyAgentId,
    kind: "trigger",
    triggerId: "t1",
    workspaceId: WORKSPACE,
  };
  const started = await start(trigger, spyAgentId, {
    session: { origin: "trigger" },
  });
  expect(runRow(started.runId)).toMatchObject({
    actorId: "t1",
    actorKind: "trigger",
    onBehalfOfUserId: null,
  });

  const error = await failure(
    start(trigger, fakeAgentId, { session: { origin: "trigger" } })
  );
  expect(error).toBeInstanceOf(ForbiddenError);
});

test("files must belong to the starting user", async () => {
  insertFile("f1", WORKSPACE, "u1");
  insertFile("f2", WORKSPACE, "u2");
  insertFile("f3", "w2", "u1");

  const otherUsersFile = await failure(
    start(user, spyAgentId, { input: { fileIds: ["f2"], text: "x" } })
  );
  expect(otherUsersFile).toMatchObject({ code: "not_found" });
  const otherWorkspaceFile = await failure(
    start(user, spyAgentId, { input: { fileIds: ["f3"], text: "x" } })
  );
  expect(otherWorkspaceFile).toMatchObject({ code: "not_found" });
  expect(runRowCount()).toBe(0);

  const ok = await start(user, spyAgentId, {
    input: { fileIds: ["f1"], text: "x" },
  });
  expect(runRow(ok.runId)?.inputFileIds).toBe('["f1"]');

  const trigger: Principal = {
    agentId: spyAgentId,
    kind: "trigger",
    triggerId: "t1",
    workspaceId: WORKSPACE,
  };
  const error = await failure(
    start(trigger, spyAgentId, {
      input: { fileIds: ["f1"], text: "x" },
      session: { origin: "trigger" },
    })
  );
  expect(error).toMatchObject({ code: "invalid" });
});

test("an interrupted run refuses events and completion but accepts aborted once", async () => {
  const { runId } = await start(user, spyAgentId);
  await runs.claimRun(SYSTEM_PRINCIPAL, runId);
  advance(91 * SECOND);
  expect(await runs.reapExpiredLeases(SYSTEM_PRINCIPAL)).toEqual({
    interrupted: [runId],
  });

  const eventCount = runEvents(runId).length;
  const late = await failure(
    runs.ingestRunEvents(SYSTEM_PRINCIPAL, runId, [
      { payload: { text: "x" }, seq: 1, type: "message.assistant" },
    ])
  );
  expect(late).toMatchObject({ code: "conflict" });
  expect(runEvents(runId)).toHaveLength(eventCount);

  const lateDone = await failure(
    runs.completeRun(SYSTEM_PRINCIPAL, runId, { status: "done", text: "late" })
  );
  expect(lateDone).toMatchObject({ code: "conflict" });
  expect(runRow(runId)).toMatchObject({
    resultText: null,
    status: "interrupted",
  });

  await runs.completeRun(SYSTEM_PRINCIPAL, runId, { status: "aborted" });
  const endedAt = new Date(nowMs).toISOString();
  expect(runRow(runId)).toMatchObject({
    processEndedAt: endedAt,
    status: "interrupted",
  });

  advance(5 * SECOND);
  const repeated = await failure(
    runs.completeRun(SYSTEM_PRINCIPAL, runId, { status: "aborted" })
  );
  expect(repeated).toMatchObject({ code: "conflict" });
  expect(runRow(runId)).toMatchObject({
    processEndedAt: endedAt,
    status: "interrupted",
  });

  const queued = await start(user, spyAgentId);
  const abortedQueued = await failure(
    runs.completeRun(SYSTEM_PRINCIPAL, queued.runId, { status: "aborted" })
  );
  expect(abortedQueued).toMatchObject({ code: "conflict" });
});

test("the reaper interrupts an expired lease and leaves it there", async () => {
  const { runId } = await start(user, spyAgentId);
  await runs.claimRun(SYSTEM_PRINCIPAL, runId);

  advance(89 * SECOND);
  expect(await runs.reapExpiredLeases(SYSTEM_PRINCIPAL)).toEqual({
    interrupted: [],
  });
  expect(runRow(runId)?.status).toBe("running");

  advance(2 * SECOND);
  expect(await runs.reapExpiredLeases(SYSTEM_PRINCIPAL)).toEqual({
    interrupted: [runId],
  });
  expect(runRow(runId)).toMatchObject({
    error: "Lease expired",
    status: "interrupted",
  });
  expect(runEvents(runId).map((event) => event.type)).toContain(
    "run.interrupted"
  );
  expect(
    runEvents(runId).find((event) => event.type === "run.interrupted")
  ).toMatchObject({ actorId: "tick", actorKind: "system" });

  advance(5 * 60 * SECOND);
  dispatched.length = 0;
  await runs.sweepQueuedRuns(SYSTEM_PRINCIPAL);
  expect(dispatched).not.toContain(runId);
  expect(runRow(runId)?.status).toBe("interrupted");
});

test("the reaper abandons an interrupted run and not one whose lease is live", async () => {
  const abandoned: string[] = [];
  runs = buildRuns({ adapters: [abandoningAdapter(abandoned)] });
  const expired = await start(user, spyAgentId);
  await runs.claimRun(SYSTEM_PRINCIPAL, expired.runId);
  advance(60 * SECOND);
  const live = await start(user, await addSpyAgent());
  await runs.claimRun(SYSTEM_PRINCIPAL, live.runId);

  advance(31 * SECOND);
  expect(await runs.reapExpiredLeases(SYSTEM_PRINCIPAL)).toEqual({
    interrupted: [expired.runId],
  });
  expect(abandoned).toEqual([expired.runId]);
  expect(runRow(live.runId)?.status).toBe("running");
});

test("a throwing abandon is logged and does not stop the reaper", async () => {
  const logged = spyOn(console, "error").mockImplementation(() => undefined);
  const called: string[] = [];
  runs = buildRuns({
    adapters: [
      {
        ...spyAdapter(),
        abandon: (run) => {
          called.push(run.id);
          return Promise.reject(new Error("boom"));
        },
      },
    ],
  });
  try {
    const first = await start(user, spyAgentId);
    await runs.claimRun(SYSTEM_PRINCIPAL, first.runId);
    const second = await start(user, await addSpyAgent());
    await runs.claimRun(SYSTEM_PRINCIPAL, second.runId);

    advance(91 * SECOND);
    const { interrupted } = await runs.reapExpiredLeases(SYSTEM_PRINCIPAL);
    const ids = [first.runId, second.runId].sort();
    expect([...interrupted].sort()).toEqual(ids);
    expect([...called].sort()).toEqual(ids);
    expect(runRow(first.runId)?.status).toBe("interrupted");
    expect(runRow(second.runId)?.status).toBe("interrupted");
    expect(logged).toHaveBeenCalledTimes(2);
  } finally {
    logged.mockRestore();
  }
});

test("a claim takes the lease length the system asks for, 90 s by default", async () => {
  const cloud = await start(user, spyAgentId);
  await runs.claimRun(SYSTEM_PRINCIPAL, cloud.runId, {
    leaseMs: CLOUD_LEASE_MS,
  });
  expect(runRow(cloud.runId)?.leaseUntil).toBe(
    new Date(nowMs + CLOUD_LEASE_MS).toISOString()
  );

  const plain = await start(user, await addSpyAgent());
  await runs.claimRun(SYSTEM_PRINCIPAL, plain.runId);
  expect(runRow(plain.runId)?.leaseUntil).toBe(
    new Date(nowMs + 90 * SECOND).toISOString()
  );
});

test("a heartbeat with a lease length extends to it, and a machine cannot choose one", async () => {
  const machineRuns = buildRuns({ runTokenKey: RUN_TOKEN_KEY });
  const machine: Principal = {
    kind: "machine",
    machineId: "m1",
    workspaceId: WORKSPACE,
  };
  const { runId } = await start(user, spyAgentId);
  await machineRuns.claimRunForMachine(machine, runId, {
    platformUrl: "https://example.test",
  });

  await runs.heartbeatRun(SYSTEM_PRINCIPAL, runId, {
    leaseMs: CLOUD_LEASE_MS,
  });
  expect(runRow(runId)?.leaseUntil).toBe(
    new Date(nowMs + CLOUD_LEASE_MS).toISOString()
  );

  const refused = await failure(
    machineRuns.heartbeatRun(machine, runId, { leaseMs: CLOUD_LEASE_MS })
  );
  expect(refused).toBeInstanceOf(ForbiddenError);

  advance(SECOND);
  await machineRuns.heartbeatRun(machine, runId);
  expect(runRow(runId)?.leaseUntil).toBe(
    new Date(nowMs + 90 * SECOND).toISOString()
  );
});

test("a cloud lease rides out a daemon outage that the default lease does not", async () => {
  const cloud = await start(user, spyAgentId);
  await runs.claimRun(SYSTEM_PRINCIPAL, cloud.runId, {
    leaseMs: CLOUD_LEASE_MS,
  });
  const plain = await start(user, await addSpyAgent());
  await runs.claimRun(SYSTEM_PRINCIPAL, plain.runId);
  await runs.heartbeatRun(SYSTEM_PRINCIPAL, cloud.runId, {
    leaseMs: CLOUD_LEASE_MS,
  });

  advance(120 * SECOND);
  expect(await runs.reapExpiredLeases(SYSTEM_PRINCIPAL)).toEqual({
    interrupted: [plain.runId],
  });
  expect(runRow(cloud.runId)).toMatchObject({ status: "running" });
  expect(Date.parse(runRow(cloud.runId)?.leaseUntil ?? "")).toBeGreaterThan(
    nowMs
  );
});

test("the reaper interrupts a cloud run once its 10 minute lease has passed", async () => {
  const { runId } = await start(user, spyAgentId);
  await runs.claimRun(SYSTEM_PRINCIPAL, runId, { leaseMs: CLOUD_LEASE_MS });

  advance(CLOUD_LEASE_MS - SECOND);
  expect(await runs.reapExpiredLeases(SYSTEM_PRINCIPAL)).toEqual({
    interrupted: [],
  });

  advance(2 * SECOND);
  expect(await runs.reapExpiredLeases(SYSTEM_PRINCIPAL)).toEqual({
    interrupted: [runId],
  });
});

test("the sweep offers a run queued for 61 s and ignores one queued for 30 s", async () => {
  const older = await start(user, spyAgentId);
  advance(31 * SECOND);
  const newer = await start(user, spyAgentId);
  advance(30 * SECOND);

  dispatched.length = 0;
  const result = await runs.sweepQueuedRuns(SYSTEM_PRINCIPAL);
  expect(dispatched).toEqual([older.runId]);
  expect(result).toEqual({
    downloaded: [],
    failed: [],
    offered: [older.runId],
  });
  expect(dispatched).not.toContain(newer.runId);
});

test("the sweep reaches a crash-left run behind more than 100 runs nobody claims", async () => {
  for (let i = 0; i < 105; i += 1) {
    // biome-ignore lint/performance/noAwaitInLoops: seeds run in order so each gets a later createdAt
    await start(user, spyAgentId, {}, "hello", { offerLater: true });
    advance(SECOND);
  }
  const crashed = await start(user, spyAgentId, {}, "hello", {
    offerLater: true,
  });
  advance(61 * SECOND);

  dispatched.length = 0;
  await runs.sweepQueuedRuns(SYSTEM_PRINCIPAL);
  advance(61 * SECOND);
  await runs.sweepQueuedRuns(SYSTEM_PRINCIPAL);
  expect(dispatched).toContain(crashed.runId);
});

test("the sweep fails a run nobody claimed for an hour and keeps a younger one", async () => {
  const { runId } = await start(user, spyAgentId, {}, "hello", {
    offerLater: true,
  });
  advance(59 * 60 * SECOND);
  const young = await runs.sweepQueuedRuns(SYSTEM_PRINCIPAL);
  expect(young.failed).toEqual([]);
  expect(runRow(runId)?.status).toBe("queued");

  advance(2 * 60 * SECOND);
  dispatched.length = 0;
  const expired = await runs.sweepQueuedRuns(SYSTEM_PRINCIPAL);
  expect(expired.failed).toEqual([{ message: "Never claimed", runId }]);
  expect(runRow(runId)).toMatchObject({
    error: "Never claimed",
    status: "failed",
  });
  expect(runRow(runId)?.finishedAt).not.toBeNull();
  expect(
    runEvents(runId).find((event) => event.type === "run.failed")
  ).toMatchObject({ actorKind: "system" });
  expect(dispatched).not.toContain(runId);
});

test("the sweep abandons a run it fails as never claimed", async () => {
  const abandoned: string[] = [];
  runs = buildRuns({ adapters: [abandoningAdapter(abandoned)] });
  const { runId } = await start(user, spyAgentId, {}, "hello", {
    offerLater: true,
  });
  advance(61 * 60 * SECOND);

  const swept = await runs.sweepQueuedRuns(SYSTEM_PRINCIPAL);
  expect(swept.failed).toEqual([{ message: "Never claimed", runId }]);
  expect(abandoned).toEqual([runId]);
});

test("the sweep keeps a run queued behind a waiting run of its agent past an hour", async () => {
  await waitingRun();
  const { runId } = await start(user, spyAgentId, {
    session: { externalKey: "other", origin: "ui" },
  });
  advance(3 * 60 * 60 * SECOND);

  const swept = await runs.sweepQueuedRuns(SYSTEM_PRINCIPAL);
  expect(swept.failed).toEqual([]);
  expect(runRow(runId)?.status).toBe("queued");
});

test("the hour restarts when the run ahead of a queued run ends", async () => {
  const ahead = await waitingRun();
  const { runId } = await start(user, spyAgentId, {
    session: { externalKey: "other", origin: "ui" },
  });
  advance(3 * 60 * 60 * SECOND);
  await runs.completeRun(SYSTEM_PRINCIPAL, ahead, { status: "done" });

  advance(30 * 60 * SECOND);
  expect((await runs.sweepQueuedRuns(SYSTEM_PRINCIPAL)).failed).toEqual([]);
  expect(runRow(runId)?.status).toBe("queued");

  advance(31 * 60 * SECOND);
  const swept = await runs.sweepQueuedRuns(SYSTEM_PRINCIPAL);
  expect(swept.failed).toEqual([{ message: "Never claimed", runId }]);
});

test("a waiting run of another agent does not spare a queued run", async () => {
  const { runId } = await start(user, spyAgentId, {}, "hello", {
    offerLater: true,
  });
  const { id: otherAgentId } = await agents.create(user, {
    machineId: "m1",
    model: "m",
    name: "Other",
    runtime: "machine",
  });
  await waitingRun(otherAgentId);
  advance(61 * 60 * SECOND);

  const swept = await runs.sweepQueuedRuns(SYSTEM_PRINCIPAL);
  expect(swept.failed).toEqual([{ message: "Never claimed", runId }]);
});

test("a claim that lands before expiry keeps the run past the sweep", async () => {
  const { runId } = await start(user, spyAgentId);
  advance(59 * 60 * SECOND);
  await runs.claimRun(SYSTEM_PRINCIPAL, runId);

  advance(2 * 60 * SECOND);
  await runs.sweepQueuedRuns(SYSTEM_PRINCIPAL);
  expect(runRow(runId)?.status).toBe("running");
  expect(runEvents(runId).map((event) => event.type)).not.toContain(
    "run.failed"
  );
});

/**
 * Runs `minutes` minutes of never-claimed traffic, one run a minute, each
 * swept a minute after it starts. Then starts a crash-left run and sweeps
 * until it is offered. Returns the most runs queued or offered at once and
 * the passes the crash-left run took.
 */
const unclaimedBacklog = async (minutes: number) => {
  const maxPasses = 10;
  let peak = 0;
  for (let minute = 0; minute < minutes; minute += 1) {
    // biome-ignore lint/performance/noAwaitInLoops: each minute's run is created and swept before the next
    await start(user, spyAgentId, {}, "hello", { offerLater: true });
    advance(60 * SECOND);
    await runs.sweepQueuedRuns(SYSTEM_PRINCIPAL);
    peak = Math.max(peak, unclaimedRunCount());
  }
  const crashed = await start(user, spyAgentId, {}, "hello", {
    offerLater: true,
  });
  advance(61 * SECOND);

  dispatched.length = 0;
  let passes = 0;
  do {
    passes += 1;
    // biome-ignore lint/performance/noAwaitInLoops: each pass must finish before the next one advances the clock
    await runs.sweepQueuedRuns(SYSTEM_PRINCIPAL);
    advance(60 * SECOND);
  } while (!dispatched.includes(crashed.runId) && passes < maxPasses);
  return { passes, peak };
};

test("an hour of never-claimed runs stays bounded and the sweep still reaches a crash-left run", async () => {
  const short = await unclaimedBacklog(200);
  const long = await unclaimedBacklog(3000);

  expect(short.peak).toBeLessThan(100);
  expect(long.peak).toBeLessThan(100);
  expect(short.passes).toBeLessThanOrEqual(3);
  expect(long.passes).toBe(short.passes);
  // About 3200 start-and-sweep rounds: roughly 50 s of CPU on an idle core, so
  // 60 s failed whenever the host was busy.
}, 240_000);

test("the sweep fetches pending files first", async () => {
  const downloads: unknown[] = [];
  const slack: Gateway = {
    deliver: () => Promise.resolve(),
    downloadPendingFiles: (descriptors) => {
      downloads.push(descriptors);
      return Promise.resolve(["file_1"]);
    },
    kind: "slack",
  };
  runs = buildRuns({ gateways: [slack] });

  const { runId } = await start(user, spyAgentId, {
    reply: { channel: "C", kind: "slack", teamId: "T", threadTs: "1.1" },
  });
  db.update(runRows)
    .set({ pendingFiles: '[{"id":"F1"}]' })
    .where(eq(runRows.id, runId))
    .run();
  advance(61 * SECOND);

  const blocked = await failure(runs.claimRun(SYSTEM_PRINCIPAL, runId));
  expect(blocked).toMatchObject({ code: "conflict" });

  dispatched.length = 0;
  const result = await runs.sweepQueuedRuns(SYSTEM_PRINCIPAL);
  expect(result.downloaded).toEqual([runId]);
  expect(result.offered).toEqual([runId]);
  expect(dispatched).toEqual([runId]);
  expect(downloads).toEqual([[{ id: "F1" }]]);
  expect(runRow(runId)).toMatchObject({
    inputFileIds: '["file_1"]',
    pendingFiles: null,
  });
});

test("completeRun hands the reply target's gateway the trusted context", async () => {
  const delivered: unknown[] = [];
  const inbox: Gateway = {
    deliver: (target, message, context: DeliveryContext) => {
      delivered.push({ context, message, target });
      return Promise.resolve();
    },
    kind: "inbox",
  };
  runs = buildRuns({ gateways: [inbox] });

  const started = await start(
    user,
    fakeAgentId,
    { reply: { kind: "inbox", threadId: "th1" } },
    "hi"
  );
  expect(delivered).toEqual([
    {
      context: {
        agentId: fakeAgentId,
        onBehalfOfUserId: "u1",
        runId: started.runId,
        sessionId: started.sessionId,
        workspaceId: "w1",
      },
      message: { fileIds: [], text: "Echo: hi" },
      target: { kind: "inbox", threadId: "th1" },
    },
  ]);

  const noGateway = await failure(
    start(user, spyAgentId, {
      reply: { channel: "C", kind: "slack", teamId: "T", threadTs: "1.1" },
    })
  );
  expect(noGateway).toMatchObject({ code: "invalid" });

  const none = await start(user, fakeAgentId);
  expect(none.status).toBe("queued");
});

test("completeRun accepts only files of its own run", async () => {
  const delivered: unknown[] = [];
  const inbox: Gateway = {
    deliver: (target, message) => {
      delivered.push({ message, target });
      return Promise.resolve();
    },
    kind: "inbox",
  };
  runs = buildRuns({ gateways: [inbox] });
  const reply = { kind: "inbox" as const, threadId: "th1" };

  const run1 = await start(user, spyAgentId, { reply });
  advance(SECOND);
  const run2 = await start(user, spyAgentId, { reply });
  await runs.claimRun(SYSTEM_PRINCIPAL, run1.runId);

  insertFile("own", WORKSPACE, "u1", run1.runId);
  insertFile("upload", WORKSPACE, "u2");
  insertFile("other-run", WORKSPACE, "u1", run2.runId);
  insertFile("other-ws", "w2", "u1", run1.runId);

  const before = delivered.length;
  const attempts = ["upload", "other-run", "other-ws"].flatMap((foreign) => [
    [foreign],
    ["own", foreign],
  ]);
  const errors = await Promise.all(
    attempts.map((fileIds) =>
      failure(
        runs.completeRun(SYSTEM_PRINCIPAL, run1.runId, {
          fileIds,
          status: "done",
          text: "x",
        })
      )
    )
  );
  for (const error of errors) {
    expect(error).toMatchObject({ code: "not_found" });
  }
  expect(runRow(run1.runId)?.status).toBe("running");
  expect(delivered).toHaveLength(before);

  await runs.completeRun(SYSTEM_PRINCIPAL, run1.runId, {
    fileIds: ["own"],
    status: "done",
    text: "ok",
  });
  expect(runRow(run1.runId)).toMatchObject({
    outputFileIds: "[]",
    status: "done",
  });
  expect(delivered.slice(before)).toEqual([
    {
      message: { fileIds: ["own"], text: "ok" },
      target: { kind: "inbox", threadId: "th1" },
    },
  ]);
});

test("the fake runtime exists only when devFakeRuntime is true", async () => {
  const withoutFake = buildRuns({ devFakeRuntime: false });
  const before = runRowCount();
  const error = await failure(
    withoutFake.startRun(user, {
      agentId: fakeAgentId,
      input: { text: "hi" },
      session: { origin: "ui" },
    })
  );
  expect(error).toMatchObject({ code: "invalid" });
  expect(runRowCount()).toBe(before);
});

test("cancelRun", async () => {
  const { runId } = await start(user, spyAgentId);
  await runs.cancelRun(user, runId);
  expect(runRow(runId)).toMatchObject({ status: "cancelled" });
  expect(typeof runRow(runId)?.finishedAt).toBe("string");
  expect(runEvents(runId).map((event) => event.type)).toContain(
    "run.cancelled"
  );

  const again = await failure(runs.cancelRun(user, runId));
  expect(again).toMatchObject({ code: "conflict" });

  const done = await start(user, fakeAgentId);
  const doneError = await failure(runs.cancelRun(user, done.runId));
  expect(doneError).toMatchObject({ code: "conflict" });
});

test("cancelRun hides a run of another user's private session as not found", async () => {
  const { runId } = await start(user, spyAgentId);

  const hidden = await failure(runs.cancelRun(colleague, runId));
  expect(hidden).toMatchObject({ code: "not_found" });
  expect(runRow(runId)).toMatchObject({ status: "queued" });

  await runs.cancelRun(user, runId);
  expect(runRow(runId)).toMatchObject({ status: "cancelled" });
});

test("ingestRunEvents stores a batch once", async () => {
  const { runId } = await start(user, spyAgentId);
  await runs.claimRun(SYSTEM_PRINCIPAL, runId);
  const batch = [
    { payload: { text: "one" }, seq: 1, type: "message.assistant" as const },
    { payload: { text: "two" }, seq: 2, type: "message.assistant" as const },
  ];
  expect(await runs.ingestRunEvents(SYSTEM_PRINCIPAL, runId, batch)).toEqual({
    lastSeq: 2,
  });
  const again = [
    ...batch,
    { payload: { text: "three" }, seq: 3, type: "message.assistant" as const },
  ];
  expect(await runs.ingestRunEvents(SYSTEM_PRINCIPAL, runId, again)).toEqual({
    lastSeq: 3,
  });
  const assistant = runEvents(runId).filter(
    (event) => event.type === "message.assistant"
  );
  expect(assistant.map((event) => event.seq)).toEqual([1, 2, 3]);

  const intruder: Principal = {
    kind: "machine",
    machineId: "m2",
    workspaceId: WORKSPACE,
  };
  const error = await failure(
    runs.ingestRunEvents(intruder, runId, [
      { payload: { text: "x" }, seq: 4, type: "message.assistant" },
    ])
  );
  expect(error).toBeInstanceOf(ForbiddenError);
});

test("ingestRunEvents calls afterToolEvents once for a batch with a tool call", async () => {
  const hook = mock((_runId: string) => Promise.resolve(0));
  const hooked = buildRuns({ afterToolEvents: hook });
  const { runId } = await start(user, spyAgentId);
  await runs.claimRun(SYSTEM_PRINCIPAL, runId);
  await hooked.ingestRunEvents(SYSTEM_PRINCIPAL, runId, [
    { payload: { text: "one" }, seq: 1, type: "message.assistant" },
    {
      payload: { input: {}, name: "bash", toolUseId: "t1" },
      seq: 2,
      type: "tool.call",
    },
  ]);
  expect(hook.mock.calls).toEqual([[runId]]);
});

test("ingestRunEvents skips afterToolEvents for a batch without a tool call", async () => {
  const hook = mock((_runId: string) => Promise.resolve(0));
  const hooked = buildRuns({ afterToolEvents: hook });
  const { runId } = await start(user, spyAgentId);
  await runs.claimRun(SYSTEM_PRINCIPAL, runId);
  await hooked.ingestRunEvents(SYSTEM_PRINCIPAL, runId, [
    { payload: { text: "one" }, seq: 1, type: "message.assistant" },
  ]);
  expect(hook).not.toHaveBeenCalled();
});

test("ingestRunEvents skips afterToolEvents when every event was already stored", async () => {
  const hook = mock((_runId: string) => Promise.resolve(0));
  const hooked = buildRuns({ afterToolEvents: hook });
  const { runId } = await start(user, spyAgentId);
  await runs.claimRun(SYSTEM_PRINCIPAL, runId);
  const batch = [
    {
      payload: { input: {}, name: "bash", toolUseId: "t1" },
      seq: 1,
      type: "tool.call" as const,
    },
  ];
  await hooked.ingestRunEvents(SYSTEM_PRINCIPAL, runId, batch);
  expect(hook).toHaveBeenCalledTimes(1);
  await hooked.ingestRunEvents(SYSTEM_PRINCIPAL, runId, batch);
  expect(hook).toHaveBeenCalledTimes(1);
});

test("ingestRunEvents stores the batch and logs when afterToolEvents rejects", async () => {
  const logged = spyOn(console, "error").mockImplementation(() => undefined);
  const hooked = buildRuns({
    afterToolEvents: (_runId: string) =>
      Promise.reject(new Error("mark failed")),
  });
  const { runId } = await start(user, spyAgentId);
  await runs.claimRun(SYSTEM_PRINCIPAL, runId);
  expect(
    await hooked.ingestRunEvents(SYSTEM_PRINCIPAL, runId, [
      {
        payload: { input: {}, name: "bash", toolUseId: "t1" },
        seq: 1,
        type: "tool.call",
      },
    ])
  ).toEqual({ lastSeq: 1 });
  expect(runEvents(runId).map((event) => event.type)).toContain("tool.call");
  expect(logged.mock.calls[0]?.[0]).toContain(runId);
  expect(logged.mock.calls[0]?.[0]).toContain("mark failed");
  logged.mockRestore();
});

/** A run, a memory service over the same database, and a runs service that marks notes after tool events as the app wires it. */
const runWithMemory = async () => {
  const atomic = sqliteAtomic(db);
  const memory = createMemoryService({
    atomic,
    clock,
    db,
    events,
    library: createLibraryService({
      atomic,
      blobs: memoryLibraryBlobs(),
      clock,
      db,
      events,
    }),
  });
  const hooked = buildRuns({
    afterToolEvents: (heldRunId) =>
      memory.markOutsideText(SYSTEM_PRINCIPAL, heldRunId),
  });
  // A team room run writes a shared note. A run in the person's own `ui` chat writes to their private file, which needs a Clerk user id.
  const { runId } = await start(user, spyAgentId, {
    session: { origin: "inbox" },
  });
  await runs.claimRun(SYSTEM_PRINCIPAL, runId);
  const note = await memory.add(
    {
      agentId: spyAgentId,
      kind: "run",
      runId,
      workspaceId: WORKSPACE,
    },
    { agentId: spyAgentId, kind: "people", text: "Mia wants Docs" }
  );
  return { hooked, note, runId };
};

test("a note a run applied is marked as web, and stays applied, when its web tool event is ingested late", async () => {
  const { hooked, note, runId } = await runWithMemory();
  expect(note.status).toBe("applied");

  await hooked.ingestRunEvents(SYSTEM_PRINCIPAL, runId, [
    {
      payload: { input: {}, name: "WebFetch", toolUseId: "t1" },
      seq: 1,
      type: "tool.call",
    },
  ]);

  expect(db.select().from(memoryChanges).all()).toMatchObject([
    { id: note.id, outsideSource: "web", status: "applied" },
  ]);
});

test("a note a run applied is marked as web when a network request the tool wrote is followed by its tool result", async () => {
  const { hooked, note, runId } = await runWithMemory();
  await hooked.ingestRunEvents(SYSTEM_PRINCIPAL, runId, [
    {
      payload: { input: {}, name: "run_script", toolUseId: "t1" },
      seq: 1,
      type: "tool.call",
    },
  ]);
  expect(db.select().from(memoryChanges).all()[0]?.outsideSource).toBeNull();
  await events.append({
    actor: { id: spyAgentId, kind: "agent" },
    agentId: spyAgentId,
    payload: { via: "curl" },
    runId,
    sessionId: runRow(runId)?.sessionId ?? "",
    type: "network.request",
    workspaceId: WORKSPACE,
  });

  await hooked.ingestRunEvents(SYSTEM_PRINCIPAL, runId, [
    {
      payload: { ok: true, output: "done", toolUseId: "t1" },
      seq: 2,
      type: "tool.result",
    },
  ]);

  expect(db.select().from(memoryChanges).all()).toMatchObject([
    { id: note.id, outsideSource: "web", status: "applied" },
  ]);
});

test("a note a run applied stays applied when only ordinary tool events are ingested", async () => {
  const { hooked, note, runId } = await runWithMemory();

  await hooked.ingestRunEvents(SYSTEM_PRINCIPAL, runId, [
    {
      payload: { input: {}, name: "Read", toolUseId: "t1" },
      seq: 1,
      type: "tool.call",
    },
  ]);

  expect(db.select().from(memoryChanges).all()).toMatchObject([
    { id: note.id, outsideSource: null, status: "applied" },
  ]);
});

test("ingestRunEvents stores the protocol fixture once", async () => {
  const { runId } = await start(user, spyAgentId);
  await runs.claimRun(SYSTEM_PRINCIPAL, runId);
  const request = eventsRequestSchema.parse(
    await file(
      new URL("../../protocol/fixtures/events-request.json", import.meta.url)
    ).json()
  );
  expect(
    await runs.ingestRunEvents(SYSTEM_PRINCIPAL, runId, request.events)
  ).toEqual({ lastSeq: 3 });
  expect(
    await runs.ingestRunEvents(SYSTEM_PRINCIPAL, runId, request.events)
  ).toEqual({ lastSeq: 3 });

  const fixtureTypes = ["message.assistant", "tool.call", "tool.result"];
  const stored = runEvents(runId).filter((event) =>
    fixtureTypes.includes(event.type)
  );
  expect(stored.map((event) => [event.type, event.seq])).toEqual([
    ["message.assistant", 1],
    ["tool.call", 2],
    ["tool.result", 3],
  ]);
});

test("workspaces are isolated", async () => {
  const { runId } = await start(user, spyAgentId);
  const startError = await failure(start(outsider, spyAgentId));
  expect(startError).toMatchObject({ code: "not_found" });
  const readError = await failure(runs.getRun(outsider, runId));
  expect(readError).toMatchObject({ code: "not_found" });
});

test("waitForRun returns the pending summary when the time runs out", async () => {
  const { runId } = await start(user, spyAgentId);
  const began = nowMs;
  const summary = await runs.waitForRun(user, runId, 2000);
  expect(summary.status).toBe("queued");
  expect(nowMs - began).toBeGreaterThanOrEqual(2000);
});

test("only the system principal runs the jobs", async () => {
  expect(await failure(runs.sweepQueuedRuns(user))).toBeInstanceOf(
    ForbiddenError
  );
  expect(await failure(runs.reapExpiredLeases(user))).toBeInstanceOf(
    ForbiddenError
  );
});

test("completeRun stores the runtime ref on the session with the result", async () => {
  const { runId, sessionId } = await start(user, spyAgentId);
  await runs.claimRun(SYSTEM_PRINCIPAL, runId);
  await runs.completeRun(SYSTEM_PRINCIPAL, runId, {
    runtimeRef: "cc-session-1",
    status: "done",
    text: "ok",
  });
  expect(runRow(runId)).toMatchObject({ status: "done" });
  const [session] = db
    .select()
    .from(sessionRows)
    .where(eq(sessionRows.id, sessionId))
    .all();
  expect(session?.runtimeRef).toBe("cc-session-1");
});

test("a refused completion does not touch the session", async () => {
  const { runId, sessionId } = await start(user, spyAgentId);
  await runs.claimRun(SYSTEM_PRINCIPAL, runId);
  advance(91 * SECOND);
  await runs.reapExpiredLeases(SYSTEM_PRINCIPAL);
  const late = await failure(
    runs.completeRun(SYSTEM_PRINCIPAL, runId, {
      runtimeRef: "cc-late",
      status: "done",
    })
  );
  expect(late).toMatchObject({ code: "conflict" });
  const [session] = db
    .select()
    .from(sessionRows)
    .where(eq(sessionRows.id, sessionId))
    .all();
  expect(session?.runtimeRef).toBeNull();
});

test("two identical completions in flight finish the run once", async () => {
  // A clock that moves on every read, so the two writes never share a time.
  const ticking: Clock = {
    now: () => {
      nowMs += 1;
      return new Date(nowMs);
    },
    sleep: clock.sleep,
  };
  const racing = buildRuns({ clock: ticking });
  const { runId } = await start(user, spyAgentId);
  await racing.claimRun(SYSTEM_PRINCIPAL, runId);

  const outcomes = await Promise.allSettled([
    racing.completeRun(SYSTEM_PRINCIPAL, runId, { status: "done", text: "a" }),
    racing.completeRun(SYSTEM_PRINCIPAL, runId, { status: "done", text: "b" }),
  ]);

  expect(outcomes.map((outcome) => outcome.status).sort()).toEqual([
    "fulfilled",
    "rejected",
  ]);
  const loser = outcomes.find((outcome) => outcome.status === "rejected");
  expect(loser?.status === "rejected" && loser.reason).toMatchObject({
    code: "conflict",
  });
  expect(
    runEvents(runId).filter((event) => event.type === "run.finished")
  ).toHaveLength(1);
});

const slackGateway = (download: Gateway["downloadPendingFiles"]): Gateway => ({
  deliver: () => Promise.resolve(),
  downloadPendingFiles: download,
  kind: "slack",
});

const SLACK_REPLY: StartRunInput["reply"] = {
  channel: "C",
  kind: "slack",
  teamId: "T",
  threadTs: "1.1",
};

test("startRun with pending files stores them, holds the run back and runs the extra writes in the same atomic write", async () => {
  runs = buildRuns({ gateways: [slackGateway(() => Promise.resolve([]))] });
  const seen = (forRun: string | null) =>
    db.insert(slackEventsSeen).values({
      eventHash: "h1",
      id: "seen1",
      receivedAt: START,
      runId: forRun,
      workspaceId: WORKSPACE,
    });

  const { runId } = await start(
    user,
    spyAgentId,
    { reply: SLACK_REPLY },
    "hello",
    { alongside: (ids) => [seen(ids.runId)], pendingFiles: [{ id: "F1" }] }
  );

  expect(runRow(runId)).toMatchObject({
    pendingFiles: '[{"id":"F1"}]',
    status: "queued",
  });
  expect(dispatched).toEqual([]);
  expect(db.select().from(slackEventsSeen).all()).toMatchObject([
    { eventHash: "h1", runId },
  ]);
  const blocked = await failure(runs.claimRun(SYSTEM_PRINCIPAL, runId));
  expect(blocked).toMatchObject({ code: "conflict" });

  // The same extra write again fails on the unique hash, and the run with it.
  const before = runRowCount();
  await failure(
    start(user, spyAgentId, { reply: SLACK_REPLY }, "again", {
      alongside: (ids) => [seen(ids.runId)],
    })
  );
  expect(runRowCount()).toBe(before);
});

test("fetchPendingFiles stores the files, clears the descriptors and offers the run", async () => {
  runs = buildRuns({
    gateways: [slackGateway(() => Promise.resolve(["file_1"]))],
  });
  const { runId } = await start(
    user,
    spyAgentId,
    { reply: SLACK_REPLY },
    "hello",
    { pendingFiles: [{ id: "F1" }] }
  );

  expect(await runs.fetchPendingFiles(SYSTEM_PRINCIPAL, runId)).toBe(
    "downloaded"
  );
  expect(dispatched).toEqual([runId]);
  expect(runRow(runId)).toMatchObject({
    inputFileIds: '["file_1"]',
    pendingFiles: null,
  });
  expect(await runs.fetchPendingFiles(SYSTEM_PRINCIPAL, runId)).toBe("skipped");
  const notSystem = await failure(runs.fetchPendingFiles(user, runId));
  expect(notSystem).toBeInstanceOf(ForbiddenError);
});

test("the third failed download fails the run with an event", async () => {
  runs = buildRuns({
    gateways: [slackGateway(() => Promise.reject(new Error("slack is down")))],
  });
  const { runId } = await start(
    user,
    spyAgentId,
    { reply: SLACK_REPLY },
    "hello",
    { pendingFiles: [{ id: "F1" }] }
  );

  const first = await failure(runs.fetchPendingFiles(SYSTEM_PRINCIPAL, runId));
  expect(first).toMatchObject({ message: "slack is down" });
  advance(61 * SECOND);
  const swept = await runs.sweepQueuedRuns(SYSTEM_PRINCIPAL);
  expect(swept.failed).toMatchObject([{ message: "slack is down", runId }]);
  expect(runRow(runId)).toMatchObject({
    pendingAttempts: 2,
    status: "queued",
  });

  expect(await runs.fetchPendingFiles(SYSTEM_PRINCIPAL, runId)).toBe("failed");
  expect(runRow(runId)).toMatchObject({
    error: "Could not download the attached files",
    pendingAttempts: 3,
    status: "failed",
  });
  expect(runEvents(runId).map((event) => event.type)).toContain("run.failed");
  dispatched.length = 0;
  advance(61 * SECOND);
  await runs.sweepQueuedRuns(SYSTEM_PRINCIPAL);
  expect(dispatched).toEqual([]);
});

test("offerLater puts the run's events in the atomic write and offers nothing until offerQueuedRun", async () => {
  const { runId } = await start(user, spyAgentId, {}, "hello", {
    offerLater: true,
  });

  expect(dispatched).toEqual([]);
  expect(runEvents(runId).map((event) => event.type)).toEqual([
    "run.queued",
    "message.user",
  ]);
  const notSystem = await failure(runs.offerQueuedRun(user, runId));
  expect(notSystem).toBeInstanceOf(ForbiddenError);

  await runs.offerQueuedRun(SYSTEM_PRINCIPAL, runId);
  expect(dispatched).toEqual([runId]);
});

test("a failing extra write rolls back the run's events too", async () => {
  const bad = () =>
    db.insert(slackEventsSeen).values({
      eventHash: "h2",
      id: "seen2",
      receivedAt: START,
      runId: "no-such-run",
      workspaceId: WORKSPACE,
    });

  const before = runRowCount();
  await failure(
    start(user, spyAgentId, {}, "hello", {
      alongside: () => [bad()],
      offerLater: true,
    })
  );

  expect(runRowCount()).toBe(before);
  expect(
    db
      .select()
      .from(eventRows)
      .all()
      .filter((event) => event.runId !== null)
  ).toEqual([]);
});

test("two downloads of one run's files never overlap", async () => {
  const releases: ((ids: string[]) => void)[] = [];
  runs = buildRuns({
    gateways: [
      slackGateway(
        () =>
          new Promise<string[]>((resolve) => {
            releases.push(resolve);
          })
      ),
    ],
  });
  const settle = () =>
    new Promise<void>((resolve) => {
      setTimeout(resolve, 0);
    });
  const { runId } = await start(
    user,
    spyAgentId,
    { reply: SLACK_REPLY },
    "hello",
    { pendingFiles: [{ id: "F1" }] }
  );

  const first = runs.fetchPendingFiles(SYSTEM_PRINCIPAL, runId);
  await settle();
  expect(await runs.fetchPendingFiles(SYSTEM_PRINCIPAL, runId)).toBe("skipped");
  expect(releases).toHaveLength(1);

  releases[0]?.(["file_1"]);
  expect(await first).toBe("downloaded");
  expect(dispatched).toEqual([runId]);
  expect(runRow(runId)).toMatchObject({ leaseUntil: null, pendingFiles: null });

  // A holder that died frees the run once its lease has passed.
  db.update(runRows)
    .set({ pendingFiles: '[{"id":"F2"}]' })
    .where(eq(runRows.id, runId))
    .run();
  const lost = runs.fetchPendingFiles(SYSTEM_PRINCIPAL, runId);
  await settle();
  advance(6 * 60 * SECOND);
  const retry = runs.fetchPendingFiles(SYSTEM_PRINCIPAL, runId);
  await settle();
  expect(releases).toHaveLength(3);
  for (const release of releases.slice(1)) {
    release([]);
  }
  await Promise.all([lost, retry]);
});

test("a second queued run of an agent waits while its first run is running", async () => {
  const first = await start(user, spyAgentId);
  const second = await start(user, spyAgentId);
  await runs.claimRun(SYSTEM_PRINCIPAL, first.runId);

  const blocked = await failure(runs.claimRun(SYSTEM_PRINCIPAL, second.runId));
  expect(blocked).toMatchObject({ code: "conflict" });
  expect(runRow(second.runId)).toMatchObject({ status: "queued" });

  await runs.completeRun(SYSTEM_PRINCIPAL, first.runId, {
    status: "done",
    text: "ok",
  });
  await runs.claimRun(SYSTEM_PRINCIPAL, second.runId);
  expect(runRow(second.runId)).toMatchObject({ status: "running" });
});

test("a younger run of a session waits for its older queued run", async () => {
  const session = { externalKey: "S1", origin: "slack" as const };
  const older = await start(user, spyAgentId, { session });
  advance(SECOND);
  const younger = await start(user, spyAgentId, { session });
  expect(younger.sessionId).toBe(older.sessionId);

  const blocked = await failure(runs.claimRun(SYSTEM_PRINCIPAL, younger.runId));
  expect(blocked).toMatchObject({ code: "conflict" });
  expect(runRow(younger.runId)).toMatchObject({ status: "queued" });

  await runs.claimRun(SYSTEM_PRINCIPAL, older.runId);
  expect(runRow(older.runId)).toMatchObject({ status: "running" });
});

test("a younger run in another session waits for the agent's older queued run", async () => {
  const older = await start(user, spyAgentId, {
    session: { externalKey: "S1", origin: "slack" as const },
  });
  advance(SECOND);
  const younger = await start(user, spyAgentId, {
    session: { externalKey: "S2", origin: "slack" as const },
  });
  expect(younger.sessionId).not.toBe(older.sessionId);

  const blocked = await failure(runs.claimRun(SYSTEM_PRINCIPAL, younger.runId));
  expect(blocked).toMatchObject({ code: "conflict" });
  expect(runRow(younger.runId)).toMatchObject({ status: "queued" });

  await runs.claimRun(SYSTEM_PRINCIPAL, older.runId);
  expect(runRow(older.runId)).toMatchObject({ status: "running" });
});

test("reaping a run offers the agent's next waiting run", async () => {
  const offering: RuntimeAdapter = { ...spyAdapter(), offerNextOnEnd: true };
  runs = buildRuns({ adapters: [offering] });
  const running = await start(user, spyAgentId);
  await runs.claimRun(SYSTEM_PRINCIPAL, running.runId);
  const waiting = await start(user, spyAgentId);
  dispatched = [];

  advance(91 * SECOND);
  await runs.reapExpiredLeases(SYSTEM_PRINCIPAL);
  expect(runRow(running.runId)).toMatchObject({ status: "interrupted" });
  expect(dispatched).toEqual([waiting.runId]);
});

const offeringRuns = (gateways: Gateway[] = []) => {
  const offering: RuntimeAdapter = { ...spyAdapter(), offerNextOnEnd: true };
  runs = buildRuns({ adapters: [offering], gateways });
};

test("the oldest run still downloading blocks the offer when a run ends", async () => {
  offeringRuns([slackGateway(() => Promise.resolve([]))]);
  const running = await start(user, spyAgentId);
  await runs.claimRun(SYSTEM_PRINCIPAL, running.runId);
  await start(user, spyAgentId, { reply: SLACK_REPLY }, "files", {
    pendingFiles: [{ id: "F1" }],
  });
  await start(user, spyAgentId);
  dispatched = [];

  advance(91 * SECOND);
  await runs.reapExpiredLeases(SYSTEM_PRINCIPAL);
  expect(runRow(running.runId)).toMatchObject({ status: "interrupted" });
  expect(dispatched).toEqual([]);
});

test("the third failed download offers the agent's next run", async () => {
  offeringRuns([
    slackGateway(() => Promise.reject(new Error("slack is down"))),
  ]);
  const downloading = await start(
    user,
    spyAgentId,
    { reply: SLACK_REPLY },
    "files",
    { pendingFiles: [{ id: "F1" }] }
  );
  const next = await start(user, spyAgentId);
  dispatched = [];

  await failure(runs.fetchPendingFiles(SYSTEM_PRINCIPAL, downloading.runId));
  await failure(runs.fetchPendingFiles(SYSTEM_PRINCIPAL, downloading.runId));
  expect(dispatched).toEqual([]);
  expect(
    await runs.fetchPendingFiles(SYSTEM_PRINCIPAL, downloading.runId)
  ).toBe("failed");
  expect(dispatched).toEqual([next.runId]);
});

test("a download that lands while a live run ends is offered again once the claim is free", async () => {
  let liveId = "";
  offeringRuns([
    slackGateway(() => {
      // The live run ends while the files download.
      db.update(runRows)
        .set({ finishedAt: START, status: "interrupted" })
        .where(eq(runRows.id, liveId))
        .run();
      return Promise.resolve(["file_1"]);
    }),
  ]);
  const live = await start(user, spyAgentId);
  liveId = live.runId;
  await runs.claimRun(SYSTEM_PRINCIPAL, live.runId);
  const downloading = await start(
    user,
    spyAgentId,
    { reply: SLACK_REPLY },
    "files",
    { pendingFiles: [{ id: "F1" }] }
  );
  dispatched = [];

  expect(
    await runs.fetchPendingFiles(SYSTEM_PRINCIPAL, downloading.runId)
  ).toBe("downloaded");
  expect(dispatched).toEqual([downloading.runId, downloading.runId]);
});

test("a download that lands behind a live run is offered once", async () => {
  offeringRuns([slackGateway(() => Promise.resolve(["file_1"]))]);
  const live = await start(user, spyAgentId);
  await runs.claimRun(SYSTEM_PRINCIPAL, live.runId);
  const downloading = await start(
    user,
    spyAgentId,
    { reply: SLACK_REPLY },
    "files",
    { pendingFiles: [{ id: "F1" }] }
  );
  dispatched = [];

  await runs.fetchPendingFiles(SYSTEM_PRINCIPAL, downloading.runId);
  expect(dispatched).toEqual([downloading.runId]);
});

test("failing an unclaimed run offers the agent's next waiting run", async () => {
  offeringRuns();
  const expired = await start(user, spyAgentId);
  advance(61 * 60 * SECOND);
  const next = await start(user, spyAgentId);
  dispatched = [];

  const swept = await runs.sweepQueuedRuns(SYSTEM_PRINCIPAL);
  expect(swept.failed).toEqual([
    { message: "Never claimed", runId: expired.runId },
  ]);
  expect(dispatched).toEqual([next.runId]);
});

test("two simultaneous claims of one run have one winner", async () => {
  const { runId } = await start(user, spyAgentId);

  const outcomes = await Promise.allSettled([
    runs.claimRun(SYSTEM_PRINCIPAL, runId),
    runs.claimRun(SYSTEM_PRINCIPAL, runId),
  ]);

  expect(outcomes.map((outcome) => outcome.status).sort()).toEqual([
    "fulfilled",
    "rejected",
  ]);
  const loser = outcomes.find((outcome) => outcome.status === "rejected");
  expect(loser?.status === "rejected" && loser.reason).toMatchObject({
    code: "conflict",
  });
  expect(
    runEvents(runId).filter((event) => event.type === "run.started")
  ).toHaveLength(1);
});

test("releaseRun puts a claimed run back to offered and lets it be claimed again", async () => {
  const { runId } = await start(user, spyAgentId);
  await runs.claimRun(SYSTEM_PRINCIPAL, runId);

  await runs.releaseRun(SYSTEM_PRINCIPAL, runId);
  expect(runRow(runId)).toMatchObject({
    claimedBy: null,
    leaseUntil: null,
    startedAt: null,
    status: "offered",
  });

  await runs.claimRun(SYSTEM_PRINCIPAL, runId);
  expect(runRow(runId)).toMatchObject({
    claimedBy: "system",
    status: "running",
  });
});

test("releaseRun leaves a cancelled run cancelled", async () => {
  const { runId } = await start(user, spyAgentId);
  await runs.claimRun(SYSTEM_PRINCIPAL, runId);
  await runs.cancelRun(user, runId);

  await runs.releaseRun(SYSTEM_PRINCIPAL, runId);
  expect(runRow(runId)).toMatchObject({ status: "cancelled" });
});

/** A run claimed by the system and moved to waiting. */
const waitingRun = async (agentId = spyAgentId, externalKey = "chat") => {
  const { runId } = await start(user, agentId, {
    session: { externalKey, origin: "ui" },
  });
  await runs.claimRun(SYSTEM_PRINCIPAL, runId);
  await runs.markWaiting(SYSTEM_PRINCIPAL, runId);
  return runId;
};

test("a run goes from running to waiting and back, with both events and a fresh lease", async () => {
  const { runId } = await start(user, spyAgentId);
  await runs.claimRun(SYSTEM_PRINCIPAL, runId);

  advance(60 * SECOND);
  expect(await runs.markWaiting(SYSTEM_PRINCIPAL, runId)).toBe(true);
  expect(runRow(runId)?.status).toBe("waiting");

  advance(60 * SECOND);
  expect(await runs.markRunning(SYSTEM_PRINCIPAL, runId)).toBe(true);
  expect(runRow(runId)).toMatchObject({
    leaseUntil: new Date(nowMs + 90 * SECOND).toISOString(),
    status: "running",
  });
  const types = runEvents(runId).map((event) => event.type);
  expect(types).toContain("run.waiting");
  expect(types).toContain("run.resumed");
  expect(types.indexOf("run.waiting")).toBeLessThan(
    types.indexOf("run.resumed")
  );
});

test("markWaiting and markRunning are for the system and only move the matching status", async () => {
  const { runId } = await start(user, spyAgentId);
  expect(await runs.markWaiting(SYSTEM_PRINCIPAL, runId)).toBe(false);
  await runs.claimRun(SYSTEM_PRINCIPAL, runId);
  expect(await runs.markRunning(SYSTEM_PRINCIPAL, runId)).toBe(false);
  expect(
    await failure(runs.markWaiting(runPrincipal(runId, spyAgentId), runId))
  ).toBeInstanceOf(ForbiddenError);
  expect(
    await failure(runs.markRunning(runPrincipal(runId, spyAgentId), runId))
  ).toBeInstanceOf(ForbiddenError);
  expect(runRow(runId)?.status).toBe("running");
  expect(await runs.markWaiting(SYSTEM_PRINCIPAL, runId)).toBe(true);
  expect(await runs.markWaiting(SYSTEM_PRINCIPAL, runId)).toBe(false);
  expect(
    runEvents(runId).filter((event) => event.type === "run.waiting")
  ).toHaveLength(1);
});

test("markRunning on a cancelled run changes nothing", async () => {
  const runId = await waitingRun();
  await runs.cancelRun(user, runId);
  const before = runRow(runId);
  const eventCount = runEvents(runId).length;

  expect(await runs.markRunning(SYSTEM_PRINCIPAL, runId)).toBe(false);
  expect(runRow(runId)).toEqual(before);
  expect(runEvents(runId)).toHaveLength(eventCount);
});

test("markRunning restarts the lease at the agent runtime's own length", async () => {
  runs = buildRuns({ adapters: [{ ...spyAdapter(), kind: "cloud" }] });
  const cloudAgentId = (
    await agents.create(user, {
      model: "sonnet",
      name: "Cloud",
      runtime: "cloud",
    })
  ).id;
  const runId = await waitingRun(cloudAgentId);
  advance(60 * SECOND);
  await runs.markRunning(SYSTEM_PRINCIPAL, runId);
  expect(runRow(runId)?.leaseUntil).toBe(
    new Date(nowMs + CLOUD_LEASE_MS).toISOString()
  );
});

test("a heartbeat and an event batch on a waiting run are accepted", async () => {
  const runId = await waitingRun();
  advance(60 * SECOND);
  await runs.heartbeatRun(SYSTEM_PRINCIPAL, runId);
  expect(runRow(runId)).toMatchObject({
    leaseUntil: new Date(nowMs + 90 * SECOND).toISOString(),
    status: "waiting",
  });
  expect(
    await runs.ingestRunEvents(SYSTEM_PRINCIPAL, runId, [
      { payload: { text: "still here" }, seq: 1, type: "message.assistant" },
    ])
  ).toEqual({ lastSeq: expect.any(Number) });
  expect(runEvents(runId).map((event) => event.type)).toContain(
    "message.assistant"
  );
});

test("a waiting run blocks the agent's next claim until it resumes and finishes", async () => {
  const waiting = await waitingRun(spyAgentId, "a");
  const next = await start(user, spyAgentId, {
    session: { externalKey: "b", origin: "ui" },
  });
  expect(
    await failure(runs.claimRun(SYSTEM_PRINCIPAL, next.runId))
  ).toMatchObject({ code: "conflict" });

  await runs.markRunning(SYSTEM_PRINCIPAL, waiting);
  await runs.completeRun(SYSTEM_PRINCIPAL, waiting, {
    status: "done",
    text: "ok",
  });
  await runs.claimRun(SYSTEM_PRINCIPAL, next.runId);
  expect(runRow(next.runId)?.status).toBe("running");
});

test("a waiting run blocks the machine claim of the agent's next run", async () => {
  await waitingRun(spyAgentId, "a");
  const next = await start(user, spyAgentId, {
    session: { externalKey: "b", origin: "ui" },
  });
  const machine: Principal = {
    kind: "machine",
    machineId: "m1",
    workspaceId: WORKSPACE,
  };
  expect(
    await failure(
      buildRuns({ runTokenKey: RUN_TOKEN_KEY }).claimRunForMachine(
        machine,
        next.runId,
        { platformUrl: "https://example.test" }
      )
    )
  ).toMatchObject({ code: "conflict" });
});

test("a waiting run can be completed", async () => {
  const runId = await waitingRun();
  await runs.completeRun(SYSTEM_PRINCIPAL, runId, {
    status: "done",
    text: "answer",
  });
  expect(runRow(runId)).toMatchObject({ resultText: "answer", status: "done" });
});

test("an aborted completion from a waiting run interrupts it", async () => {
  const runId = await waitingRun();
  await runs.completeRun(SYSTEM_PRINCIPAL, runId, { status: "aborted" });
  expect(runRow(runId)).toMatchObject({ status: "interrupted" });
  expect(typeof runRow(runId)?.processEndedAt).toBe("string");
});

test("a user cancels a waiting run like a running one", async () => {
  const runId = await waitingRun();
  await runs.cancelRun(user, runId);
  expect(runRow(runId)).toMatchObject({ status: "cancelled" });
  expect(runEvents(runId).map((event) => event.type)).toContain(
    "run.cancelled"
  );
});

test("the reaper interrupts a waiting run whose lease passed and spares a live one", async () => {
  const runId = await waitingRun();
  advance(89 * SECOND);
  expect(await runs.reapExpiredLeases(SYSTEM_PRINCIPAL)).toEqual({
    interrupted: [],
  });
  expect(runRow(runId)?.status).toBe("waiting");

  advance(2 * SECOND);
  expect(await runs.reapExpiredLeases(SYSTEM_PRINCIPAL)).toEqual({
    interrupted: [runId],
  });
  expect(runRow(runId)).toMatchObject({
    error: "Lease expired",
    status: "interrupted",
  });
});

const GRANTED_VALUE = "granted-value-0123456789";
const SPACED_VALUE = "granted value/with+chars&more=1";

/** A runs service whose spy agents hold one granted secret. */
const maskingRuns = async (agentIds: string[], value = GRANTED_VALUE) => {
  const secrets = createSecretsService({
    atomic: sqliteAtomic(db),
    clock,
    db,
    events,
    secretsKey: Buffer.from(new Uint8Array(32).fill(5)).toString("base64"),
  });
  const secret = await secrets.create(
    { ...user, isAdmin: true },
    {
      mode: "env",
      name: "OPENAI_API_KEY",
      value,
    }
  );
  for (const agentId of agentIds) {
    // biome-ignore lint/performance/noAwaitInLoops: two agents, one after the other
    await secrets.setGrants(user, agentId, [secret.id]);
  }
  return buildRuns({ secrets });
};

test("a granted secret value is masked in the events a run ingests", async () => {
  runs = await maskingRuns([spyAgentId]);
  const { runId } = await start(user, spyAgentId);
  await runs.claimRun(SYSTEM_PRINCIPAL, runId);
  await runs.ingestRunEvents(SYSTEM_PRINCIPAL, runId, [
    {
      payload: { ok: true, output: `key is ${GRANTED_VALUE}` },
      seq: 1,
      type: "tool.result",
    },
    {
      payload: { input: { nested: [JSON.stringify({ k: GRANTED_VALUE })] } },
      seq: 2,
      type: "tool.call",
    },
  ]);
  const stored = JSON.stringify(
    runEvents(runId).filter((event) => event.seq !== null)
  );
  expect(stored).not.toContain(GRANTED_VALUE);
  expect(stored).toContain("[secret:OPENAI_API_KEY]");
});

test("a granted secret value is masked in a run's result text and error", async () => {
  const failedAgent = await addSpyAgent();
  runs = await maskingRuns([spyAgentId, failedAgent]);
  const done = await start(user, spyAgentId);
  await runs.claimRun(SYSTEM_PRINCIPAL, done.runId);
  await runs.completeRun(SYSTEM_PRINCIPAL, done.runId, {
    status: "done",
    text: `the key was ${GRANTED_VALUE}`,
  });
  expect(runRow(done.runId)?.resultText).toBe(
    "the key was [secret:OPENAI_API_KEY]"
  );

  const failed = await start(user, failedAgent);
  await runs.claimRun(SYSTEM_PRINCIPAL, failed.runId);
  await runs.completeRun(SYSTEM_PRINCIPAL, failed.runId, {
    error: `401 for ${GRANTED_VALUE}`,
    status: "failed",
  });
  expect(runRow(failed.runId)?.error).toBe("401 for [secret:OPENAI_API_KEY]");
  expect(JSON.stringify(runEvents(failed.runId))).not.toContain(GRANTED_VALUE);
});

test("a run whose agent holds no grant is stored as it came", async () => {
  const bareAgent = await addSpyAgent();
  runs = await maskingRuns([spyAgentId]);
  const { runId } = await start(user, bareAgent);
  await runs.claimRun(SYSTEM_PRINCIPAL, runId);
  await runs.ingestRunEvents(SYSTEM_PRINCIPAL, runId, [
    { payload: { text: GRANTED_VALUE }, seq: 1, type: "message.assistant" },
  ]);
  expect(JSON.stringify(runEvents(runId))).toContain(GRANTED_VALUE);
});

const payloadOf = (runId: string, type: string): unknown => {
  const row = runEvents(runId).find((event) => event.type === type);
  return JSON.parse(row?.payload ?? "null");
};

const PERCENT_SPACE = "%20";
const FORM_SPACE = "+";
const HAND_TYPED_KEY = "sk-test-1234567890abcdef";
const HAND_TYPED_COMMAND = `curl -H "x-api-key: ${HAND_TYPED_KEY}" https://example.com`;

/** A secret as a tool may write it: plain, base64, URL-encoded, form-encoded. */
const secretForms = (value: string): string[] => {
  const urlEncoded = encodeURIComponent(value);
  return [
    value,
    Buffer.from(value).toString("base64"),
    urlEncoded,
    urlEncoded.replaceAll(PERCENT_SPACE, FORM_SPACE),
  ];
};

test("a granted secret in its plain, base64, URL and form-encoded forms is masked in a run's events", async () => {
  runs = await maskingRuns([spyAgentId], SPACED_VALUE);
  const forms = secretForms(SPACED_VALUE);
  const { runId } = await start(user, spyAgentId);
  await runs.claimRun(SYSTEM_PRINCIPAL, runId);
  await runs.ingestRunEvents(SYSTEM_PRINCIPAL, runId, [
    {
      payload: {
        input: { command: forms.map((form) => `echo ${form}`).join(" && ") },
      },
      seq: 1,
      type: "tool.call",
    },
    {
      payload: { ok: true, output: forms.join("\n") },
      seq: 2,
      type: "tool.result",
    },
  ]);
  const stored = JSON.stringify(runEvents(runId));
  for (const form of forms) {
    expect(stored).not.toContain(form);
  }
  expect(stored).toContain("[secret:OPENAI_API_KEY]");
});

test("a hand-typed API key that is not a granted secret is redacted, the rest of the command kept", async () => {
  runs = await maskingRuns([spyAgentId]);
  const { runId } = await start(user, spyAgentId);
  await runs.claimRun(SYSTEM_PRINCIPAL, runId);
  await runs.ingestRunEvents(SYSTEM_PRINCIPAL, runId, [
    {
      payload: { input: { command: HAND_TYPED_COMMAND } },
      seq: 1,
      type: "tool.call",
    },
  ]);
  const stored = JSON.stringify(payloadOf(runId, "tool.call"));
  expect(stored).not.toContain(HAND_TYPED_KEY);
  expect(stored).toContain("[redacted]");
  expect(stored).toContain("curl");
  expect(stored).toContain("https://example.com");
});

test("ordinary tool text that mentions a token or password is stored unchanged", async () => {
  runs = await maskingRuns([spyAgentId]);
  const output = "token count is 5, see the password reset page";
  const { runId } = await start(user, spyAgentId);
  await runs.claimRun(SYSTEM_PRINCIPAL, runId);
  await runs.ingestRunEvents(SYSTEM_PRINCIPAL, runId, [
    { payload: { ok: true, output }, seq: 1, type: "tool.result" },
  ]);
  expect(payloadOf(runId, "tool.result")).toEqual({ ok: true, output });
});

test("a turn-limit stop ends the run failed with its line and event", async () => {
  const { runId } = await start(user, spyAgentId);
  await runs.claimRun(SYSTEM_PRINCIPAL, runId);
  await runs.completeRun(SYSTEM_PRINCIPAL, runId, {
    status: "failed",
    stop: { kind: "turn_limit", limit: 100 },
  });
  expect(runRow(runId)).toMatchObject({
    error: "Stopped after 100 turns, the agent's limit",
    status: "failed",
  });
  expect(
    runEvents(runId)
      .map((event) => event.type)
      .slice(-2)
  ).toEqual(["run.limit_reached", "run.failed"]);
  expect(payloadOf(runId, "run.limit_reached")).toMatchObject({ limit: 100 });
});

test("a repeat stop ends the run failed with its line and event", async () => {
  const { runId } = await start(user, spyAgentId);
  await runs.claimRun(SYSTEM_PRINCIPAL, runId);
  await runs.completeRun(SYSTEM_PRINCIPAL, runId, {
    error: "ignored by the stop",
    status: "failed",
    stop: { count: 5, kind: "repeat", tool: "run_skill_script" },
  });
  expect(runRow(runId)).toMatchObject({
    error:
      "Stopped after 5 identical failed calls to run_skill_script in a row",
    status: "failed",
  });
  expect(
    runEvents(runId)
      .map((event) => event.type)
      .slice(-2)
  ).toEqual(["run.repeat_stopped", "run.failed"]);
  expect(payloadOf(runId, "run.repeat_stopped")).toMatchObject({
    count: 5,
    tool: "run_skill_script",
  });
});

test("a user cancels a running run as cancelled and keeps its earlier events", async () => {
  const { runId } = await start(user, spyAgentId);
  await runs.claimRun(SYSTEM_PRINCIPAL, runId);
  await runs.ingestRunEvents(SYSTEM_PRINCIPAL, runId, [
    { payload: { text: "working" }, seq: 1, type: "message.assistant" },
  ]);
  await runs.cancelRun(user, runId);
  expect(runRow(runId)).toMatchObject({ status: "cancelled" });
  const recorded = runEvents(runId);
  const cancelled = recorded.filter((event) => event.type === "run.cancelled");
  expect(cancelled).toHaveLength(1);
  expect(cancelled[0]).toMatchObject({ actorId: "u1", actorKind: "user" });
  expect(recorded.map((event) => event.type)).toContain("message.assistant");
});

test("cancelling a queued run frees the agent for its next run", async () => {
  const session = { externalKey: "chat", origin: "ui" as const };
  const first = await start(user, spyAgentId, { session });
  advance(SECOND);
  const second = await start(user, spyAgentId, { session });
  expect(
    await failure(runs.claimRun(SYSTEM_PRINCIPAL, second.runId))
  ).toMatchObject({ code: "conflict" });

  await runs.cancelRun(user, first.runId);
  expect(runRow(first.runId)).toMatchObject({ status: "cancelled" });
  await runs.claimRun(SYSTEM_PRINCIPAL, second.runId);
  expect(runRow(second.runId)).toMatchObject({ status: "running" });
});

test("cancelling a running run offers the agent's next waiting run", async () => {
  const offering: RuntimeAdapter = { ...spyAdapter(), offerNextOnEnd: true };
  runs = buildRuns({ adapters: [offering] });
  const running = await start(user, spyAgentId);
  await runs.claimRun(SYSTEM_PRINCIPAL, running.runId);
  const waiting = await start(user, spyAgentId);
  dispatched = [];

  await runs.cancelRun(user, running.runId);
  expect(runRow(running.runId)).toMatchObject({ status: "cancelled" });
  expect(dispatched).toEqual([waiting.runId]);
});

test("a run cannot cancel a run", async () => {
  const { runId } = await start(user, spyAgentId);
  const error = await failure(
    runs.cancelRun(runPrincipal(runId, spyAgentId), runId)
  );
  expect(error).toBeInstanceOf(ForbiddenError);
  expect(runRow(runId)).toMatchObject({ status: "queued" });
  expect(runEvents(runId).map((event) => event.type)).not.toContain(
    "run.cancelled"
  );
});

const PATH_A = { path: "a" };
const PATH_B = { path: "b" };

/** One tool call and its result: a failed or a successful round, with its input. */
interface Round {
  input?: { path: string };
  ok: boolean;
}
const FAIL: Round = { ok: false };
const OK: Round = { ok: true };
const OTHER_FAIL: Round = { input: PATH_B, ok: false };

/** The rounds as tool events, numbered from `firstSeq`: each call, then its result. */
const rounds = (
  firstSeq: number,
  outcomes: readonly Round[]
): RunEventInput[] =>
  outcomes.flatMap((round, index): RunEventInput[] => {
    const seq = firstSeq + index * 2;
    const toolUseId = `t${seq}`;
    return [
      {
        payload: {
          input: round.input ?? PATH_A,
          name: "read_file",
          toolUseId,
        },
        seq,
        type: "tool.call",
      },
      {
        payload: { ok: round.ok, output: "out", toolUseId },
        seq: seq + 1,
        type: "tool.result",
      },
    ];
  });

/** A machine run claimed and running. */
const claimedRun = async (agentId = spyAgentId): Promise<string> => {
  const { runId } = await start(user, agentId);
  await runs.claimRun(SYSTEM_PRINCIPAL, runId);
  return runId;
};

test("five identical failed calls in one batch stop the run and cancel it", async () => {
  const cancelled: string[] = [];
  runs = buildRuns({ adapters: [cancellingAdapter(cancelled)] });
  const runId = await claimedRun();
  expect(
    await runs.ingestRunEvents(
      SYSTEM_PRINCIPAL,
      runId,
      rounds(1, [FAIL, FAIL, FAIL, FAIL, FAIL])
    )
  ).toEqual({ lastSeq: 10 });
  expect(runRow(runId)).toMatchObject({
    error: "Stopped after 5 identical failed calls to read_file in a row",
    status: "failed",
  });
  // The run's own events have no seq, so they are read in insertion order.
  expect(
    runEvents(runId)
      .map((event) => event.type)
      .filter((type) => type.startsWith("run."))
      .slice(-2)
  ).toEqual(["run.repeat_stopped", "run.failed"]);
  expect(payloadOf(runId, "run.repeat_stopped")).toMatchObject({
    count: 5,
    tool: "read_file",
  });
  expect(cancelled).toEqual([runId]);
});

test("four identical failed calls leave the run running and cancel nothing", async () => {
  const cancelled: string[] = [];
  runs = buildRuns({ adapters: [cancellingAdapter(cancelled)] });
  const runId = await claimedRun();
  await runs.ingestRunEvents(
    SYSTEM_PRINCIPAL,
    runId,
    rounds(1, [FAIL, FAIL, FAIL, FAIL])
  );
  expect(runRow(runId)).toMatchObject({ status: "running" });
  expect(cancelled).toEqual([]);
});

test("a different input in the middle of the streak resets the count", async () => {
  const cancelled: string[] = [];
  runs = buildRuns({ adapters: [cancellingAdapter(cancelled)] });
  const runId = await claimedRun();
  await runs.ingestRunEvents(
    SYSTEM_PRINCIPAL,
    runId,
    rounds(1, [FAIL, FAIL, OTHER_FAIL, FAIL, FAIL])
  );
  expect(runRow(runId)).toMatchObject({ status: "running" });
  expect(cancelled).toEqual([]);
});

test("a successful call in the middle of the streak resets the count", async () => {
  const cancelled: string[] = [];
  runs = buildRuns({ adapters: [cancellingAdapter(cancelled)] });
  const runId = await claimedRun();
  await runs.ingestRunEvents(
    SYSTEM_PRINCIPAL,
    runId,
    rounds(1, [FAIL, FAIL, OK, FAIL, FAIL])
  );
  expect(runRow(runId)).toMatchObject({ status: "running" });
  expect(cancelled).toEqual([]);
});

test("a streak that spans two batches stops on the second", async () => {
  const cancelled: string[] = [];
  runs = buildRuns({ adapters: [cancellingAdapter(cancelled)] });
  const runId = await claimedRun();
  await runs.ingestRunEvents(
    SYSTEM_PRINCIPAL,
    runId,
    rounds(1, [FAIL, FAIL, FAIL])
  );
  expect(runRow(runId)).toMatchObject({ status: "running" });
  expect(cancelled).toEqual([]);

  await runs.ingestRunEvents(SYSTEM_PRINCIPAL, runId, rounds(7, [FAIL, FAIL]));
  expect(runRow(runId)).toMatchObject({
    error: "Stopped after 5 identical failed calls to read_file in a row",
    status: "failed",
  });
  expect(cancelled).toEqual([runId]);
});

test("a cloud run is not stopped by the service after five identical failed calls", async () => {
  const cancelled: string[] = [];
  runs = buildRuns({
    adapters: [{ ...cancellingAdapter(cancelled), kind: "cloud" }],
  });
  const cloudAgentId = (
    await agents.create(user, {
      model: "sonnet",
      name: "Cloud",
      runtime: "cloud",
    })
  ).id;
  const runId = await claimedRun(cloudAgentId);
  await runs.ingestRunEvents(
    SYSTEM_PRINCIPAL,
    runId,
    rounds(1, [FAIL, FAIL, FAIL, FAIL, FAIL])
  );
  expect(runRow(runId)).toMatchObject({ status: "running" });
  expect(cancelled).toEqual([]);
});

test("an ingest after a repeat stop is refused as the run is no longer running", async () => {
  runs = buildRuns({ adapters: [cancellingAdapter([])] });
  const runId = await claimedRun();
  await runs.ingestRunEvents(
    SYSTEM_PRINCIPAL,
    runId,
    rounds(1, [FAIL, FAIL, FAIL, FAIL, FAIL])
  );
  const error = await failure(
    runs.ingestRunEvents(SYSTEM_PRINCIPAL, runId, rounds(11, [OK]))
  );
  expect(error).toMatchObject({ code: "conflict" });
});

test("a repeat stop offers the agent's next waiting run when the runtime offers on end", async () => {
  const offering: RuntimeAdapter = {
    ...cancellingAdapter([]),
    offerNextOnEnd: true,
  };
  runs = buildRuns({ adapters: [offering] });
  const runId = await claimedRun();
  const waiting = await start(user, spyAgentId);
  dispatched = [];

  await runs.ingestRunEvents(
    SYSTEM_PRINCIPAL,
    runId,
    rounds(1, [FAIL, FAIL, FAIL, FAIL, FAIL])
  );
  expect(runRow(runId)).toMatchObject({ status: "failed" });
  expect(dispatched).toEqual([waiting.runId]);
});

test("onEvent listeners hear the run events, each with the run's id", async () => {
  const heard: EventRecord[] = [];
  runs.onEvent((event) => {
    heard.push(event);
    return Promise.resolve();
  });
  const { runId } = await start(user, spyAgentId);
  await runs.claimRun(SYSTEM_PRINCIPAL, runId);
  await runs.ingestRunEvents(SYSTEM_PRINCIPAL, runId, [
    {
      payload: { input: {}, name: "bash", toolUseId: "t1" },
      seq: 1,
      type: "tool.call",
    },
  ]);
  await runs.completeRun(SYSTEM_PRINCIPAL, runId, {
    error: "boom",
    status: "failed",
  });

  const types = heard.map((event) => event.type);
  expect(types).toEqual([
    "run.queued",
    "message.user",
    "run.started",
    "tool.call",
    "run.failed",
  ]);
  for (const event of heard) {
    expect(event.runId).toBe(runId);
  }
  expect(heard[3]).toMatchObject({
    payload: { input: {}, name: "bash", toolUseId: "t1" },
    seq: 1,
  });
});

test("onEvent listeners hear the run.queued and message.user of an offerLater start", async () => {
  const heard: EventRecord[] = [];
  runs.onEvent((event) => {
    heard.push(event);
    return Promise.resolve();
  });
  const { runId } = await start(user, spyAgentId, {}, "hello", {
    offerLater: true,
  });

  expect(heard.map((event) => event.type)).toEqual([
    "run.queued",
    "message.user",
  ]);
  for (const event of heard) {
    expect(event.runId).toBe(runId);
  }
  expect(heard[1]?.payload).toMatchObject({ text: "hello" });
});

test("onEvent listeners hear run.cancelled for a queued run and for a running one", async () => {
  const heard: EventRecord[] = [];
  runs.onEvent((event) => {
    heard.push(event);
    return Promise.resolve();
  });
  const queued = await start(user, spyAgentId);
  await runs.cancelRun(user, queued.runId);
  const running = await start(user, await addSpyAgent());
  await runs.claimRun(SYSTEM_PRINCIPAL, running.runId);
  await runs.cancelRun(user, running.runId);

  for (const runId of [queued.runId, running.runId]) {
    const cancelled = heard.filter(
      (event) => event.runId === runId && event.type === "run.cancelled"
    );
    expect(cancelled).toHaveLength(1);
  }
});

test("a throwing onEvent listener does not fail completeRun or cancelRun", async () => {
  const logged = spyOn(console, "error").mockImplementation(() => undefined);
  runs.onEvent(() => {
    throw new Error("boom");
  });

  const done = await start(user, spyAgentId);
  await runs.claimRun(SYSTEM_PRINCIPAL, done.runId);
  await runs.completeRun(SYSTEM_PRINCIPAL, done.runId, {
    error: "boom",
    status: "failed",
  });
  expect(runRow(done.runId)).toMatchObject({ status: "failed" });

  const cancelled = await start(user, spyAgentId);
  await runs.cancelRun(user, cancelled.runId);
  expect(runRow(cancelled.runId)).toMatchObject({ status: "cancelled" });

  expect(logged).toHaveBeenCalledWith(
    "Event listener failed",
    expect.any(Error)
  );
  logged.mockRestore();
});

/** These tests cover the switches, so the browser's own ask defaults stay out. */
const browserOff = () =>
  db
    .update(agentRows)
    .set({
      runtimeConfig: sql`json_set(${agentRows.runtimeConfig}, '$.browser', json('false'))`,
    })
    .where(eq(agentRows.id, spyAgentId))
    .run();

test("machine claim includes only ask keys when the daemon supports requests", async () => {
  browserOff();
  await db.insert(agentToolRules).values([
    {
      agentId: spyAgentId,
      id: "ask",
      mode: "ask",
      toolKey: "bash",
      updatedAt: START,
      updatedBy: "u1",
      workspaceId: WORKSPACE,
    },
    {
      agentId: spyAgentId,
      id: "allow",
      mode: "allow",
      toolKey: "read",
      updatedAt: START,
      updatedBy: "u1",
      workspaceId: WORKSPACE,
    },
  ]);
  const machine: Principal = {
    kind: "machine",
    machineId: "m1",
    workspaceId: WORKSPACE,
  };
  const machineRuns = buildRuns({ runTokenKey: RUN_TOKEN_KEY });
  const first = await start(user, spyAgentId);
  const claim = await machineRuns.claimRunForMachine(machine, first.runId, {
    platformUrl: "https://example.test",
    requestsForDaemon: true,
  });
  expect(claim.toolRules).toEqual([
    "bash",
    "harbourmaster/bash",
    "harbourmaster/computer_exec",
  ]);
  await machineRuns.completeRun(machine, first.runId, { status: "done" });
  const second = await start(user, spyAgentId);
  const legacy = await machineRuns.claimRunForMachine(machine, second.runId, {
    platformUrl: "https://example.test",
  });
  expect(legacy.toolRules).toBeUndefined();
});

describe("machine claim ask keys from the switches", () => {
  const machine: Principal = {
    kind: "machine",
    machineId: "m1",
    workspaceId: WORKSPACE,
  };

  const claimWithRules = async (
    rules: { mode: "ask" | "allow"; toolKey: string }[]
  ) => {
    browserOff();
    await db.insert(agentToolRules).values(
      rules.map(({ mode, toolKey }) => ({
        agentId: spyAgentId,
        id: `${mode}:${toolKey}`,
        mode,
        toolKey,
        updatedAt: START,
        updatedBy: "u1",
        workspaceId: WORKSPACE,
      }))
    );
    const machineRuns = buildRuns({ runTokenKey: RUN_TOKEN_KEY });
    const { runId } = await start(user, spyAgentId);
    const claim = await machineRuns.claimRunForMachine(machine, runId, {
      platformUrl: "https://example.test",
      requestsForDaemon: true,
    });
    return claim.toolRules;
  };

  test("the bash switch adds the platform shell and exec tools", async () => {
    expect(await claimWithRules([{ mode: "ask", toolKey: "bash" }])).toEqual([
      "bash",
      "harbourmaster/bash",
      "harbourmaster/computer_exec",
    ]);
  });

  test("the write switch adds the platform write tools", async () => {
    expect(await claimWithRules([{ mode: "ask", toolKey: "write" }])).toEqual([
      "harbourmaster/bash",
      "harbourmaster/computer_write_file",
      "harbourmaster/library_write",
      "write",
    ]);
  });

  test("no switch adds no platform tool", async () => {
    expect(await claimWithRules([{ mode: "allow", toolKey: "bash" }])).toEqual(
      []
    );
  });

  test("an allow rule on a platform tool keeps it out of the ask keys", async () => {
    expect(
      await claimWithRules([
        { mode: "allow", toolKey: "harbourmaster/bash" },
        { mode: "ask", toolKey: "bash" },
      ])
    ).toEqual(["bash", "harbourmaster/computer_exec"]);
  });
});

describe("recordDryRunSkip", () => {
  const startDryRun = async (service: RunsService = runs) => {
    const { runId } = await start(user, spyAgentId);
    db.update(runRows).set({ dryRun: true }).where(eq(runRows.id, runId)).run();
    await service.claimRun(SYSTEM_PRINCIPAL, runId);
    return runId;
  };

  const skips = (runId: string) =>
    runEvents(runId).filter((event) => event.type === "run.dry_run_skipped");

  test("appends a run.dry_run_skipped event with the tool and summary", async () => {
    const runId = await startDryRun();
    await runs.recordDryRunSkip(runPrincipal(runId, spyAgentId), runId, {
      summary: "Would send a mail to ann@example.test",
      tool: "gmail_send",
    });
    const [event] = skips(runId);
    expect(JSON.parse(event?.payload ?? "{}")).toEqual({
      summary: "Would send a mail to ann@example.test",
      tool: "gmail_send",
    });
    // It does not use the run's seq numbering.
    expect(event?.seq).toBeNull();
  });

  test("masks granted secrets and caps the summary at 200 characters", async () => {
    const masking = await maskingRuns([spyAgentId]);
    const runId = await startDryRun(masking);
    await masking.recordDryRunSkip(SYSTEM_PRINCIPAL, runId, {
      summary: `${GRANTED_VALUE} ${"x".repeat(500)}`,
      tool: "http_post",
    });
    const stored = skips(runId)[0]?.payload ?? "";
    expect(stored).not.toContain(GRANTED_VALUE);
    const { summary } = JSON.parse(stored) as { summary: string };
    expect(summary.startsWith("[secret:OPENAI_API_KEY] x")).toBe(true);
    expect(summary).toHaveLength(200);
  });

  test("refuses a run that is not a dry run", async () => {
    const { runId } = await start(user, spyAgentId);
    await runs.claimRun(SYSTEM_PRINCIPAL, runId);
    await expect(
      runs.recordDryRunSkip(SYSTEM_PRINCIPAL, runId, {
        summary: "s",
        tool: "t",
      })
    ).rejects.toMatchObject({ code: "conflict" });
    expect(skips(runId)).toHaveLength(0);
  });

  test("refuses another run's principal and a user", async () => {
    const runId = await startDryRun();
    await expect(
      runs.recordDryRunSkip(runPrincipal("other", spyAgentId), runId, {
        summary: "s",
        tool: "t",
      })
    ).rejects.toThrow("Not allowed");
    await expect(
      runs.recordDryRunSkip(user, runId, { summary: "s", tool: "t" })
    ).rejects.toThrow("Not allowed");
    expect(skips(runId)).toHaveLength(0);
  });

  test("refuses a dry run that has ended", async () => {
    const runId = await startDryRun();
    await runs.completeRun(SYSTEM_PRINCIPAL, runId, {
      status: "done",
      text: "ok",
    });
    await expect(
      runs.recordDryRunSkip(SYSTEM_PRINCIPAL, runId, {
        summary: "s",
        tool: "t",
      })
    ).rejects.toMatchObject({ code: "conflict" });
  });
});

describe("startRun with dryRun", () => {
  let cloudDispatched: string[];

  beforeEach(() => {
    cloudDispatched = [];
    runs = buildRuns({
      adapters: [
        spy,
        {
          ...spyAdapter(),
          dispatch: (_db, run) => {
            cloudDispatched.push(run.id);
            return Promise.resolve();
          },
          kind: "cloud",
        },
      ],
    });
  });

  test("a dry run starts on a draft cloud agent and is dispatched to cloud", async () => {
    const draftId = (await agents.createDraft(user, { name: "Draft" })).id;
    const { runId } = await start(user, draftId, {}, "hello", {
      dryRun: true,
    });
    expect(runRow(runId)).toMatchObject({ dryRun: true, status: "queued" });
    expect(cloudDispatched).toEqual([runId]);
  });

  test("a dry run on a machine agent is dispatched to cloud, not the machine", async () => {
    const { runId } = await start(user, spyAgentId, {}, "hello", {
      dryRun: true,
    });
    expect(runRow(runId)).toMatchObject({ dryRun: true });
    expect(cloudDispatched).toEqual([runId]);
    expect(dispatched).toEqual([]);
  });

  test("a draft agent without dryRun is not found", async () => {
    const draftId = (await agents.createDraft(user, { name: "Draft" })).id;
    await expect(start(user, draftId)).rejects.toThrow("Agent not found");
    expect(runRowCount()).toBe(0);
  });

  test("a normal run has dryRun false", async () => {
    const { runId } = await start(user, spyAgentId);
    expect(runRow(runId)).toMatchObject({ dryRun: false });
    expect(dispatched).toEqual([runId]);
    expect(cloudDispatched).toEqual([]);
  });
});

describe("the run task folder", () => {
  const libraryFor = () =>
    createLibraryService({
      atomic: sqliteAtomic(db),
      blobs: memoryLibraryBlobs(),
      clock,
      db,
      events,
    });

  const slugOf = (agentId: string) =>
    db
      .select({ slug: agentRows.slug })
      .from(agentRows)
      .where(eq(agentRows.id, agentId))
      .get()?.slug;

  test("a new run gets its task folder", async () => {
    const library = libraryFor();
    runs = buildRuns({ library });
    const { runId } = await start(user, spyAgentId);
    const slug = slugOf(spyAgentId);
    const entry = await library.stat(user, `agents/${slug}/tasks/${runId}`);
    expect(entry.kind).toBe("dir");
  });

  test("a dry run gets no task folder", async () => {
    const library = libraryFor();
    runs = buildRuns({
      adapters: [spy, { ...spyAdapter(), kind: "cloud" }],
      library,
    });
    const { runId } = await start(user, spyAgentId, {}, "hello", {
      dryRun: true,
    });
    const slug = slugOf(spyAgentId);
    const error = await failure(
      library.stat(user, `agents/${slug}/tasks/${runId}`)
    );
    expect(error).toMatchObject({ code: "not_found" });
  });

  test("a failing mkdir is logged and the run is still dispatched", async () => {
    const logged = spyOn(console, "error").mockImplementation(() => undefined);
    const library = {
      ...libraryFor(),
      mkdir: () => Promise.reject(new Error("disk on fire")),
      pendingConflicts: () => Promise.resolve([]),
    };
    runs = buildRuns({ library });
    const { runId } = await start(user, spyAgentId);
    expect(runRow(runId)?.status).toBe("queued");
    expect(dispatched).toEqual([runId]);
    expect(logged).toHaveBeenCalledWith(
      "Creating the run's task folder failed",
      "Error"
    );
    logged.mockRestore();
  });
});

const guestSessionToken = `hm_guest_${"a".repeat(43)}`;
const seedGuestSession = async () => {
  db.insert(guestSessions)
    .values({
      createdAt: START,
      expiresAt: "2099-01-01T00:00:00.000Z",
      guestId: "g1",
      id: "gs1",
      lastUsedAt: START,
      tokenHash: await hashToken(guestSessionToken),
      workspaceId: WORKSPACE,
    })
    .run();
};

describe("guest artifact starts", () => {
  const artifactId = "11111111-1111-4111-8111-111111111111";
  const grant: GuestGrant = {
    artifactId,
    expiresAt: "2026-10-17T10:00:00.000Z",
    guestId: "g1",
    role: "commenter",
    workspaceId: WORKSPACE,
  };
  const guestInput = (): StartRunInput => ({
    agentId: spyAgentId,
    input: { text: "hello" },
    reply: { kind: "none" },
    session: { externalKey: artifactId, origin: "artifact" },
  });
  const setupArtifact = async () => {
    db.insert(artifacts)
      .values({
        audience: "private",
        createdAt: START,
        createdById: "u1",
        createdByKind: "user",
        id: artifactId,
        kind: "document",
        ownerUserId: "u1",
        title: "Doc",
        updatedAt: START,
        workspaceId: WORKSPACE,
      })
      .run();
    db.insert(guestIdentities)
      .values({
        createdAt: START,
        displayName: "Ana",
        email: "ana@example.com",
        id: "g1",
        workspaceId: WORKSPACE,
      })
      .run();
    db.insert(artifactMembers)
      .values({
        artifactId,
        createdAt: START,
        createdBy: "u1",
        expiresAt: grant.expiresAt,
        guestId: "g1",
        id: "gm1",
        principalKind: "guest",
        role: "commenter",
        workspaceId: WORKSPACE,
      })
      .run();
    await seedGuestSession();
  };

  const guestRuns = (overrides: Partial<RunsServiceOptions> = {}) =>
    buildRuns({
      authorizeGuestGrant: async () => {
        await Promise.resolve();
      },
      guestRuntimeReady: () => true,
      guestsOff: () => false,
      ...overrides,
    });

  const queuedGuest = (service: RunsService, requestId?: string) =>
    service.startForGuest(
      grant,
      { ...guestInput(), requestId },
      { guestSessionToken, offerLater: true }
    );

  test("cookie-authenticated starter resolves current grants and leaves disabled composition closed", async () => {
    await setupArtifact();
    const access = createGuestAccessReader({
      clock,
      db,
      guestsOff: () => false,
    });
    const input = {
      artifactId,
      run: guestInput(),
      sessionToken: guestSessionToken,
      workspaceId: WORKSPACE,
    };
    await expect(
      createGuestRunStarter({ access }).start(input)
    ).rejects.toBeInstanceOf(ForbiddenError);
    const started = await createGuestRunStarter({
      access,
      runs: guestRuns(),
    }).start(input);
    expect(runRow(started.runId)?.actorId).toBe("g1");
    expect(dispatched).toHaveLength(0);
    db.update(artifactMembers).set({ revokedAt: START }).run();
    await expect(
      createGuestRunStarter({ access, runs: guestRuns() }).start(input)
    ).rejects.toBeInstanceOf(ForbiddenError);
  });

  test("daily budget aggregates across artifacts and cancellation never refunds it", async () => {
    await setupArtifact();
    db.update(artifactMembers).set({ agentRunsPerDay: 1 }).run();
    const otherArtifact = "22222222-2222-4222-8222-222222222222";
    const original = db
      .select()
      .from(artifacts)
      .where(eq(artifacts.id, artifactId))
      .get();
    if (!original) {
      throw new Error("No artifact");
    }
    db.insert(artifacts)
      .values({ ...original, id: otherArtifact })
      .run();
    db.insert(artifactMembers)
      .values({
        agentRunsPerDay: 1,
        artifactId: otherArtifact,
        createdAt: START,
        createdBy: "u1",
        expiresAt: grant.expiresAt,
        guestId: "g1",
        id: "other-grant",
        principalKind: "guest",
        role: "commenter",
        workspaceId: WORKSPACE,
      })
      .run();
    const service = guestRuns();
    const first = await queuedGuest(service);
    await service.cancelRun(user, first.runId);
    await expect(
      service.startForGuest(
        { ...grant, artifactId: otherArtifact },
        {
          ...guestInput(),
          session: { externalKey: otherArtifact, origin: "artifact" },
        },
        { guestSessionToken, offerLater: true }
      )
    ).rejects.toBeInstanceOf(ForbiddenError);
    expect(runRowCount()).toBe(1);
  });

  test("a guest cannot choose a request id reserved for follow-ups", async () => {
    await setupArtifact();
    const service = guestRuns();
    for (const requestId of ["question-answer:x", "Handoff-Wake:x"]) {
      // biome-ignore lint/performance/noAwaitInLoops: two calls
      await expect(queuedGuest(service, requestId)).rejects.toMatchObject({
        code: "invalid",
      });
    }
    expect(runRowCount()).toBe(0);
  });

  test("daily cap serializes competing service instances and retries charge once", async () => {
    await setupArtifact();
    db.update(artifactMembers).set({ agentRunsPerDay: 3 }).run();
    const attempts = await Promise.allSettled(
      Array.from({ length: 24 }, (_, n) => queuedGuest(guestRuns(), `cap-${n}`))
    );
    expect(attempts.filter((r) => r.status === "fulfilled")).toHaveLength(3);
    expect(runRowCount()).toBe(3);
    const winner = attempts.find((r) => r.status === "fulfilled");
    if (winner?.status !== "fulfilled") {
      throw new Error("No winner");
    }
    const stored = runRow(winner.value.runId);
    expect(
      (await queuedGuest(guestRuns(), stored?.requestId ?? "")).runId
    ).toBe(winner.value.runId);
    expect(runRowCount()).toBe(3);
    advance(24 * 60 * 60 * SECOND);
    // Renew the grant as well: the original fixture expires at this boundary.
    db.update(artifactMembers)
      .set({ expiresAt: "2099-01-01T00:00:00.000Z" })
      .run();
    const nextGrant = { ...grant, expiresAt: "2099-01-01T00:00:00.000Z" };
    await guestRuns().startForGuest(nextGrant, guestInput(), {
      guestSessionToken,
      offerLater: true,
    });
    expect(runRowCount()).toBe(4);
  });

  test("concurrent identical starts and continuations insert only one charged run", async () => {
    await setupArtifact();
    db.update(artifactMembers).set({ agentRunsPerDay: 1 }).run();
    const results = await Promise.all(
      Array.from({ length: 16 }, () => queuedGuest(guestRuns(), "same"))
    );
    expect(new Set(results.map((r) => r.runId)).size).toBe(1);
    expect(runRowCount()).toBe(1);
    const retry = await guestRuns().startForGuest(
      grant,
      { ...guestInput(), requestId: "same" },
      { guestSessionToken, offerLater: true, sessionId: results[0]?.sessionId }
    );
    expect(retry.runId).toBe(results[0]?.runId ?? "missing");
    await expect(queuedGuest(guestRuns(), "next")).rejects.toBeInstanceOf(
      ForbiddenError
    );
  });

  test("zero cap and revoked grant at the insertion boundary roll back all writes", async () => {
    await setupArtifact();
    db.update(artifactMembers).set({ agentRunsPerDay: 0 }).run();
    await expect(queuedGuest(guestRuns())).rejects.toBeInstanceOf(
      ForbiddenError
    );
    expect(runRowCount()).toBe(0);
    expect(db.select().from(sessionRows).all()).toHaveLength(0);
    db.update(artifactMembers).set({ agentRunsPerDay: 20 }).run();
    let raced = false;
    const service = guestRuns({
      atomic: async (statements) => {
        if (!raced) {
          raced = true;
          db.update(artifactMembers).set({ revokedAt: START }).run();
        }
        await sqliteAtomic(db)(statements);
      },
    });
    await expect(queuedGuest(service)).rejects.toBeInstanceOf(ForbiddenError);
    expect(runRowCount()).toBe(0);
    expect(db.select().from(sessionRows).all()).toHaveLength(0);
  });

  test("forged and signed-out sessions cannot start or replay a previously valid request", async () => {
    await setupArtifact();
    await queuedGuest(guestRuns(), "valid");
    await expect(
      guestRuns().startForGuest(grant, guestInput(), {
        guestSessionToken: `hm_guest_${"b".repeat(43)}`,
        offerLater: true,
      })
    ).rejects.toBeInstanceOf(ForbiddenError);
    db.delete(guestSessions).run();
    await expect(queuedGuest(guestRuns(), "valid")).rejects.toBeInstanceOf(
      ForbiddenError
    );
    expect(runRowCount()).toBe(1);
  });

  for (const change of [
    "revoke",
    "expire",
    "session expiry",
    "workspace switch",
    "workspace move",
    "delete",
    "viewer",
  ] as const) {
    test(
      "current " +
        change +
        " fences dispatch, claim, resume and run operations",
      async () => {
        await setupArtifact();
        const service = guestRuns();
        const started = await queuedGuest(service);
        await service.claimRun(SYSTEM_PRINCIPAL, started.runId);
        await service.markWaiting(SYSTEM_PRINCIPAL, started.runId);
        if (change === "revoke") {
          db.update(artifactMembers).set({ revokedAt: START }).run();
        }
        if (change === "expire") {
          advance(24 * 60 * 60 * SECOND);
        }
        if (change === "session expiry") {
          db.update(guestSessions).set({ expiresAt: START }).run();
        }
        if (change === "workspace switch") {
          db.update(workspaceRows).set({ liveGuestsEnabled: false }).run();
        }
        if (change === "workspace move") {
          db.update(guestSessions).set({ workspaceId: "w2" }).run();
        }
        if (change === "delete") {
          db.update(artifacts).set({ deletedAt: START }).run();
        }
        if (change === "viewer") {
          db.update(artifactMembers).set({ role: "viewer" }).run();
        }
        await expect(
          service.markRunning(SYSTEM_PRINCIPAL, started.runId)
        ).rejects.toBeInstanceOf(ForbiddenError);
        await expect(
          service.heartbeatRun(SYSTEM_PRINCIPAL, started.runId)
        ).rejects.toBeInstanceOf(ForbiddenError);
        await expect(
          service.ingestRunEvents(SYSTEM_PRINCIPAL, started.runId, [])
        ).rejects.toBeInstanceOf(ForbiddenError);
        await expect(
          service.completeRun(SYSTEM_PRINCIPAL, started.runId, {
            status: "done",
          })
        ).rejects.toBeInstanceOf(ForbiddenError);
        const principal = runPrincipal(started.runId, spyAgentId);
        await expect(
          service.getRun(principal, started.runId)
        ).rejects.toBeInstanceOf(ForbiddenError);
        // Restore queue status to exercise the actual dispatch and claim entry points.
        db.update(runRows).set({ status: "queued" }).run();
        await expect(
          service.offerQueuedRun(SYSTEM_PRINCIPAL, started.runId)
        ).rejects.toBeInstanceOf(ForbiddenError);
        await expect(
          service.claimRun(SYSTEM_PRINCIPAL, started.runId)
        ).rejects.toBeInstanceOf(ForbiddenError);
        expect(dispatched).toHaveLength(0);
      }
    );
  }

  for (const change of ["grant", "session", "workspace"] as const) {
    for (const boundary of ["masker", "second insert", "blob"] as const) {
      test(`guest event ingestion fences ${change} revocation during ${boundary}`, async () => {
        await setupArtifact();
        const phase = new Set<string>();
        const revoke = () => {
          if (change === "grant") {
            db.update(artifactMembers).set({ revokedAt: START }).run();
          }
          if (change === "session") {
            db.update(guestSessions).set({ expiresAt: START }).run();
          }
          if (change === "workspace") {
            db.update(workspaceRows).set({ liveGuestsEnabled: false }).run();
          }
        };
        const service = guestRuns({
          blobs: {
            ...blobs,
            put: async (key, body) => {
              await blobs.put(key, body);
              if (phase.has("ingesting") && boundary === "blob") {
                revoke();
              }
            },
          },
          secrets: {
            announceDelivery: () => Promise.resolve(),
            maskerFor: async () => {
              if (phase.has("ingesting") && boundary === "masker") {
                revoke();
              }
              await Promise.resolve();
              return null;
            },
            resolveForAgent: () =>
              Promise.reject(new Error("Unused guest secret resolution")),
          },
        });
        const started = await queuedGuest(service);
        await service.claimRun(SYSTEM_PRINCIPAL, started.runId);
        phase.add("ingesting");
        const insert = db.insert.bind(db);
        let eventInserts = 0;
        const hook = spyOn(db, "insert").mockImplementation((table) => {
          if (Object.is(table, eventRows)) {
            eventInserts += 1;
            if (boundary === "second insert" && eventInserts === 2) {
              revoke();
            }
          }
          return insert(table);
        });
        try {
          await expect(
            service.ingestRunEvents(SYSTEM_PRINCIPAL, started.runId, [
              {
                payload: {
                  text: boundary === "blob" ? "x".repeat(70_000) : "first",
                },
                seq: 1,
                type: "message.assistant",
              },
              {
                payload: { text: "second" },
                seq: 2,
                type: "message.assistant",
              },
            ])
          ).rejects.toBeInstanceOf(ForbiddenError);
          const written = db
            .select()
            .from(eventRows)
            .where(eq(eventRows.runId, started.runId))
            .all()
            .filter((row) => row.seq !== null);
          expect(written.map((row) => row.seq)).toEqual(
            boundary === "second insert" ? [1] : []
          );
          await expect(
            service.ingestRunEvents(SYSTEM_PRINCIPAL, started.runId, [
              { payload: { text: "retry" }, seq: 2, type: "message.assistant" },
            ])
          ).rejects.toBeInstanceOf(ForbiddenError);
        } finally {
          hook.mockRestore();
        }
      });
    }
  }

  test("legacy machine claim never resolves guest secrets or emits a token", async () => {
    await setupArtifact();
    let secretsRead = false;
    const service = guestRuns({
      runTokenKey: RUN_TOKEN_KEY,
      secrets: {
        announceDelivery: () => Promise.resolve(),
        maskerFor: () => Promise.resolve(null),
        resolveForAgent: () => {
          secretsRead = true;
          return Promise.reject(new Error("must not read"));
        },
      },
    });
    const started = await queuedGuest(service);
    await expect(
      service.claimRunForMachine(
        { kind: "machine", machineId: "m1", workspaceId: WORKSPACE },
        started.runId,
        { platformUrl: "https://example.com" }
      )
    ).rejects.toBeInstanceOf(ForbiddenError);
    expect(secretsRead).toBe(false);
    expect(runRow(started.runId)?.status).toBe("queued");
  });

  for (const operation of ["claim", "resume"] as const) {
    test(`revocation between ${operation} preflight and UPDATE cannot transition the run`, async () => {
      await setupArtifact();
      const service = guestRuns();
      const started = await queuedGuest(service);
      if (operation === "resume") {
        await service.claimRun(SYSTEM_PRINCIPAL, started.runId);
        await service.markWaiting(SYSTEM_PRINCIPAL, started.runId);
      }
      const update = db.update.bind(db);
      let raced = false;
      const hook = spyOn(db, "update").mockImplementation((table) => {
        if (Object.is(table, runRows) && !raced) {
          raced = true;
          update(artifactMembers).set({ revokedAt: START }).run();
        }
        return update(table);
      });
      try {
        if (operation === "claim") {
          await expect(
            service.claimRun(SYSTEM_PRINCIPAL, started.runId)
          ).rejects.toBeInstanceOf(ForbiddenError);
        } else {
          await expect(
            service.markRunning(SYSTEM_PRINCIPAL, started.runId)
          ).rejects.toBeInstanceOf(ForbiddenError);
        }
        expect(raced).toBe(true);
        expect(runRow(started.runId)?.status).toBe(
          operation === "claim" ? "queued" : "waiting"
        );
      } finally {
        hook.mockRestore();
      }
    });
  }

  test("credential rotation preserves run authority and replacement grants never revive old runs", async () => {
    await setupArtifact();
    const service = guestRuns();
    const started = await queuedGuest(service);
    db.update(guestSessions)
      .set({ tokenHash: await hashToken("rotated-token") })
      .run();
    await service.offerQueuedRun(SYSTEM_PRINCIPAL, started.runId);
    expect(dispatched).toContain(started.runId);
    db.update(artifactMembers).set({ revokedAt: START }).run();
    db.insert(artifactMembers)
      .values({
        artifactId,
        createdAt: START,
        createdBy: "u1",
        expiresAt: grant.expiresAt,
        guestId: "g1",
        id: "replacement",
        principalKind: "guest",
        role: "editor",
        workspaceId: WORKSPACE,
      })
      .run();
    await expect(
      service.claimRun(SYSTEM_PRINCIPAL, started.runId)
    ).rejects.toBeInstanceOf(ForbiddenError);
  });

  test("a retry racing revocation cannot return a previously authorized run", async () => {
    await setupArtifact();
    const service = guestRuns();
    await queuedGuest(service, "repeat");
    let raced = false;
    const retry = guestRuns({
      atomic: async (statements) => {
        if (!raced) {
          raced = true;
          db.update(artifactMembers).set({ revokedAt: START }).run();
        }
        await sqliteAtomic(db)(statements);
      },
    });
    await expect(queuedGuest(retry, "repeat")).rejects.toBeInstanceOf(
      ForbiddenError
    );
    expect(runRowCount()).toBe(1);
  });

  test("emergency switch is live and missing callback fails closed", async () => {
    await setupArtifact();
    let off = false;
    const service = guestRuns({ guestsOff: () => off });
    const started = await queuedGuest(service);
    off = true;
    await expect(
      service.offerQueuedRun(SYSTEM_PRINCIPAL, started.runId)
    ).rejects.toBeInstanceOf(ForbiddenError);
    await expect(queuedGuest(service)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(
      queuedGuest(guestRuns({ guestsOff: undefined }))
    ).rejects.toBeInstanceOf(ForbiddenError);
  });

  test("trusted guest presence forces member approvals regardless of stored agent rules", async () => {
    await setupArtifact();
    const service = guestRuns();
    const member = await service.startRun(user, guestInput(), {
      offerLater: true,
    });
    let present = false;
    const make = (guestPresence?: () => Promise<boolean>) =>
      createRequestsService({
        atomic: sqliteAtomic(db),
        clock,
        db,
        events,
        guestPresence,
        runs: service,
        secrets: { maskerFor: () => Promise.resolve(null) },
      });
    const requests = make(() => Promise.resolve(present));
    const input = { runId: member.runId, toolKey: "harbourmaster/slack_send" };
    expect(await requests.needsApproval(SYSTEM_PRINCIPAL, input)).toBe(false);
    present = true;
    expect(await requests.needsApproval(SYSTEM_PRINCIPAL, input)).toBe(true);
    present = false;
    expect(await requests.needsApproval(SYSTEM_PRINCIPAL, input)).toBe(false);
    expect(await make().needsApproval(SYSTEM_PRINCIPAL, input)).toBe(true);
  });

  test("guest requests are owner-visible, member-answerable and guest answers are denied", async () => {
    await setupArtifact();
    const service = guestRuns();
    const requests = createRequestsService({
      atomic: sqliteAtomic(db),
      clock,
      db,
      events,
      runs: service,
      secrets: { maskerFor: () => Promise.resolve(null) },
    });
    const started = await queuedGuest(service);
    await service.claimRun(SYSTEM_PRINCIPAL, started.runId);
    expect(
      await requests.needsApproval(SYSTEM_PRINCIPAL, {
        runId: started.runId,
        toolKey: "anything",
      })
    ).toBe(true);
    const request = await requests.open(SYSTEM_PRINCIPAL, {
      input: {},
      kind: "approval",
      runId: started.runId,
      toolName: "document_read",
      toolUseId: "call",
    });
    expect((await requests.listPending(user)).map((r) => r.id)).toContain(
      request.id
    );
    expect(await requests.listPending(colleague)).toHaveLength(0);
    await expect(
      requests.answer(runPrincipal(started.runId, spyAgentId), {
        answer: { decision: "allow_once" },
        requestId: request.id,
        via: "web",
      })
    ).rejects.toBeInstanceOf(ForbiddenError);
    db.insert(artifactMembers)
      .values({
        artifactId,
        createdAt: START,
        createdBy: "u1",
        id: "member",
        principalKind: "user",
        role: "viewer",
        userId: "u2",
        workspaceId: WORKSPACE,
      })
      .run();
    expect((await requests.listPending(colleague)).map((r) => r.id)).toContain(
      request.id
    );
    await requests.answer(colleague, {
      answer: { decision: "allow_once" },
      requestId: request.id,
      via: "web",
    });
    expect(runRow(started.runId)?.status).toBe("running");
  });
  test("GuestGrant is rejected by the Principal-only type contract", () => {
    const compileOnly = () => {
      // @ts-expect-error a GuestGrant is not an authenticated Principal
      runs.startRun(grant, guestInput());
    };
    expect(typeof compileOnly).toBe("function");
  });
  test("stores guest identity, null delegation and artifact scope on every queued event", async () => {
    await setupArtifact();
    const service = guestRuns();
    const started = await service.startForGuest(grant, guestInput(), {
      guestSessionToken,
      offerLater: true,
    });
    const row = runRow(started.runId);
    expect(row?.actorKind).toBe("guest");
    expect(row?.actorId).toBe("g1");
    expect(row?.onBehalfOfUserId).toBeNull();
    expect(row?.scopeArtifactId).toBe(artifactId);
    expect(
      runEvents(started.runId).map((e) => [e.actorKind, e.actorId])
    ).toEqual([
      ["guest", "g1"],
      ["guest", "g1"],
    ]);
    const caller = runPrincipal(started.runId, spyAgentId);
    expect((await service.getRun(caller, started.runId)).id).toBe(
      started.runId
    );
    const guestSessionsService = createSessionsService({
      authorizeScopedRun: service.authorizeScopedRun,
      clock,
      db,
      events,
    });
    expect((await guestSessionsService.get(caller, started.sessionId)).id).toBe(
      started.sessionId
    );
    const next = await service.startForGuest(grant, guestInput(), {
      guestSessionToken,
      offerLater: true,
      sessionId: started.sessionId,
    });
    expect(next.sessionId).toBe(started.sessionId);
    expect(runRow(next.runId)?.scopeArtifactId).toBe(artifactId);
  });
  test("a guest start is refused while the workspace is at its weekly cap", async () => {
    await setupArtifact();
    db.update(workspaceRows).set({ weeklyCapCents: 100 }).run();
    const overCap = {
      enforceCap: () => Promise.resolve(),
      workspaceOver: () => Promise.resolve(true),
    };
    const service = guestRuns({ spend: overCap });

    await expect(queuedGuest(service)).rejects.toMatchObject({
      code: "conflict",
      reason: ERROR_REASON.agentPaused,
    });
    await expect(
      service.guestReadiness(grant, spyAgentId)
    ).rejects.toMatchObject({ reason: ERROR_REASON.agentPaused });
    const underCap = guestRuns({
      spend: { ...overCap, workspaceOver: () => Promise.resolve(false) },
    });
    expect((await queuedGuest(underCap)).runId).toBeTruthy();
  });
  test("fails closed without verifier or scoped runtime and rejects expired/viewer/mismatched grants", async () => {
    for (const service of [
      buildRuns(),
      guestRuns({ authorizeGuestGrant: undefined }),
      guestRuns({ guestRuntimeReady: () => false }),
    ]) {
      // biome-ignore lint/performance/noAwaitInLoops: exercise each independent authorization failure
      await expect(
        service.startForGuest(grant, guestInput())
      ).rejects.toBeInstanceOf(ForbiddenError);
    }
    for (const bad of [
      { ...grant, expiresAt: START },
      { ...grant, role: "viewer" as const },
      { ...grant, workspaceId: "w2" },
      { ...grant, artifactId: "22222222-2222-4222-8222-222222222222" },
    ]) {
      // biome-ignore lint/performance/noAwaitInLoops: exercise each independent authorization failure
      await expect(
        guestRuns().startForGuest(bad, guestInput())
      ).rejects.toBeInstanceOf(ForbiddenError);
    }
    await expect(
      guestRuns({
        authorizeGuestGrant: () =>
          Promise.reject(new ForbiddenError("revoked")),
      }).startForGuest(grant, guestInput())
    ).rejects.toBeInstanceOf(ForbiddenError);
    expect(runRowCount()).toBe(0);
  });
  test("cannot continue another artifact or web session and cannot hand off", async () => {
    await setupArtifact();
    const web = await start(user, spyAgentId);
    await expect(
      guestRuns().startForGuest(grant, guestInput(), {
        guestSessionToken,
        sessionId: web.sessionId,
      })
    ).rejects.toBeInstanceOf(ForbiddenError);
    const started = await guestRuns().startForGuest(grant, guestInput(), {
      guestSessionToken,
      offerLater: true,
    });
    const principal: Principal = {
      agentId: spyAgentId,
      kind: "run",
      runId: started.runId,
      workspaceId: WORKSPACE,
    };
    await expect(start(principal, await addSpyAgent())).rejects.toBeInstanceOf(
      ForbiddenError
    );
  });
  test("artifact authorization applies to direct and sessionId starts", async () => {
    await setupArtifact();
    await expect(runs.startRun(colleague, guestInput())).rejects.toBeInstanceOf(
      ServiceError
    );
    const own = await runs.startRun(user, guestInput(), { offerLater: true });
    await expect(
      start(colleague, spyAgentId, {}, "forge continuation", {
        sessionId: own.sessionId,
      })
    ).rejects.toBeInstanceOf(ServiceError);
  });
  test("history and live names use actor lookups, never payload identity or guest email", async () => {
    db.insert(guestIdentities)
      .values({
        createdAt: START,
        displayName: "Ana",
        email: "private@example.com",
        id: "g1",
        workspaceId: WORKSPACE,
      })
      .run();
    const people = async () =>
      new Map([["u1", { email: "private-member@example.com", name: "Dom" }]]);
    const service = createEventsService({ blobs, db, people });
    const live: EventRecord[] = [];
    service.onAppend((event) => {
      live.push(event);
      return Promise.resolve();
    });
    for (const actor of [
      { id: "u1", kind: "user" as const },
      { id: "g1", kind: "guest" as const },
      { id: "unknown", kind: "guest" as const },
    ]) {
      // biome-ignore lint/performance/noAwaitInLoops: compare persisted and live event order
      await service.append({
        actor,
        payload: { actorDisplay: { name: "Forged owner" }, text: "hello" },
        sessionId: null,
        type: "message.user",
        workspaceId: WORKSPACE,
      });
    }
    const history = await service.query(user, WORKSPACE, {
      types: ["message.user"],
    });
    expect(history.map((e) => e.actorDisplay)).toEqual(
      live.map((e) => e.actorDisplay)
    );
    expect(history.map((e) => e.actorDisplay)).toEqual([
      { name: "Dom" },
      { name: "Ana" },
      undefined,
    ]);
    expect(JSON.stringify(history.map((e) => e.actorDisplay))).not.toContain(
      "example.com"
    );
  });
});

test("scoped guest runs see only their artifact session, and revoked membership hides it", async () => {
  const artifactId = "11111111-1111-4111-8111-111111111111";
  db.insert(artifacts)
    .values({
      audience: "private",
      createdAt: START,
      createdById: "u1",
      createdByKind: "user",
      id: artifactId,
      kind: "document",
      ownerUserId: "u1",
      title: "Doc",
      updatedAt: START,
      workspaceId: WORKSPACE,
    })
    .run();
  db.insert(guestIdentities)
    .values({
      createdAt: START,
      displayName: "Ana",
      email: "private@example.com",
      id: "g1",
      workspaceId: WORKSPACE,
    })
    .run();
  db.insert(artifactMembers)
    .values({
      artifactId,
      createdAt: START,
      createdBy: "u1",
      expiresAt: "2099-01-01T00:00:00.000Z",
      guestId: "g1",
      id: "gm1",
      principalKind: "guest",
      role: "commenter",
      workspaceId: WORKSPACE,
    })
    .run();
  await seedGuestSession();
  const service = buildRuns({
    authorizeGuestGrant: () => Promise.resolve(),
    guestRuntimeReady: () => true,
    guestsOff: () => false,
  });
  const own = await service.startForGuest(
    {
      artifactId,
      expiresAt: "2099-01-01T00:00:00.000Z",
      guestId: "g1",
      role: "commenter",
      workspaceId: WORKSPACE,
    },
    {
      agentId: spyAgentId,
      input: { text: "hello" },
      reply: { kind: "none" },
      session: { externalKey: artifactId, origin: "artifact" },
    },
    { guestSessionToken, offerLater: true }
  );
  const other = await start(
    user,
    spyAgentId,
    { session: { externalKey: "unrelated", origin: "slack" } },
    "private context",
    { offerLater: true }
  );
  const principal: Principal = {
    agentId: spyAgentId,
    kind: "run",
    runId: own.runId,
    workspaceId: WORKSPACE,
  };
  const sessionsService = createSessionsService({
    authorizeScopedRun: service.authorizeScopedRun,
    db,
    events,
  });
  expect((await sessionsService.get(principal, own.sessionId)).id).toBe(
    own.sessionId
  );
  await expect(
    sessionsService.get(principal, other.sessionId)
  ).rejects.toBeInstanceOf(ServiceError);
  await expect(service.getRun(principal, other.runId)).rejects.toBeInstanceOf(
    ServiceError
  );
  db.update(artifactMembers)
    .set({ revokedAt: START })
    .where(eq(artifactMembers.id, "gm1"))
    .run();
  await expect(
    sessionsService.get(principal, own.sessionId)
  ).rejects.toBeInstanceOf(ForbiddenError);
  await expect(
    buildRuns().offerQueuedRun(SYSTEM_PRINCIPAL, own.runId)
  ).rejects.toBeInstanceOf(ForbiddenError);
});

test("ordinary runs cannot read private artifact summaries after grant revocation", async () => {
  const artifactId = "11111111-1111-4111-8111-111111111111";
  db.insert(artifacts)
    .values({
      audience: "private",
      createdAt: START,
      createdById: "u1",
      createdByKind: "user",
      id: artifactId,
      kind: "document",
      ownerUserId: "u1",
      title: "Private",
      updatedAt: START,
      workspaceId: WORKSPACE,
    })
    .run();
  const target = await start(
    user,
    spyAgentId,
    { session: { externalKey: artifactId, origin: "artifact" } },
    "private",
    { offerLater: true }
  );
  const caller = await start(colleague, spyAgentId, {}, "ordinary", {
    offerLater: true,
  });
  const principal: Principal = {
    agentId: spyAgentId,
    kind: "run",
    runId: caller.runId,
    workspaceId: WORKSPACE,
  };
  await expect(runs.getRun(principal, target.runId)).rejects.toBeInstanceOf(
    ServiceError
  );
  await expect(
    runs.waitForRun(principal, target.runId, 0)
  ).rejects.toBeInstanceOf(ServiceError);
  db.insert(artifactMembers)
    .values({
      artifactId,
      createdAt: START,
      createdBy: "u1",
      id: "ordinary-member",
      principalKind: "user",
      role: "commenter",
      userId: "u2",
      workspaceId: WORKSPACE,
    })
    .run();
  expect((await runs.getRun(principal, target.runId)).id).toBe(target.runId);
  db.update(artifactMembers)
    .set({ revokedAt: START })
    .where(eq(artifactMembers.id, "ordinary-member"))
    .run();
  await expect(runs.getRun(principal, target.runId)).rejects.toBeInstanceOf(
    ServiceError
  );
  await expect(
    runs.waitForRun(principal, target.runId, 0)
  ).rejects.toBeInstanceOf(ServiceError);
  await expect(
    runs.getRun({ ...principal, runId: "missing" }, target.runId)
  ).rejects.toBeInstanceOf(ServiceError);
  await expect(
    runs.getRun({ ...principal, workspaceId: "w2" }, target.runId)
  ).rejects.toBeInstanceOf(ServiceError);
  expect((await runs.getRun(principal, caller.runId)).id).toBe(caller.runId);
});

test("legacy daemon cannot claim an artifact session before receiving any runtime capabilities", async () => {
  const service = buildRuns({ runTokenKey: RUN_TOKEN_KEY });
  const started = await start(user, spyAgentId);
  await db
    .update(sessionRows)
    .set({ externalKey: "source", origin: "artifact" })
    .where(eq(sessionRows.id, started.sessionId));
  const machine: Principal = {
    kind: "machine",
    machineId: "m1",
    workspaceId: WORKSPACE,
  };
  await expect(
    service.claimRunForMachine(machine, started.runId, {
      platformUrl: "https://example.test",
      requestsForDaemon: true,
    })
  ).rejects.toThrow("currentApprovalsRequired");
  expect(runRow(started.runId)?.status).toBe("queued");
  const claim = await service.claimRunForMachine(machine, started.runId, {
    currentApprovalsForDaemon: true,
    platformUrl: "https://example.test",
    requestsForDaemon: true,
  });
  expect(claim.currentApprovals).toBe(true);
});

describe("subagents", () => {
  const parentRun = async () => {
    await db
      .update(agentRows)
      .set({ subagents: true })
      .where(eq(agentRows.id, spyAgentId));
    const parent = await start(user, spyAgentId);
    await runs.claimRun(SYSTEM_PRINCIPAL, parent.runId);
    return { ...parent, principal: runPrincipal(parent.runId, spyAgentId) };
  };

  test.each(["linux-vm", "attached-cloud", "attached-managed"] as const)(
    "%s agents neither receive tools nor start helpers, and claims remain serial",
    async (computer) => {
      const parent = await parentRun();
      const runtime = computer === "attached-managed" ? "managed" : "cloud";
      await db
        .update(agentRows)
        .set({
          computerMachineId: computer === "linux-vm" ? null : "m1",
          runtime,
          runtimeConfig: JSON.stringify({
            environment: computer === "linux-vm" ? "linux-vm" : "isolate",
          }),
        })
        .where(eq(agentRows.id, spyAgentId));
      expect(await runs.subagentTools(parent.principal)).toBeUndefined();
      await expect(
        runs.startSubagent(parent.principal, { model: "haiku", task: "work" })
      ).rejects.toThrow(
        "Agents with a computer cannot start subagents yet, because they share one computer."
      );
      runs = buildRuns({ adapters: [{ ...spy, kind: runtime }] });
      const queued = await start(user, spyAgentId);
      await db
        .update(runRows)
        .set({ subagentLevel: 1 })
        .where(eq(runRows.id, queued.runId));
      await expect(
        runs.claimRun(SYSTEM_PRINCIPAL, queued.runId)
      ).rejects.toThrow("cannot be claimed");
    }
  );

  test("machine helpers require the parallel-subagents daemon feature", async () => {
    const parent = await parentRun();
    expect(await runs.subagentTools(parent.principal)).toEqual({ start: true });
    const child = await runs.startSubagent(parent.principal, {
      model: "haiku",
      task: "supported",
    });
    expect(runRow(child.id)?.parentRunId).toBe(parent.runId);
    await db
      .update(machines)
      .set({ capabilities: "{}" })
      .where(eq(machines.id, "m1"));
    expect(await runs.subagentTools(parent.principal)).toBeUndefined();
    await expect(
      runs.startSubagent(parent.principal, { model: "haiku", task: "work" })
    ).rejects.toThrow(
      "Update the agentum client on this machine to use subagents."
    );
  });

  test("hand-offs and their helpers are outside the caller's subagent tree", async () => {
    const parent = await parentRun();
    const other = await agents.create(user, {
      machineId: "m1",
      model: "sonnet",
      name: "Other",
      runtime: "machine",
    });
    await db
      .update(agentRows)
      .set({ handsTo: JSON.stringify([other.id]) })
      .where(eq(agentRows.id, spyAgentId));
    await db
      .update(agentRows)
      .set({ subagents: true })
      .where(eq(agentRows.id, other.id));
    const handoff = await start(parent.principal, other.id, {
      session: { origin: "mcp" },
    });
    await runs.claimRun(SYSTEM_PRINCIPAL, handoff.runId);
    const helper = await runs.startSubagent(
      runPrincipal(handoff.runId, other.id),
      { model: "haiku", task: "B's helper" }
    );
    await runs.claimRun(SYSTEM_PRINCIPAL, helper.id);
    await expect(runs.getRun(parent.principal, helper.id)).rejects.toThrow(
      "Run not found"
    );
    await expect(
      runs.subagentStatus(parent.principal, helper.id)
    ).rejects.toThrow("Subagent not found");
    await expect(
      runs.messageSubagent(parent.principal, helper.id, "hello")
    ).rejects.toThrow("Subagent not found");
    await expect(
      runs.stopSubagent(parent.principal, helper.id)
    ).rejects.toThrow("Subagent not found");
    expect(await runs.listSubagents(parent.principal)).toEqual([]);
    await runs.completeRun(SYSTEM_PRINCIPAL, parent.runId, { status: "done" });
    expect(runRow(handoff.runId)?.status).toBe("running");
    expect(runRow(helper.id)?.status).toBe("running");
  });

  test("disabling subagents preserves management of existing helpers and records the stopping run", async () => {
    const parent = await parentRun();
    const child = await runs.startSubagent(parent.principal, {
      model: "haiku",
      task: "work",
    });
    await db
      .update(agentRows)
      .set({ subagents: false })
      .where(eq(agentRows.id, spyAgentId));
    expect(await runs.subagentTools(parent.principal)).toEqual({
      message: false,
      start: false,
    });
    expect((await runs.subagentStatus(parent.principal, child.id)).id).toBe(
      child.id
    );
    expect(await runs.listSubagents(parent.principal)).toHaveLength(1);
    await expect(
      runs.startSubagent(parent.principal, { model: "haiku", task: "work" })
    ).rejects.toThrow();
    await expect(
      runs.messageSubagent(parent.principal, child.id, "more")
    ).rejects.toThrow();
    await runs.stopSubagent(parent.principal, child.id);
    expect(
      runEvents(child.id).find((event) => event.type === "run.cancelled")
    ).toMatchObject({ actorId: parent.runId, actorKind: "run" });
  });

  test("cancelling a parent reaches its adapter before failing child cancellation", async () => {
    const parent = await parentRun();
    const child = await runs.startSubagent(parent.principal, {
      model: "haiku",
      task: "work",
    });
    const cancelled: string[] = [];
    runs = buildRuns({
      adapters: [
        {
          ...spy,
          cancel: (_db, run) => {
            cancelled.push(run.id);
            if (run.id === child.id) {
              throw new Error("child cancel failed");
            }
            return Promise.resolve();
          },
        },
      ],
    });
    const log = spyOn(console, "error").mockImplementation(() => {
      /* The assertion checks that the failure was logged. */
    });
    try {
      await runs.cancelRun(user, parent.runId);
      expect(cancelled).toEqual([parent.runId, child.id]);
      expect(log).toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
  });

  test.each([true, false])(
    "ending a helper offers its follow-up once (older agent queue: %s)",
    async (hasOlder) => {
      runs = buildRuns({ adapters: [{ ...spy, offerNextOnEnd: true }] });
      const parent = await parentRun();
      const child = await runs.startSubagent(parent.principal, {
        model: "haiku",
        task: "work",
      });
      await runs.claimRun(SYSTEM_PRINCIPAL, child.id);
      const older = hasOlder ? await start(user, spyAgentId) : null;
      const followup = await runs.messageSubagent(
        parent.principal,
        child.id,
        "more"
      );
      dispatched.length = 0;
      await runs.completeRun(SYSTEM_PRINCIPAL, child.id, { status: "done" });
      // The child's end also queues a wake for its parent; this test is about the follow-up.
      expect(
        dispatched.filter(
          (id) => !runRow(id)?.requestId?.startsWith("handoff-wake:")
        )
      ).toEqual(older ? [older.runId, followup.id] : [followup.id]);
    }
  );

  test("disabled agents and level two runs do not receive start", async () => {
    const disabled = await start(user, spyAgentId);
    await runs.claimRun(SYSTEM_PRINCIPAL, disabled.runId);
    expect(
      await runs.subagentTools(runPrincipal(disabled.runId, spyAgentId))
    ).toBeUndefined();
    await runs.completeRun(SYSTEM_PRINCIPAL, disabled.runId, {
      status: "done",
    });
    const parent = await parentRun();
    const child = await runs.startSubagent(parent.principal, {
      model: "haiku",
      task: "first",
    });
    await runs.claimRun(SYSTEM_PRINCIPAL, child.id);
    const childPrincipal = runPrincipal(child.id, spyAgentId);
    const grandchild = await runs.startSubagent(childPrincipal, {
      model: "sonnet",
      task: "second",
    });
    await runs.claimRun(SYSTEM_PRINCIPAL, grandchild.id);
    const grandchildPrincipal = runPrincipal(grandchild.id, spyAgentId);
    expect(await runs.subagentTools(grandchildPrincipal)).toEqual({
      start: false,
    });
    await expect(
      runs.startSubagent(grandchildPrincipal, { model: "haiku", task: "third" })
    ).rejects.toThrow("two levels");
  });

  test("child has its own model, session, delegation and idempotent request", async () => {
    const parent = await parentRun();
    const input = {
      model: "haiku",
      requestId: "child-1",
      task: "parallel work",
      tools: ["read"],
    };
    const child = await runs.startSubagent(parent.principal, input);
    const row = runRow(child.id);
    if (!row) {
      throw new Error("child missing");
    }
    expect(row).toMatchObject({
      depth: 1,
      model: "haiku",
      onBehalfOfUserId: "u1",
      parentRunId: parent.runId,
      subagentLevel: 1,
    });
    expect(row.sessionId).not.toBe(parent.sessionId);
    await runs.claimRun(SYSTEM_PRINCIPAL, child.id);
    expect(
      await runs.subagentTools(runPrincipal(child.id, spyAgentId))
    ).toEqual({ start: true });
    expect((await runs.startSubagent(parent.principal, input)).id).toBe(
      child.id
    );
    expect(await runs.listSubagents(parent.principal)).toMatchObject([
      { id: child.id, model: "haiku", summary: "parallel work" },
    ]);
    await runs.completeRun(SYSTEM_PRINCIPAL, child.id, {
      status: "done",
      text: "answer",
    });
    expect(
      (await runs.subagentStatus(parent.principal, child.id)).resultText
    ).toBe("answer");
    const followup = await runs.messageSubagent(
      parent.principal,
      child.id,
      "more please"
    );
    expect(followup.sessionId).toBe(child.sessionId);
    expect(runRow(followup.id)?.parentRunId).toBe(parent.runId);
    expect(runRow(followup.id)?.model).toBe("haiku");
  });

  test("runtime model and access escalation are refused", async () => {
    const parent = await parentRun();
    await expect(
      runs.startSubagent(parent.principal, {
        model: "openrouter:z-ai/glm-5.3",
        task: "work",
      })
    ).rejects.toThrow("Anthropic models only");
    await expect(
      runs.startSubagent(parent.principal, {
        connectors: ["missing"],
        model: "haiku",
        task: "work",
      })
    ).rejects.toThrow("cannot gain connectors");
    await expect(
      runs.startSubagent(parent.principal, {
        model: "haiku",
        secrets: ["missing"],
        task: "work",
      })
    ).rejects.toThrow("cannot gain secrets");
  });

  test("five live children and retries are checked across concurrent starts", async () => {
    const parent = await parentRun();
    const results = await Promise.allSettled(
      Array.from({ length: 6 }, (_, i) =>
        runs.startSubagent(parent.principal, {
          model: "haiku",
          requestId: `worker-${i}`,
          task: `worker ${i}`,
        })
      )
    );
    expect(
      results.filter((result) => result.status === "fulfilled")
    ).toHaveLength(5);
    expect(
      results.filter((result) => result.status === "rejected")
    ).toHaveLength(1);
    const [first] = results;
    if (first?.status !== "fulfilled") {
      throw new Error("first worker failed");
    }
    expect(
      (
        await runs.startSubagent(parent.principal, {
          model: "haiku",
          requestId: "worker-0",
          task: "retry",
        })
      ).id
    ).toBe(first.value.id);
  });

  test("another run cannot read or stop a child", async () => {
    const parent = await parentRun();
    const child = await runs.startSubagent(parent.principal, {
      model: "haiku",
      task: "private work",
    });
    const otherAgent = await addSpyAgent();
    await db
      .update(agentRows)
      .set({ subagents: true })
      .where(eq(agentRows.id, otherAgent));
    const other = await start(user, otherAgent);
    await runs.claimRun(SYSTEM_PRINCIPAL, other.runId);
    const principal = runPrincipal(other.runId, otherAgent);
    await expect(runs.subagentStatus(principal, child.id)).rejects.toThrow(
      "Subagent not found"
    );
    await expect(runs.stopSubagent(principal, child.id)).rejects.toThrow(
      "Subagent not found"
    );
    expect(await runs.listSubagents(principal)).toEqual([]);
  });

  test.each(["cancelled", "done", "failed"] as const)(
    "parent %s ends its live subtree",
    async (status) => {
      const parent = await parentRun();
      const child = await runs.startSubagent(parent.principal, {
        model: "haiku",
        task: "first",
      });
      await runs.claimRun(SYSTEM_PRINCIPAL, child.id);
      const grandchild = await runs.startSubagent(
        runPrincipal(child.id, spyAgentId),
        { model: "haiku", task: "second" }
      );
      if (status === "cancelled") {
        await runs.cancelRun(user, parent.runId);
      } else {
        await runs.completeRun(SYSTEM_PRINCIPAL, parent.runId, { status });
      }
      expect(runRow(child.id)?.status).toBe("cancelled");
      expect(runRow(grandchild.id)?.status).toBe("cancelled");
    }
  );

  const wakesOf = (parentRunId: string) =>
    db
      .select()
      .from(runRows)
      .where(eq(runRows.parentRunId, parentRunId))
      .all()
      .filter((row) => row.requestId?.startsWith("handoff-wake:"));

  test.each(["done", "failed"] as const)(
    "a parent that ends %s with a live subagent gets no wake for the child its end cancelled",
    async (status) => {
      const parent = await parentRun();
      const child = await runs.startSubagent(parent.principal, {
        model: "haiku",
        task: "still working",
      });
      await runs.claimRun(SYSTEM_PRINCIPAL, child.id);
      await runs.completeRun(SYSTEM_PRINCIPAL, parent.runId, { status });
      expect(runRow(child.id)?.status).toBe("cancelled");
      expect(wakesOf(parent.runId)).toEqual([]);
    }
  );

  test("a subagent cancelled while its parent is live still wakes it once", async () => {
    const parent = await parentRun();
    const child = await runs.startSubagent(parent.principal, {
      model: "haiku",
      task: "work",
    });
    await runs.stopSubagent(parent.principal, child.id);
    expect(wakesOf(parent.runId).map((row) => row.requestId)).toEqual([
      `handoff-wake:${child.id}`,
    ]);
  });

  test("a parent that read a finished subagent's result is not woken for it", async () => {
    const parent = await parentRun();
    const child = await runs.startSubagent(parent.principal, {
      model: "haiku",
      task: "work",
    });
    await runs.claimRun(SYSTEM_PRINCIPAL, child.id);
    await runs.completeRun(SYSTEM_PRINCIPAL, child.id, {
      status: "done",
      text: "answer",
    });
    expect(
      (await runs.subagentStatus(parent.principal, child.id)).resultText
    ).toBe("answer");
    await runs.completeRun(SYSTEM_PRINCIPAL, parent.runId, { status: "done" });
    expect(
      wakesOf(parent.runId).filter((row) => row.status !== "cancelled")
    ).toEqual([]);
  });

  test("a read that lands before the child's wake is written still skips the wake", async () => {
    const reads: string[] = [];
    let parentPrincipal: Principal | undefined;
    let childId: string | undefined;
    runs = buildRuns({
      adapters: [
        {
          ...spy,
          // Offering the next run happens between the child's end and its wake.
          dispatch: async (_db, run) => {
            dispatched.push(run.id);
            if (parentPrincipal && childId && run.id !== childId) {
              const read = await runs.subagentStatus(parentPrincipal, childId);
              reads.push(read.status);
            }
          },
          offerNextOnEnd: true,
        },
      ],
    });
    const parent = await parentRun();
    const child = await runs.startSubagent(parent.principal, {
      model: "haiku",
      task: "work",
    });
    await runs.claimRun(SYSTEM_PRINCIPAL, child.id);
    // A queued follow-up makes the child's end offer a run before it wakes the parent.
    await runs.messageSubagent(parent.principal, child.id, "more");
    parentPrincipal = parent.principal;
    childId = child.id;
    await runs.completeRun(SYSTEM_PRINCIPAL, child.id, {
      status: "done",
      text: "answer",
    });
    expect(reads).toContain("done");
    expect(wakesOf(parent.runId)).toEqual([]);
  });

  test("a parent still gets a wake for a subagent whose result it did not read", async () => {
    const parent = await parentRun();
    const child = await runs.startSubagent(parent.principal, {
      model: "haiku",
      task: "work",
    });
    await runs.claimRun(SYSTEM_PRINCIPAL, child.id);
    // A read while the child is still working does not count.
    expect((await runs.subagentStatus(parent.principal, child.id)).status).toBe(
      "running"
    );
    await runs.completeRun(SYSTEM_PRINCIPAL, child.id, {
      status: "done",
      text: "answer",
    });
    const wakes = wakesOf(parent.runId);
    expect(wakes).toHaveLength(1);
    expect(wakes[0]?.status).not.toBe("cancelled");
  });

  test("wait_subagents waits for every child, returns each result, and leaves no wake", async () => {
    const parent = await parentRun();
    const first = await runs.startSubagent(parent.principal, {
      model: "haiku",
      task: "first",
    });
    const second = await runs.startSubagent(parent.principal, {
      model: "haiku",
      task: "second",
    });
    await runs.claimRun(SYSTEM_PRINCIPAL, first.id);
    await runs.claimRun(SYSTEM_PRINCIPAL, second.id);
    await runs.completeRun(SYSTEM_PRINCIPAL, first.id, {
      status: "done",
      text: "one",
    });
    let sleeps = 0;
    runs = buildRuns({
      clock: {
        now: clock.now,
        sleep: async (ms) => {
          sleeps += 1;
          advance(ms);
          if (sleeps === 2) {
            await runs.completeRun(SYSTEM_PRINCIPAL, second.id, {
              error: "boom",
              status: "failed",
            });
          }
        },
      },
    });
    const results = await runs.waitSubagents(
      parent.principal,
      [second.id, first.id],
      25_000
    );
    expect(sleeps).toBe(2);
    expect(results).toMatchObject([
      { error: "boom", id: second.id, status: "failed" },
      { id: first.id, resultText: "one", status: "done" },
    ]);
    expect(
      wakesOf(parent.runId).filter((row) => row.status !== "cancelled")
    ).toEqual([]);
  });

  test("wait_subagents returns pending children when the wait runs out, and their later end still wakes", async () => {
    const parent = await parentRun();
    const child = await runs.startSubagent(parent.principal, {
      model: "haiku",
      task: "slow",
    });
    await runs.claimRun(SYSTEM_PRINCIPAL, child.id);
    const before = nowMs;
    const [result] = await runs.waitSubagents(
      parent.principal,
      [child.id],
      25_000
    );
    expect(result?.status).toBe("running");
    expect(nowMs - before).toBe(25_000);
    await runs.completeRun(SYSTEM_PRINCIPAL, child.id, {
      status: "done",
      text: "late",
    });
    expect(wakesOf(parent.runId)).toHaveLength(1);
  });

  test("wait_subagents takes only the caller's own subagents, up to the live cap", async () => {
    const parent = await parentRun();
    const child = await runs.startSubagent(parent.principal, {
      model: "haiku",
      task: "mine",
    });
    const otherAgent = await addSpyAgent();
    await db
      .update(agentRows)
      .set({ subagents: true })
      .where(eq(agentRows.id, otherAgent));
    const other = await start(user, otherAgent);
    await runs.claimRun(SYSTEM_PRINCIPAL, other.runId);
    const otherPrincipal = runPrincipal(other.runId, otherAgent);
    await expect(
      runs.waitSubagents(otherPrincipal, [child.id], 0)
    ).rejects.toThrow("Subagent not found");
    await expect(
      runs.waitSubagents(parent.principal, [child.id, other.runId], 0)
    ).rejects.toThrow("Subagent not found");
    await expect(runs.waitSubagents(parent.principal, [], 0)).rejects.toThrow(
      "1 to 5"
    );
    await expect(
      runs.waitSubagents(
        parent.principal,
        Array.from({ length: 6 }, (_, i) => `${child.id}-${i}`),
        0
      )
    ).rejects.toThrow("1 to 5");
    expect(
      (await runs.waitSubagents(parent.principal, [child.id, child.id], 0))
        .length
    ).toBe(1);
  });

  test("a long subagent result is cut with a notice that gives its length and session", async () => {
    const parent = await parentRun();
    const child = await runs.startSubagent(parent.principal, {
      model: "haiku",
      task: "write a lot",
    });
    await runs.claimRun(SYSTEM_PRINCIPAL, child.id);
    const long = "x".repeat(9000);
    await runs.completeRun(SYSTEM_PRINCIPAL, child.id, {
      status: "done",
      text: long,
    });
    const notice = `[Cut at 8000 of 9000 characters. Read the rest with read_session on session ${child.sessionId}.]`;
    const status = await runs.subagentStatus(parent.principal, child.id);
    expect(status.resultText).toBe(`${"x".repeat(8000)}\n\n${notice}`);
    const [waited] = await runs.waitSubagents(parent.principal, [child.id], 0);
    expect(waited?.resultText).toBe(status.resultText);
    expect(runRow(child.id)?.resultText).toBe(long);
  });

  test("same-agent siblings cannot read or cancel each other", async () => {
    const parent = await parentRun();
    const first = await runs.startSubagent(parent.principal, {
      model: "haiku",
      task: "first",
    });
    const second = await runs.startSubagent(parent.principal, {
      model: "haiku",
      task: "second",
    });
    await runs.claimRun(SYSTEM_PRINCIPAL, first.id);
    const principal = runPrincipal(first.id, spyAgentId);
    await expect(runs.getRun(principal, second.id)).rejects.toThrow(
      "Run not found"
    );
    await expect(runs.subagentStatus(principal, second.id)).rejects.toThrow(
      "Subagent not found"
    );
    await expect(runs.stopSubagent(principal, second.id)).rejects.toThrow(
      "Subagent not found"
    );
  });

  test("a live handoff can start its own helpers after the handing-off run ends", async () => {
    const parent = await parentRun();
    const agentId = await addSpyAgent();
    await db
      .update(agentRows)
      .set({ subagents: true })
      .where(eq(agentRows.id, agentId));
    const handoff = await start(parent.principal, agentId);
    await runs.claimRun(SYSTEM_PRINCIPAL, handoff.runId);
    await runs.completeRun(SYSTEM_PRINCIPAL, parent.runId, { status: "done" });
    const helper = await runs.startSubagent(
      runPrincipal(handoff.runId, agentId),
      {
        model: "haiku",
        task: "late helper",
      }
    );
    expect(runRow(helper.id)?.parentRunId).toBe(handoff.runId);
    expect(runRowCount()).toBe(3);
  });

  test("handoffs and subagents share the global depth limit", async () => {
    const parent = await parentRun();
    const nextAgent = await addSpyAgent();
    await db
      .update(agentRows)
      .set({ subagents: true })
      .where(eq(agentRows.id, nextAgent));
    const handoff = await start(parent.principal, nextAgent);
    await runs.claimRun(SYSTEM_PRINCIPAL, handoff.runId);
    const child = await runs.startSubagent(
      runPrincipal(handoff.runId, nextAgent),
      { model: "haiku", task: "depth two" }
    );
    await runs.claimRun(SYSTEM_PRINCIPAL, child.id);
    const grandchild = await runs.startSubagent(
      runPrincipal(child.id, nextAgent),
      { model: "haiku", task: "depth three" }
    );
    expect(runRow(grandchild.id)?.depth).toBe(3);
    await runs.claimRun(SYSTEM_PRINCIPAL, grandchild.id);
    const third = await agents.create(user, {
      machineId: "m1",
      model: "haiku",
      name: "Spy 3",
      runtime: "machine",
    });
    await expect(
      start(runPrincipal(grandchild.id, nextAgent), third.id)
    ).rejects.toThrow("3 levels deep");
  });
});

describe("a message sent while a run works", () => {
  const send = (runId: string, text: string, requestId?: string) =>
    runs.sendWhileWorking(user, { input: { text }, requestId, runId });

  /** A cloud-kind runtime that steers or refuses, and records what it was given. */
  const steeringRuns = (takes: boolean) => {
    const steered: { runId: string; text: string }[] = [];
    const adapter: RuntimeAdapter = {
      ...spyAdapter(),
      kind: "cloud",
      offerNextOnEnd: true,
      steer: (run, message) => {
        steered.push({ runId: run.id, text: message.text });
        return Promise.resolve(takes);
      },
    };
    runs = buildRuns({ adapters: [adapter] });
    return steered;
  };

  const cloudAgent = async () =>
    (
      await agents.create(user, {
        model: "m",
        name: "Cloud",
        runtime: "cloud",
      })
    ).id;

  test("a busy cloud run takes it as a steer, shown as a message of that run", async () => {
    const steered = steeringRuns(true);
    const agentId = await cloudAgent();
    const working = await start(user, agentId);
    await runs.claimRun(SYSTEM_PRINCIPAL, working.runId);
    const runsBefore = runRowCount();

    const sent = await send(working.runId, "use the other file");

    expect(sent).toMatchObject({ kind: "steered", runId: working.runId });
    expect(steered).toEqual([
      { runId: working.runId, text: "use the other file" },
    ]);
    expect(runRowCount()).toBe(runsBefore);
    const message = runEvents(working.runId).findLast(
      (event) => event.type === "message.user"
    );
    expect(JSON.parse(message?.payload ?? "{}")).toMatchObject({
      steered: true,
      text: "use the other file",
    });
  });

  test("a steer the runtime refuses is queued, and shows no steered message", async () => {
    const steered = steeringRuns(false);
    const agentId = await cloudAgent();
    const working = await start(user, agentId);
    await runs.claimRun(SYSTEM_PRINCIPAL, working.runId);

    const sent = await send(working.runId, "and then this");

    expect(steered).toHaveLength(1);
    expect(sent.kind).toBe("queued");
    expect(sent.runId).not.toBe(working.runId);
    expect(sent.sessionId).toBe(working.sessionId);
    expect(runRow(sent.runId)?.status).not.toBe("running");
    expect(
      runEvents(working.runId).filter((event) => event.type === "message.user")
    ).toHaveLength(1);
    expect(runEvents(sent.runId).map((event) => event.type)).toContain(
      "message.user"
    );
  });

  test("a message from someone other than the run's person is queued, not steered", async () => {
    const steered = steeringRuns(true);
    const agentId = await cloudAgent();
    const working = await start(user, agentId);
    await runs.claimRun(SYSTEM_PRINCIPAL, working.runId);
    // The run works for another person in a thread this user can see.
    db.update(runRows)
      .set({ actorId: "u2", onBehalfOfUserId: "u2" })
      .where(eq(runRows.id, working.runId))
      .run();

    const sent = await send(working.runId, "use my notes instead");

    expect(steered).toEqual([]);
    expect(sent.kind).toBe("queued");
    expect(sent.runId).not.toBe(working.runId);
  });

  test("a hand-off's run working for the sender is steered", async () => {
    const steered = steeringRuns(true);
    const agentId = await cloudAgent();
    const working = await start(user, agentId);
    await runs.claimRun(SYSTEM_PRINCIPAL, working.runId);
    // A hand-off's run has the agent as its actor and works for the person.
    db.update(runRows)
      .set({ actorId: agentId, actorKind: "agent" })
      .where(eq(runRows.id, working.runId))
      .run();

    const sent = await send(working.runId, "use my notes instead");

    expect(steered).toHaveLength(1);
    expect(sent).toMatchObject({ kind: "steered", runId: working.runId });
  });

  test("a message with files is queued, not steered", async () => {
    const steered = steeringRuns(true);
    const agentId = await cloudAgent();
    const working = await start(user, agentId);
    await runs.claimRun(SYSTEM_PRINCIPAL, working.runId);
    insertFile("f-steer", WORKSPACE, "u1");

    const sent = await runs.sendWhileWorking(user, {
      input: { fileIds: ["f-steer"], text: "see this" },
      runId: working.runId,
    });

    expect(steered).toEqual([]);
    expect(sent.kind).toBe("queued");
  });

  test("a busy machine run queues it, and it starts when the run ends", async () => {
    runs = buildRuns({ adapters: [{ ...spyAdapter(), offerNextOnEnd: true }] });
    const working = await start(user, spyAgentId);
    await runs.claimRun(SYSTEM_PRINCIPAL, working.runId);

    const sent = await send(working.runId, "next, please");

    expect(sent.kind).toBe("queued");
    expect(sent.sessionId).toBe(working.sessionId);
    dispatched = [];
    await runs.completeRun(SYSTEM_PRINCIPAL, working.runId, {
      status: "done",
      text: "ok",
    });
    expect(dispatched).toEqual([sent.runId]);
  });

  test("removing a queued message cancels its run", async () => {
    runs = buildRuns({ adapters: [{ ...spyAdapter(), offerNextOnEnd: true }] });
    const working = await start(user, spyAgentId);
    await runs.claimRun(SYSTEM_PRINCIPAL, working.runId);
    const sent = await send(working.runId, "never mind");

    await runs.cancelRun(user, sent.runId);

    expect(runRow(sent.runId)?.status).toBe("cancelled");
    expect(runRow(working.runId)?.status).toBe("running");
    dispatched = [];
    await runs.completeRun(SYSTEM_PRINCIPAL, working.runId, {
      status: "done",
      text: "ok",
    });
    expect(dispatched).toEqual([]);
  });

  test("a session that takes no replies from the thread refuses the message", async () => {
    runs = buildRuns({ adapters: [{ ...spyAdapter(), offerNextOnEnd: true }] });
    const working = await start(user, spyAgentId, {
      session: { externalKey: "T1", origin: "slack" },
    });
    await runs.claimRun(SYSTEM_PRINCIPAL, working.runId);
    const before = runRowCount();

    const outcome = await failure(send(working.runId, "hello from the web"));

    expect(outcome).toMatchObject({ code: "invalid" });
    expect(runRowCount()).toBe(before);
  });

  test("another member's hidden session answers not found", async () => {
    steeringRuns(true);
    const agentId = await cloudAgent();
    const working = await start(user, agentId);
    await runs.claimRun(SYSTEM_PRINCIPAL, working.runId);
    const outcome = await failure(
      runs.sendWhileWorking(outsider, {
        input: { text: "hi" },
        runId: working.runId,
      })
    );
    expect(outcome).toBeInstanceOf(ServiceError);
  });
});

describe("parallel runs: offers and refill", () => {
  let offered: string[];

  /** A cloud runtime that offers the next run when one ends and records offers. */
  const cloudSpy = (): RuntimeAdapter => ({
    cancel: () => Promise.resolve(),
    dispatch: (_db, run) => {
      offered.push(run.id);
      return Promise.resolve();
    },
    kind: "cloud",
    offerNextOnEnd: true,
  });

  const minutesAgo = (minutes: number) =>
    new Date(nowMs - minutes * 60 * SECOND).toISOString();

  const insertCloudAgent = (id: string, limit: number) =>
    db
      .insert(agentRows)
      .values({
        createdAt: START,
        createdBy: "u1",
        id,
        instructions: "",
        liveRunLimit: limit,
        model: "m",
        name: id,
        runtime: "cloud",
        runtimeConfig: JSON.stringify({ environment: "isolate" }),
        slug: id,
        status: "active",
        workspaceId: WORKSPACE,
      })
      .run();

  const insertSession = (id: string, agentId: string) =>
    db
      .insert(sessionRows)
      .values({
        actorId: "u1",
        actorKind: "user",
        agentId,
        createdAt: START,
        id,
        origin: "ui",
        workspaceId: WORKSPACE,
      })
      .run();

  /** A run of `agentId` in its own session `s-<id>` unless `session` is given. */
  const insertRun = (
    id: string,
    agentId: string,
    options: {
      created?: string;
      pendingFiles?: boolean;
      session?: string;
      status?: "queued" | "running" | "waiting";
    } = {}
  ) => {
    const session = options.session ?? `s-${id}`;
    if (!options.session) {
      insertSession(session, agentId);
    }
    const live = options.status === "running" || options.status === "waiting";
    db.insert(runRows)
      .values({
        actorId: "u1",
        actorKind: "user",
        agentId,
        claimedBy: live ? "system" : null,
        createdAt: options.created ?? new Date(nowMs).toISOString(),
        id,
        inputText: "hi",
        leaseUntil: live ? new Date(nowMs + 90 * SECOND).toISOString() : null,
        pendingFiles: options.pendingFiles ? '[{"id":"F1"}]' : null,
        reply: options.pendingFiles ? JSON.stringify(SLACK_REPLY) : null,
        sessionId: session,
        startedAt: live ? new Date(nowMs).toISOString() : null,
        status: options.status ?? "queued",
        workspaceId: WORKSPACE,
      })
      .run();
    advance(SECOND);
  };

  const finish = (runId: string) =>
    runs.completeRun(SYSTEM_PRINCIPAL, runId, { status: "done", text: "ok" });

  beforeEach(() => {
    offered = [];
    runs = buildRuns({ adapters: [cloudSpy()] });
  });

  test("two runs finish at once and both slots refill", async () => {
    insertCloudAgent("par", 2);
    insertRun("r1", "par", { status: "running" });
    insertRun("r2", "par", { status: "running" });
    insertRun("q1", "par");
    insertRun("q2", "par");
    insertRun("q3", "par");

    await Promise.all([finish("r1"), finish("r2")]);

    expect(new Set(offered)).toEqual(new Set(["q1", "q2"]));
    await runs.claimRun(SYSTEM_PRINCIPAL, "q1");
    await runs.claimRun(SYSTEM_PRINCIPAL, "q2");
    expect(runRow("q3")?.status).toBe("queued");
  });

  test("a lost offer is re-offered by the next refill", async () => {
    insertCloudAgent("par", 2);
    insertRun("r1", "par", { status: "running" });
    insertRun("r2", "par", { status: "running" });
    insertRun("q1", "par");
    insertRun("q2", "par");

    await finish("r1");
    expect(offered).toEqual(["q1"]);
    // The start of q1 was lost: nobody claimed it.
    offered = [];
    await finish("r2");
    expect(new Set(offered)).toEqual(new Set(["q1", "q2"]));
  });

  test("ineligible heads are skipped", async () => {
    insertCloudAgent("par", 2);
    insertRun("x", "par", { status: "running" });
    insertRun("y", "par", { status: "running" });
    // A follow-up behind the busy session of x, and a run still downloading.
    insertRun("f", "par", { session: "s-x" });
    insertRun("d", "par", { pendingFiles: true });
    insertRun("r", "par");

    await finish("y");

    expect(offered).toEqual(["r"]);
  });

  test("at limit 1 the oldest run of the agent is offered, as before", async () => {
    insertCloudAgent("one", 1);
    insertRun("x", "one", { status: "running" });
    insertRun("y", "one", { status: "waiting" });
    insertRun("q1", "one");
    insertRun("q2", "one");

    await finish("x");

    expect(offered).toEqual(["q1"]);
  });

  test("a download that lands while a slot is free offers the agent's next runs", async () => {
    runs = buildRuns({
      adapters: [cloudSpy()],
      gateways: [slackGateway(() => Promise.resolve(["file_1"]))],
    });
    insertCloudAgent("par", 2);
    insertRun("x", "par", { status: "running" });
    insertRun("q", "par");
    insertRun("d", "par", { pendingFiles: true });

    expect(await runs.fetchPendingFiles(SYSTEM_PRINCIPAL, "d")).toBe(
      "downloaded"
    );

    expect(offered).toContain("q");
  });

  test("raising the limit refills the free slots", async () => {
    insertCloudAgent("par", 1);
    insertRun("x", "par", { status: "running" });
    insertRun("q1", "par");
    insertRun("q2", "par");
    insertRun("q3", "par");
    db.update(agentRows)
      .set({ liveRunLimit: 3 })
      .where(eq(agentRows.id, "par"))
      .run();

    await runs.refillAgent(SYSTEM_PRINCIPAL, "par");

    expect(offered).toEqual(["q1", "q2"]);
    expect(await failure(runs.refillAgent(user, "par"))).toBeInstanceOf(
      ForbiddenError
    );
  });

  test("a refill at limit 1 offers nothing new", async () => {
    insertCloudAgent("one", 1);
    insertRun("q1", "one");

    await runs.refillAgent(SYSTEM_PRINCIPAL, "one");

    expect(offered).toEqual([]);
  });

  describe("the hour without a claim", () => {
    test("above limit 1 a run is spared only while the agent's slots are full", async () => {
      insertCloudAgent("par", 2);
      insertRun("x", "par", { created: minutesAgo(120), status: "running" });
      insertRun("y", "par", { created: minutesAgo(120), status: "running" });
      insertRun("q", "par", { created: minutesAgo(90) });

      await runs.sweepQueuedRuns(SYSTEM_PRINCIPAL);
      expect(runRow("q")?.status).toBe("queued");

      // One slot is free and q still has not been claimed.
      db.update(runRows)
        .set({ status: "done" })
        .where(eq(runRows.id, "y"))
        .run();
      db.update(runRows)
        .set({ finishedAt: minutesAgo(80) })
        .where(eq(runRows.id, "y"))
        .run();
      await runs.sweepQueuedRuns(SYSTEM_PRINCIPAL);
      expect(runRow("q")?.status).toBe("failed");
    });

    test("above limit 1 a backlog is spared while the agent ended a run in the hour", async () => {
      insertCloudAgent("par", 2);
      insertRun("x", "par", { created: minutesAgo(120), status: "running" });
      insertRun("z", "par", { created: minutesAgo(120), status: "running" });
      insertRun("q1", "par", { created: minutesAgo(90) });
      insertRun("q2", "par", { created: minutesAgo(90) });
      db.update(runRows)
        .set({ finishedAt: minutesAgo(1), status: "done" })
        .where(eq(runRows.id, "z"))
        .run();

      await runs.sweepQueuedRuns(SYSTEM_PRINCIPAL);

      expect(runRow("q1")?.status).toBe("queued");
      expect(runRow("q2")?.status).toBe("queued");
    });

    test("above limit 1 a run behind a busy session is spared", async () => {
      insertCloudAgent("par", 2);
      insertRun("x", "par", { created: minutesAgo(120), status: "running" });
      insertRun("f", "par", { created: minutesAgo(90), session: "s-x" });

      await runs.sweepQueuedRuns(SYSTEM_PRINCIPAL);

      expect(runRow("f")?.status).toBe("queued");
    });

    test("at limit 1 a run is spared while any run of its agent is live", async () => {
      insertCloudAgent("one", 1);
      insertRun("x", "one", { created: minutesAgo(120), status: "running" });
      insertRun("q", "one", { created: minutesAgo(90) });

      await runs.sweepQueuedRuns(SYSTEM_PRINCIPAL);

      expect(runRow("q")?.status).toBe("queued");
    });
  });
});
