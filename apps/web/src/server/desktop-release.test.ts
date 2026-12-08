import { beforeEach, expect, test } from "bun:test";
import { sqliteAtomic } from "@repo/db/atomic";
import { migrated } from "@repo/db/test-db";
import { memoryFileBlobs } from "@repo/services/files/memory";
import {
  type MachineRelayPort,
  noopRelay,
} from "@repo/services/machines/types";
import type { Clock } from "@repo/services/runs/types";
import { type Principal, SYSTEM_PRINCIPAL } from "@repo/services/workspaces";
import { type Composed, composeWith } from "./compose.ts";

// compose.ts lets go of the desktop when a run of an agent with a computer
// ends, so the next run need not wait for the idle timeout. These tests end
// real runs through the composed services over a relay that records what it
// is asked, so they cover that the end events reach the listener.

type User = Extract<Principal, { kind: "user" }>;

let db: ReturnType<typeof migrated>;
let composed: Composed;
let user: User;
let machineId: string;
let agentId: string;
let nowMs: number;
let calls: unknown[][];

const relay: MachineRelayPort = {
  ...noopRelay,
  releaseDesktop: (...args) => {
    calls.push(["releaseDesktop", ...args]);
    return Promise.resolve({ released: true });
  },
};

const clock: Clock = {
  now: () => new Date(nowMs),
  sleep: () => Promise.resolve(),
};

beforeEach(async () => {
  db = migrated(["org_a"]);
  calls = [];
  nowMs = Date.parse("2026-12-08T09:00:00.000Z");
  const store = new Map<string, string>();
  composed = composeWith({
    db,
    infra: {
      atomic: sqliteAtomic(db),
      blobs: {
        get: (key) => Promise.resolve(store.get(key) ?? null),
        put: (key, body) => {
          store.set(key, body);
          return Promise.resolve();
        },
      },
      clock,
      cloudRunner: {
        cancel: () => Promise.resolve(),
        libraryChanged: () => Promise.resolve(),
        start: () => Promise.resolve(),
      },
      devFakeRuntime: false,
      fileBlobs: memoryFileBlobs(),
      publicBaseUrl: "https://hm.test",
      relay,
      runTokenKey: btoa(String.fromCharCode(...new Uint8Array(32).fill(7))),
    },
  });
  const { services } = composed;
  const workspace = await services.workspaces.forOrg({ clerkOrgId: "org_a" });
  if (!workspace) {
    throw new Error("org_a must be allowed");
  }
  user = {
    kind: "user",
    userId: "user_a",
    via: "session",
    workspaceId: workspace.id,
  };
  const { code } = await services.machines.createEnrollToken(user, {
    machineName: "desk",
    role: "computer",
  });
  const enrolled = await services.machines.enroll({
    arch: "amd64",
    clientVersion: "1.0.0",
    code,
    hostname: "box",
    os: "linux",
    role: "computer",
  });
  if (!enrolled) {
    throw new Error("computer enrol failed");
  }
  ({ machineId } = enrolled);
  agentId = (
    await services.agents.create(user, {
      model: "m",
      name: "Cloud",
      runtime: "cloud",
    })
  ).id;
  await services.machines.attachComputer(user, agentId, machineId);
});

/** Starts and claims a run of `forAgent`, so it is running. */
const running = async (forAgent = agentId): Promise<string> => {
  const { runs } = composed.services;
  const { runId } = await runs.startRun(user, {
    agentId: forAgent,
    input: { text: "go" },
    session: { origin: "ui" },
  });
  await runs.claimRun(SYSTEM_PRINCIPAL, runId);
  return runId;
};

const released = (runId: string) => [
  "releaseDesktop",
  machineId,
  { agentId, runId },
];

test("a run that finishes lets go of the desktop", async () => {
  const runId = await running();
  expect(calls).toEqual([]);

  await composed.services.runs.completeRun(SYSTEM_PRINCIPAL, runId, {
    status: "done",
    text: "ok",
  });

  expect(calls).toContainEqual(released(runId));
});

test("a run that fails lets go of the desktop", async () => {
  const runId = await running();

  await composed.services.runs.completeRun(SYSTEM_PRINCIPAL, runId, {
    error: "boom",
    status: "failed",
  });

  expect(calls).toContainEqual(released(runId));
});

test("a run stopped at its turn limit lets go of the desktop", async () => {
  const runId = await running();

  await composed.services.runs.completeRun(SYSTEM_PRINCIPAL, runId, {
    status: "failed",
    stop: { kind: "turn_limit", limit: 100 },
  });

  expect(calls).toContainEqual(released(runId));
});

test("a run stopped for repeating itself lets go of the desktop", async () => {
  const runId = await running();

  await composed.services.runs.completeRun(SYSTEM_PRINCIPAL, runId, {
    status: "failed",
    stop: { count: 5, kind: "repeat", tool: "computer_exec" },
  });

  expect(calls).toContainEqual(released(runId));
});

test("a run a person stops lets go of the desktop", async () => {
  const runId = await running();

  await composed.services.runs.cancelRun(user, runId);

  expect(calls).toContainEqual(released(runId));
});

test("a run the reaper interrupts lets go of the desktop", async () => {
  const runId = await running();
  nowMs += 10 * 60_000;

  const { interrupted } =
    await composed.services.runs.reapExpiredLeases(SYSTEM_PRINCIPAL);

  expect(interrupted).toEqual([runId]);
  expect(calls).toContainEqual(released(runId));
});

test("a run of an agent without a computer asks the relay nothing", async () => {
  const other = await composed.services.agents.create(user, {
    model: "m",
    name: "No computer",
    runtime: "cloud",
  });
  const runId = await running(other.id);

  await composed.services.runs.completeRun(SYSTEM_PRINCIPAL, runId, {
    status: "done",
    text: "ok",
  });

  expect(calls).toEqual([]);
});
