import { beforeEach, describe, expect, test } from "bun:test";
import { sqliteAtomic } from "@repo/db/atomic";
import { agents as agentRows } from "@repo/db/schema/agents";
import { artifacts } from "@repo/db/schema/artifacts";
import { machines } from "@repo/db/schema/machines";
import { runs } from "@repo/db/schema/runs";
import { sessions } from "@repo/db/schema/sessions";
import { workspaces } from "@repo/db/schema/workspaces";
import { migrated } from "@repo/db/test-db";
import {
  and,
  eq,
  exists,
  inArray,
  isNotNull,
  isNull,
  lt,
  notExists,
  or,
  sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { parallelClaimable } from "./runs/claim-eligibility.ts";
import { currentGuestRun } from "./runs/guest-scope.ts";
import { notHeldByPause } from "./runs/pause-hold.ts";
import type { Clock } from "./runs/types.ts";
import { createRunsService, type RunsService } from "./runs.ts";
import { SYSTEM_PRINCIPAL } from "./workspaces.ts";

const WORKSPACE = "w1";
const START = "2026-12-08T10:00:00.000Z";

let db: ReturnType<typeof migrated>;
let nowMs: number;
let service: RunsService;

const clock: Clock = {
  now: () => new Date(nowMs),
  sleep: () => Promise.resolve(),
};

const at = (seconds: number) =>
  new Date(Date.parse(START) + seconds * 1000).toISOString();

type Env = "isolate" | "linux-vm";

const addAgent = (
  id: string,
  options: {
    computer?: boolean;
    env?: Env;
    limit?: number;
    paused?: boolean;
  } = {}
) => {
  db.insert(agentRows)
    .values({
      computerMachineId: options.computer ? `m-${id}` : null,
      createdAt: START,
      createdBy: "u1",
      id,
      instructions: "",
      liveRunLimit: options.limit ?? 1,
      model: "m",
      name: id,
      pausedAt: options.paused ? START : null,
      pausedReason: options.paused ? "manual" : null,
      runtime: "cloud",
      runtimeConfig: JSON.stringify({ environment: options.env ?? "isolate" }),
      slug: id,
      status: "active",
      workspaceId: WORKSPACE,
    })
    .run();
};

const addMachine = (id: string) => {
  db.insert(machines)
    .values({
      capabilities: "{}",
      createdAt: START,
      credentialHash: "h",
      enrolledBy: "u1",
      id,
      name: id,
      singleUser: false,
      status: "online",
      workspaceId: WORKSPACE,
    })
    .run();
};

const addSession = (
  id: string,
  agentId: string,
  options: { artifact?: string } = {}
) => {
  db.insert(sessions)
    .values({
      actorId: "u1",
      actorKind: "user",
      agentId,
      createdAt: START,
      externalKey: options.artifact ?? null,
      id,
      origin: options.artifact ? "artifact" : "ui",
      workspaceId: WORKSPACE,
    })
    .run();
};

interface RunSpec {
  agent: string;
  /** Seconds after START. */
  created: number;
  guest?: string;
  level?: number;
  pendingFiles?: boolean;
  requestId?: string;
  scoped?: boolean;
  session: string;
  status?: "queued" | "offered" | "running" | "waiting" | "done";
}

const addRun = (id: string, spec: RunSpec) => {
  db.insert(runs)
    .values({
      accessScope: spec.scoped ? JSON.stringify({ secrets: [] }) : null,
      actorId: spec.guest ? "g1" : "u1",
      actorKind: spec.guest ? "guest" : "user",
      agentId: spec.agent,
      createdAt: at(spec.created),
      id,
      inputText: "hi",
      pendingFiles: spec.pendingFiles ? "[]" : null,
      requestId: spec.requestId ?? null,
      scopeArtifactId: spec.guest ?? null,
      sessionId: spec.session,
      status: spec.status ?? "queued",
      subagentLevel: spec.level ?? 0,
      workspaceId: WORKSPACE,
    })
    .run();
};

const addArtifact = (id: string) => {
  db.insert(artifacts)
    .values({
      audience: "workspace",
      createdAt: START,
      createdById: "u1",
      createdByKind: "user",
      id,
      kind: "doc",
      title: id,
      updatedAt: START,
      workspaceId: WORKSPACE,
    })
    .run();
};

const setLimit = (agentId: string, limit: number) => {
  db.update(agentRows)
    .set({ liveRunLimit: limit })
    .where(eq(agentRows.id, agentId))
    .run();
};

/**
 * Today's claim condition, copied from `claimRun` before parallel runs and
 * frozen here. At `live_run_limit` 1 the service must decide every state the
 * same way.
 */
const frozenClaimable = (runId: string, now: string): boolean => {
  const sibling = alias(runs, "sibling");
  const older = alias(runs, "older");
  const LIVE = ["running", "waiting"] as const;
  const STARTING = ["queued", "offered"] as const;
  const hasComputer = exists(
    db
      .select({ id: agentRows.id })
      .from(agentRows)
      .where(
        and(
          eq(agentRows.id, runs.agentId),
          or(
            isNotNull(agentRows.computerMachineId),
            and(
              eq(agentRows.runtime, "cloud"),
              sql`json_extract(${agentRows.runtimeConfig}, '$.environment') = 'linux-vm'`
            )
          )
        )
      )
  );
  return (
    db
      .select({ id: runs.id })
      .from(runs)
      .where(
        and(
          eq(runs.id, runId),
          currentGuestRun(now),
          inArray(runs.status, [...STARTING]),
          isNull(runs.pendingFiles),
          notHeldByPause(db),
          notExists(
            db
              .select({ id: sibling.id })
              .from(sibling)
              .where(
                and(
                  or(
                    and(
                      eq(sibling.agentId, runs.agentId),
                      or(
                        and(
                          eq(sibling.subagentLevel, 0),
                          eq(runs.subagentLevel, 0)
                        ),
                        hasComputer
                      )
                    ),
                    eq(sibling.sessionId, runs.sessionId)
                  ),
                  inArray(sibling.status, [...LIVE])
                )
              )
          ),
          notExists(
            db
              .select({ id: older.id })
              .from(older)
              .where(
                and(
                  or(
                    and(
                      eq(older.agentId, runs.agentId),
                      or(
                        and(
                          eq(older.subagentLevel, 0),
                          eq(runs.subagentLevel, 0)
                        ),
                        hasComputer
                      )
                    ),
                    eq(older.sessionId, runs.sessionId)
                  ),
                  inArray(older.status, [...STARTING]),
                  notHeldByPause(db, older),
                  or(
                    lt(older.createdAt, runs.createdAt),
                    and(
                      eq(older.createdAt, runs.createdAt),
                      lt(older.id, runs.id)
                    )
                  )
                )
              )
          )
        )
      )
      .all().length > 0
  );
};

/** Whether the service claims the run. Any refusal counts as "no". */
const claims = async (runId: string): Promise<boolean> => {
  try {
    await service.claimRun(SYSTEM_PRINCIPAL, runId);
    return true;
  } catch {
    return false;
  }
};

const statusOf = (runId: string) =>
  db.select().from(runs).where(eq(runs.id, runId)).get()?.status;

const liveCount = (agentId: string) =>
  db
    .select({ id: runs.id })
    .from(runs)
    .where(
      and(
        eq(runs.agentId, agentId),
        inArray(runs.status, ["running", "waiting"])
      )
    )
    .all().length;

beforeEach(() => {
  db = migrated();
  nowMs = Date.parse(at(600));
  db.insert(workspaces)
    .values({
      clerkOrgId: "org_w1",
      createdAt: START,
      id: WORKSPACE,
      name: "w1",
      timezone: "UTC",
    })
    .run();
  const store = new Map<string, string>();
  service = createRunsService({
    adapters: [],
    atomic: sqliteAtomic(db),
    blobs: {
      get: (key) => Promise.resolve(store.get(key) ?? null),
      put: (key, body) => {
        store.set(key, body);
        return Promise.resolve();
      },
    },
    clock,
    db,
    devFakeRuntime: false,
    gateways: [],
  });
});

/** Agents `a` (isolate), `b` (isolate), `vm` (linux-vm), `pc` (computer). */
const standardAgents = (limit = 1) => {
  addMachine("m-pc");
  addAgent("a", { limit });
  addAgent("b", { limit });
  addAgent("vm", { env: "linux-vm", limit });
  addAgent("pc", { computer: true, limit });
};

interface Scenario {
  /** Builds the rows and returns the run to claim. */
  build: () => string;
  name: string;
}

const scenarios: Scenario[] = [
  {
    build: () => {
      addSession("s1", "a");
      addRun("r", { agent: "a", created: 1, session: "s1" });
      return "r";
    },
    name: "a lone queued run",
  },
  {
    build: () => {
      addSession("s1", "a");
      addRun("r", { agent: "a", created: 1, session: "s1", status: "offered" });
      return "r";
    },
    name: "an offered run",
  },
  {
    build: () => {
      addSession("s1", "a");
      addRun("r", { agent: "a", created: 1, session: "s1", status: "running" });
      return "r";
    },
    name: "a running run",
  },
  {
    build: () => {
      addSession("s1", "a");
      addSession("s2", "a");
      addRun("x", { agent: "a", created: 0, session: "s2", status: "running" });
      addRun("r", { agent: "a", created: 1, session: "s1" });
      return "r";
    },
    name: "another run of the agent is running",
  },
  {
    build: () => {
      addSession("s1", "a");
      addSession("s2", "a");
      addRun("x", { agent: "a", created: 0, session: "s2", status: "waiting" });
      addRun("r", { agent: "a", created: 1, session: "s1" });
      return "r";
    },
    name: "another run of the agent is waiting",
  },
  {
    build: () => {
      addSession("s1", "a");
      addSession("s2", "a");
      addRun("x", { agent: "a", created: 0, session: "s2" });
      addRun("r", { agent: "a", created: 1, session: "s1" });
      return "r";
    },
    name: "an older queued run of the agent",
  },
  {
    build: () => {
      addSession("s1", "a");
      addSession("s2", "a");
      addRun("x", { agent: "a", created: 1, session: "s2" });
      addRun("r", { agent: "a", created: 1, session: "s1" });
      return "r";
    },
    name: "a run created in the same instant with a smaller id",
  },
  {
    build: () => {
      addSession("s1", "a");
      addSession("s2", "a");
      addRun("z", { agent: "a", created: 1, session: "s2" });
      addRun("r", { agent: "a", created: 1, session: "s1" });
      return "r";
    },
    name: "a run created in the same instant with a larger id",
  },
  {
    build: () => {
      addSession("s1", "a");
      addSession("s2", "a");
      addRun("x", {
        agent: "a",
        created: 0,
        pendingFiles: true,
        session: "s2",
      });
      addRun("r", { agent: "a", created: 1, session: "s1" });
      return "r";
    },
    name: "an older run of the agent still downloading",
  },
  {
    build: () => {
      addSession("s1", "a");
      addRun("r", {
        agent: "a",
        created: 1,
        pendingFiles: true,
        session: "s1",
      });
      return "r";
    },
    name: "the run still downloading",
  },
  {
    build: () => {
      setPaused("a");
      addSession("s1", "a");
      addRun("r", { agent: "a", created: 1, session: "s1" });
      return "r";
    },
    name: "the agent is paused",
  },
  {
    build: () => {
      setPaused("a");
      addSession("s1", "a");
      addRun("r", {
        agent: "a",
        created: 1,
        requestId: "handoff-wake:x",
        session: "s1",
      });
      return "r";
    },
    name: "a wake while the agent is paused",
  },
  {
    build: () => {
      setPaused("a");
      addSession("s1", "a");
      addSession("s2", "a");
      addRun("x", { agent: "a", created: 0, session: "s2" });
      addRun("r", {
        agent: "a",
        created: 1,
        requestId: "question-answer:x",
        session: "s1",
      });
      return "r";
    },
    name: "an answer behind a held run while the agent is paused",
  },
  {
    build: () => {
      addSession("s1", "a");
      addRun("x", { agent: "a", created: 0, session: "s1", status: "running" });
      addRun("r", { agent: "a", created: 1, session: "s1" });
      return "r";
    },
    name: "a follow-up in a busy session",
  },
  {
    build: () => {
      addArtifact("art1");
      addSession("s1", "a", { artifact: "art1" });
      addRun("x", { agent: "b", created: 0, session: "s1", status: "running" });
      addRun("r", { agent: "a", created: 1, session: "s1" });
      return "r";
    },
    name: "an artifact session with another agent's run live",
  },
  {
    build: () => {
      addArtifact("art1");
      addSession("s1", "a", { artifact: "art1" });
      addRun("x", { agent: "b", created: 0, session: "s1" });
      addRun("r", { agent: "a", created: 1, session: "s1" });
      return "r";
    },
    name: "an artifact session with another agent's older run queued",
  },
  {
    build: () => {
      addSession("s1", "a");
      addSession("s2", "b");
      addRun("x", { agent: "b", created: 0, session: "s2", status: "running" });
      addRun("y", { agent: "b", created: 0, session: "s2" });
      addRun("r", { agent: "a", created: 1, session: "s1" });
      return "r";
    },
    name: "another agent busy elsewhere",
  },
  {
    build: () => {
      addSession("s1", "a");
      addSession("s2", "a");
      addRun("x", { agent: "a", created: 0, session: "s2", status: "running" });
      addRun("r", {
        agent: "a",
        created: 1,
        level: 1,
        scoped: true,
        session: "s1",
      });
      return "r";
    },
    name: "a subagent while its agent runs elsewhere",
  },
  {
    build: () => {
      addSession("s1", "pc");
      addSession("s2", "pc");
      addRun("x", {
        agent: "pc",
        created: 0,
        session: "s2",
        status: "running",
      });
      addRun("r", {
        agent: "pc",
        created: 1,
        level: 1,
        scoped: true,
        session: "s1",
      });
      return "r";
    },
    name: "a subagent of a computer agent while it runs elsewhere",
  },
  {
    build: () => {
      addSession("s1", "vm");
      addSession("s2", "vm");
      addRun("x", {
        agent: "vm",
        created: 0,
        session: "s2",
        status: "running",
      });
      addRun("r", {
        agent: "vm",
        created: 1,
        level: 1,
        scoped: true,
        session: "s1",
      });
      return "r";
    },
    name: "a subagent of a linux-vm agent while it runs elsewhere",
  },
  {
    build: () => {
      addSession("s1", "a");
      addSession("s2", "a");
      addRun("x", {
        agent: "a",
        created: 0,
        level: 1,
        scoped: true,
        session: "s2",
        status: "running",
      });
      addRun("r", { agent: "a", created: 1, session: "s1" });
      return "r";
    },
    name: "a top-level run while a subagent of its agent runs",
  },
  {
    build: () => {
      addSession("s1", "pc");
      addSession("s2", "pc");
      addRun("x", {
        agent: "pc",
        created: 0,
        level: 1,
        scoped: true,
        session: "s2",
        status: "running",
      });
      addRun("r", { agent: "pc", created: 1, session: "s1" });
      return "r";
    },
    name: "a top-level computer run while a subagent of its agent runs",
  },
  {
    build: () => {
      addSession("s1", "a");
      addSession("s2", "a");
      addRun("x", {
        agent: "a",
        created: 0,
        level: 1,
        scoped: true,
        session: "s2",
      });
      addRun("r", { agent: "a", created: 1, session: "s1" });
      return "r";
    },
    name: "a top-level run behind an older queued subagent",
  },
  {
    build: () => {
      addSession("s1", "a");
      addRun("x", { agent: "a", created: 0, session: "s1", status: "running" });
      addRun("r", {
        agent: "a",
        created: 1,
        level: 1,
        scoped: true,
        session: "s1",
      });
      return "r";
    },
    name: "a subagent in a busy session",
  },
  {
    build: () => {
      addArtifact("art1");
      addSession("s1", "a", { artifact: "art1" });
      addRun("r", { agent: "a", created: 1, guest: "art1", session: "s1" });
      return "r";
    },
    name: "a guest run without a live grant",
  },
  {
    build: () => {
      addArtifact("art1");
      addSession("s1", "a", { artifact: "art1" });
      addSession("s2", "a");
      addRun("x", { agent: "a", created: 0, guest: "art1", session: "s1" });
      addRun("r", { agent: "a", created: 1, session: "s2" });
      return "r";
    },
    name: "behind an older guest run without a live grant",
  },
];

const setPaused = (agentId: string) => {
  db.update(agentRows)
    .set({ pausedAt: START, pausedReason: "manual" })
    .where(eq(agentRows.id, agentId))
    .run();
};

describe("at live_run_limit 1 the claim decides as today's query", () => {
  test("the table holds both outcomes", () => {
    const outcomes = new Set<boolean>();
    for (const scenario of scenarios) {
      db = migrated();
      db.insert(workspaces)
        .values({
          clerkOrgId: "org_w1",
          createdAt: START,
          id: WORKSPACE,
          name: "w1",
          timezone: "UTC",
        })
        .run();
      standardAgents();
      outcomes.add(frozenClaimable(scenario.build(), at(600)));
    }
    expect([...outcomes].sort()).toEqual([false, true]);
  });

  for (const scenario of scenarios) {
    test(scenario.name, async () => {
      standardAgents();
      const runId = scenario.build();
      const expected = frozenClaimable(runId, at(600));
      expect(await claims(runId)).toBe(expected);
      expect(statusOf(runId) === "running").toBe(
        expected || scenario.name === "a running run"
      );
    });
  }
});

describe("above live_run_limit 1", () => {
  const sessionsFor = (agent: string, count: number) => {
    for (let n = 1; n <= count; n += 1) {
      addSession(`s${n}`, agent);
    }
  };

  test("the oldest eligible runs fill the free slots", async () => {
    addAgent("a", { limit: 2 });
    sessionsFor("a", 3);
    addRun("r1", { agent: "a", created: 1, session: "s1" });
    addRun("r2", { agent: "a", created: 2, session: "s2" });
    addRun("r3", { agent: "a", created: 3, session: "s3" });
    expect(await claims("r3")).toBe(false);
    expect(await claims("r2")).toBe(true);
    expect(await claims("r3")).toBe(false);
    expect(await claims("r1")).toBe(true);
    expect(await claims("r3")).toBe(false);
    expect(liveCount("a")).toBe(2);
  });

  test("a limit of 3 runs three at once", async () => {
    addAgent("a", { limit: 3 });
    sessionsFor("a", 4);
    for (let n = 1; n <= 4; n += 1) {
      addRun(`r${n}`, { agent: "a", created: n, session: `s${n}` });
    }
    const results: boolean[] = [];
    for (let n = 1; n <= 4; n += 1) {
      // biome-ignore lint/performance/noAwaitInLoops: claims in order
      results.push(await claims(`r${n}`));
    }
    expect(results).toEqual([true, true, true, false]);
  });

  test("a follow-up behind a busy session takes no slot", async () => {
    addAgent("a", { limit: 2 });
    sessionsFor("a", 2);
    addRun("x", { agent: "a", created: 0, session: "s1", status: "running" });
    addRun("f", { agent: "a", created: 1, session: "s1" });
    addRun("r", { agent: "a", created: 2, session: "s2" });
    expect(await claims("f")).toBe(false);
    expect(await claims("r")).toBe(true);
  });

  test("a run still downloading takes no slot", async () => {
    addAgent("a", { limit: 2 });
    sessionsFor("a", 3);
    addRun("x", { agent: "a", created: 0, session: "s1", status: "running" });
    addRun("d", { agent: "a", created: 1, pendingFiles: true, session: "s2" });
    addRun("r", { agent: "a", created: 2, session: "s3" });
    expect(await claims("d")).toBe(false);
    expect(await claims("r")).toBe(true);
  });

  test("a run held by a pause takes no slot, and a wake still starts", async () => {
    addAgent("a", { limit: 2, paused: true });
    sessionsFor("a", 3);
    addRun("x", { agent: "a", created: 0, session: "s1", status: "running" });
    addRun("h", { agent: "a", created: 1, session: "s2" });
    addRun("w", {
      agent: "a",
      created: 2,
      requestId: "handoff-wake:x",
      session: "s3",
    });
    expect(await claims("h")).toBe(false);
    expect(await claims("w")).toBe(true);
  });

  test("a run behind another agent's head in an artifact session takes no slot", async () => {
    addAgent("a", { limit: 2 });
    addAgent("b");
    addArtifact("art1");
    addSession("s1", "a", { artifact: "art1" });
    addSession("s2", "a");
    addSession("s3", "a");
    addRun("x", { agent: "a", created: 0, session: "s2", status: "running" });
    addRun("bh", { agent: "b", created: 1, session: "s1" });
    addRun("ah", { agent: "a", created: 2, session: "s1" });
    addRun("r", { agent: "a", created: 3, session: "s3" });
    expect(await claims("ah")).toBe(false);
    expect(await claims("r")).toBe(true);
  });

  test("a guest run without a live grant takes no slot", async () => {
    addAgent("a", { limit: 2 });
    addArtifact("art1");
    addSession("sg", "a", { artifact: "art1" });
    sessionsFor("a", 3);
    addRun("x", { agent: "a", created: 0, session: "s2", status: "running" });
    addRun("g", { agent: "a", created: 1, guest: "art1", session: "sg" });
    addRun("r", { agent: "a", created: 2, session: "s3" });
    expect(await claims("r")).toBe(true);
  });

  test("a subagent of an agent without a computer skips the lane", async () => {
    addAgent("a", { limit: 2 });
    sessionsFor("a", 3);
    addRun("x", { agent: "a", created: 0, session: "s1", status: "running" });
    addRun("y", { agent: "a", created: 1, session: "s2", status: "running" });
    addRun("c", {
      agent: "a",
      created: 2,
      level: 1,
      scoped: true,
      session: "s3",
    });
    expect(await claims("c")).toBe(true);
  });

  test("a subagent of a computer agent counts in the lane", async () => {
    addMachine("m-pc");
    addAgent("pc", { computer: true, limit: 2 });
    sessionsFor("pc", 3);
    addRun("x", { agent: "pc", created: 0, session: "s1", status: "running" });
    addRun("y", {
      agent: "pc",
      created: 1,
      level: 1,
      scoped: true,
      session: "s2",
      status: "running",
    });
    addRun("r", { agent: "pc", created: 2, session: "s3" });
    expect(await claims("r")).toBe(false);
  });

  test("the one-run-per-session rule still holds", async () => {
    addAgent("a", { limit: 3 });
    addAgent("b", { limit: 3 });
    addArtifact("art1");
    addSession("s1", "a", { artifact: "art1" });
    addRun("x", { agent: "b", created: 0, session: "s1", status: "running" });
    addRun("r", { agent: "a", created: 1, session: "s1" });
    expect(await claims("r")).toBe(false);
  });

  describe("exclusive runs of a linux-vm agent", () => {
    test("an exclusive run is never passed, and starts on an empty lane", async () => {
      addAgent("vm", { env: "linux-vm", limit: 2 });
      sessionsFor("vm", 3);
      addRun("x", {
        agent: "vm",
        created: 0,
        session: "s1",
        status: "running",
      });
      addRun("e", { agent: "vm", created: 1, scoped: true, session: "s2" });
      addRun("r", { agent: "vm", created: 2, session: "s3" });
      expect(await claims("e")).toBe(false);
      expect(await claims("r")).toBe(false);
      db.update(runs).set({ status: "done" }).where(eq(runs.id, "x")).run();
      expect(await claims("r")).toBe(false);
      expect(await claims("e")).toBe(true);
    });

    test("a live exclusive run blocks the others", async () => {
      addAgent("vm", { env: "linux-vm", limit: 3 });
      sessionsFor("vm", 2);
      addRun("e", {
        agent: "vm",
        created: 0,
        scoped: true,
        session: "s1",
        status: "running",
      });
      addRun("r", { agent: "vm", created: 1, session: "s2" });
      expect(await claims("r")).toBe(false);
    });

    test("a scoped run of an isolate agent is not exclusive", async () => {
      addAgent("a", { limit: 2 });
      sessionsFor("a", 2);
      addRun("x", { agent: "a", created: 0, session: "s1", status: "running" });
      addRun("e", { agent: "a", created: 1, scoped: true, session: "s2" });
      expect(await claims("e")).toBe(true);
    });
  });

  test("concurrent claims never exceed the limit", async () => {
    addAgent("a", { limit: 2 });
    sessionsFor("a", 6);
    for (let n = 1; n <= 6; n += 1) {
      addRun(`r${n}`, { agent: "a", created: n, session: `s${n}` });
    }
    const ids = ["r6", "r3", "r1", "r5", "r2", "r4"];
    const results = await Promise.all(ids.map((id) => claims(id)));
    expect(results.filter(Boolean).length).toBeLessThanOrEqual(2);
    expect(liveCount("a")).toBeLessThanOrEqual(2);
    // The sweep claims the rest in turn.
    for (const id of ids) {
      // biome-ignore lint/performance/noAwaitInLoops: claims in order
      await claims(id);
    }
    expect(liveCount("a")).toBe(2);
  });

  test("the limit is read inside the claim", async () => {
    addAgent("a", { limit: 2 });
    sessionsFor("a", 3);
    addRun("x", { agent: "a", created: 0, session: "s1", status: "running" });
    addRun("r", { agent: "a", created: 1, session: "s2" });
    setLimit("a", 1);
    expect(await claims("r")).toBe(false);
    setLimit("a", 2);
    expect(await claims("r")).toBe(true);
  });

  test("the parallel claim stays under D1's 100 bound parameters", () => {
    const query = db
      .select({ id: runs.id })
      .from(runs)
      .where(parallelClaimable(db, "r", at(600)))
      .toSQL();
    expect(query.params.length).toBeLessThan(100);
  });
});
