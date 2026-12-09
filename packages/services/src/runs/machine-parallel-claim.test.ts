/**
 * Parallel runs on the Rust client (old PR.7): a machine agent claims several
 * top-level runs at once only while its limit is above 1, its machine's hello
 * named `parallel-runs` and the claim's header names it too. Anything else is
 * today's machine claim. See `docs/v4/parallel-runs.md`, "Machine runtime".
 */
import { beforeEach, describe, expect, test } from "bun:test";
import { sqliteAtomic } from "@repo/db/atomic";
import { agents as agentRows } from "@repo/db/schema/agents";
import { machines } from "@repo/db/schema/machines";
import { runs as runRows } from "@repo/db/schema/runs";
import { workspaces } from "@repo/db/schema/workspaces";
import { migrated } from "@repo/db/test-db";
import { eq } from "drizzle-orm";
import { createAgentsService } from "../agents.ts";
import { createEventsService } from "../events.ts";
import { createMachineRuntime } from "../machines/runtime.ts";
import { type MachineRelayPort, noopRelay } from "../machines/types.ts";
import { createMachinesService } from "../machines.ts";
import { createRunsService, type RunsService } from "../runs.ts";
import { type Principal, SYSTEM_PRINCIPAL } from "../workspaces.ts";
import type { Clock } from "./types.ts";

const WORKSPACE = "w1";
const START = "2026-12-10T10:00:00.000Z";
const KEY = btoa(String.fromCharCode(...new Uint8Array(32).fill(7)));
const PLATFORM = "https://hm.example/";
const PARALLEL = JSON.stringify({ features: ["parallel-runs"] });

const user: Principal = {
  kind: "user",
  userId: "u1",
  via: "session",
  workspaceId: WORKSPACE,
};
const m1: Principal = {
  kind: "machine",
  machineId: "m1",
  workspaceId: WORKSPACE,
};

let db: ReturnType<typeof migrated>;
let nowMs: number;
let runs: RunsService;
let agentId: string;
let offers: { agentId: string; liveRunLimit?: number; runId: string }[];

const clock: Clock = {
  now: () => new Date(nowMs),
  sleep: () => Promise.resolve(),
};

const row = (runId: string) =>
  db.select().from(runRows).where(eq(runRows.id, runId)).get();

/** A run in its own conversation, a second after the last one. */
const start = async (externalKey: string) => {
  nowMs += 1000;
  return (
    await runs.startRun(user, {
      agentId,
      input: { text: "hi" },
      session: { externalKey, origin: "ui" },
    })
  ).runId;
};

const claim = (runId: string, parallelRunsForDaemon = true) =>
  runs.claimRunForMachine(m1, runId, {
    parallelRunsForDaemon,
    platformUrl: PLATFORM,
  });

/** Whether the claim took the run. */
const claims = async (runId: string, header = true): Promise<boolean> => {
  try {
    await claim(runId, header);
    return true;
  } catch (error) {
    if ((error as { code?: string }).code === "conflict") {
      return false;
    }
    throw error;
  }
};

const setLimit = (limit: number) =>
  db
    .update(agentRows)
    .set({ liveRunLimit: limit })
    .where(eq(agentRows.id, agentId))
    .run();

const setCapabilities = (capabilities: string) =>
  db.update(machines).set({ capabilities }).where(eq(machines.id, "m1")).run();

const recordingRelay: MachineRelayPort = {
  ...noopRelay,
  offer: (_machineId, offer) => {
    offers.push(offer);
    return Promise.resolve();
  },
};

beforeEach(async () => {
  db = migrated();
  nowMs = Date.parse(START);
  offers = [];
  db.insert(workspaces)
    .values({
      clerkOrgId: "org_w1",
      createdAt: START,
      id: WORKSPACE,
      name: "w1",
      timezone: "UTC",
    })
    .run();
  db.insert(machines)
    .values({
      capabilities: PARALLEL,
      createdAt: START,
      credentialHash: "m1",
      enrolledBy: "u1",
      id: "m1",
      lastSeenAt: null,
      name: "m1",
      singleUser: false,
      status: "online",
      workspaceId: WORKSPACE,
    })
    .run();
  const store = new Map<string, string>();
  const blobs = {
    get: (key: string) => Promise.resolve(store.get(key) ?? null),
    put: (key: string, body: string) => {
      store.set(key, body);
      return Promise.resolve();
    },
  };
  const events = createEventsService({ blobs, db });
  agentId = (
    await createAgentsService({ db, events }).create(user, {
      machineId: "m1",
      model: "m",
      name: "Box",
      runtime: "machine",
    })
  ).id;
  setLimit(2);
  runs = createRunsService({
    adapters: [createMachineRuntime({ relay: recordingRelay })],
    atomic: sqliteAtomic(db),
    blobs,
    clock,
    db,
    devFakeRuntime: false,
    gateways: [],
    runTokenKey: KEY,
  });
  offers = [];
});

describe("machine claim above limit 1", () => {
  test("a capable machine claims up to the limit, then nothing more", async () => {
    const a = await start("a");
    const b = await start("b");
    const c = await start("c");
    expect(await claims(a)).toBe(true);
    expect(await claims(b)).toBe(true);
    expect(await claims(c)).toBe(false);
    expect(row(c)?.status).not.toBe("running");
  });

  test("a claim without the header is today's claim: one run at a time", async () => {
    const a = await start("a");
    const b = await start("b");
    expect(await claims(a, false)).toBe(true);
    expect(await claims(b, false)).toBe(false);
  });

  test("a machine whose hello did not name parallel-runs counts as limit 1", async () => {
    setCapabilities(JSON.stringify({ features: ["steer"] }));
    const a = await start("a");
    const b = await start("b");
    expect(await claims(a)).toBe(true);
    expect(await claims(b)).toBe(false);
  });

  test("capabilities that are not JSON count as no capability", async () => {
    setCapabilities("not json");
    const a = await start("a");
    const b = await start("b");
    expect(await claims(a)).toBe(true);
    expect(await claims(b)).toBe(false);
  });

  test("the oldest startable runs take the slots, in order", async () => {
    const a = await start("a");
    const b = await start("b");
    const c = await start("c");
    // c is younger than a and b, so with one slot free it waits.
    expect(await claims(a)).toBe(true);
    expect(await claims(c)).toBe(false);
    expect(await claims(b)).toBe(true);
  });

  test("a follow-up behind a busy conversation takes no slot", async () => {
    const a = await start("a");
    expect(await claims(a)).toBe(true);
    // A follow-up in a's conversation queues behind a and must not block b.
    nowMs += 1000;
    const followUp = (
      await runs.startRun(user, {
        agentId,
        input: { text: "and also" },
        session: { externalKey: "a", origin: "ui" },
      })
    ).runId;
    const b = await start("b");
    expect(await claims(followUp)).toBe(false);
    expect(await claims(b)).toBe(true);
  });

  test("a run parked on a question holds no slot", async () => {
    const a = await start("a");
    const b = await start("b");
    const c = await start("c");
    expect(await claims(a)).toBe(true);
    expect(await claims(b)).toBe(true);
    db.update(runRows)
      .set({ leaseUntil: null, status: "waiting" })
      .where(eq(runRows.id, a))
      .run();
    expect(await claims(c)).toBe(true);
  });
});

describe("drain", () => {
  test("lowering the limit cancels nothing and starts nothing until the live runs fit", async () => {
    setLimit(3);
    const [a, b, c] = [await start("a"), await start("b"), await start("c")];
    const d = await start("d");
    for (const id of [a, b, c]) {
      // biome-ignore lint/performance/noAwaitInLoops: claims in order
      expect(await claims(id)).toBe(true);
    }
    setLimit(2);
    expect(await claims(d)).toBe(false);
    for (const id of [a, b, c]) {
      expect(row(id)?.status).toBe("running");
    }
    await runs.completeRun(m1, a, { status: "done" });
    // Two still live against a limit of 2: d still waits.
    expect(await claims(d)).toBe(false);
    await runs.completeRun(m1, b, { status: "done" });
    expect(await claims(d)).toBe(true);
  });

  test("a client that stops announcing parallel-runs drains to one run", async () => {
    const [a, b, c] = [await start("a"), await start("b"), await start("c")];
    expect(await claims(a)).toBe(true);
    expect(await claims(b)).toBe(true);
    // An older client says hello: no capability, and its claims lack the header.
    setCapabilities(JSON.stringify({ features: [] }));
    await runs.completeRun(m1, a, { status: "done" });
    expect(await claims(c, false)).toBe(false);
    expect(row(b)?.status).toBe("running");
    await runs.completeRun(m1, b, { status: "done" });
    expect(await claims(c, false)).toBe(true);
  });
});

describe("offers", () => {
  test("a run's end offers what the claim takes, with the agent's limit", async () => {
    const [a, b, c, d] = [
      await start("a"),
      await start("b"),
      await start("c"),
      await start("d"),
    ];
    expect(await claims(a)).toBe(true);
    expect(await claims(b)).toBe(true);
    offers = [];
    await runs.completeRun(m1, a, { status: "done" });
    // One slot is free: the oldest waiting run, c, and not d.
    expect(offers.map((offer) => offer.runId)).toEqual([c]);
    expect(offers[0]?.liveRunLimit).toBe(2);
    expect(await claims(c)).toBe(true);
    expect(row(d)?.status).not.toBe("running");
  });

  test("on a machine without the capability, a run's end offers today's queue head", async () => {
    setCapabilities("{}");
    const [a, b] = [await start("a"), await start("b")];
    expect(await claims(a, false)).toBe(true);
    offers = [];
    await runs.completeRun(m1, a, { status: "done" });
    expect(offers.map((offer) => offer.runId)).toEqual([b]);
  });

  test("raising the limit offers the runs that now fit", async () => {
    setLimit(1);
    const [a, b, c] = [await start("a"), await start("b"), await start("c")];
    expect(await claims(a)).toBe(true);
    offers = [];
    await runs.refillAgent(SYSTEM_PRINCIPAL, agentId);
    expect(offers).toEqual([]);
    setLimit(3);
    await runs.refillAgent(SYSTEM_PRINCIPAL, agentId);
    expect(offers.map((offer) => offer.runId)).toEqual([b, c]);
  });

  test("a reconnecting machine is offered its queued runs with their limit", async () => {
    const a = await start("a");
    const events = createEventsService({
      blobs: {
        get: () => Promise.resolve(null),
        put: () => Promise.resolve(),
      },
      db,
    });
    const service = createMachinesService({
      atomic: sqliteAtomic(db),
      clock,
      db,
      events,
      relay: noopRelay,
    });
    expect(await service.pendingOffers(m1)).toEqual([
      { agentId, liveRunLimit: 2, runId: a },
    ]);
  });
});
