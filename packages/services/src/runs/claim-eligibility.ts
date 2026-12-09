/**
 * Which queued runs of an agent may start when the agent runs several at once
 * (`agents.live_run_limit` above 1). The claim and the offers share these
 * builders, so an offer never names a run that the claim would refuse. At limit
 * 1 the claim keeps today's query (`claimSerial` in `runs.ts`) and none of this
 * applies. See `docs/v4/parallel-runs.md`, section 2.
 */
import type { Database } from "@repo/db";
import { agents } from "@repo/db/schema/agents";
import { machines } from "@repo/db/schema/machines";
import { runs } from "@repo/db/schema/runs";
import { FEATURE_PARALLEL_RUNS } from "@repo/protocol/machine";
import {
  type AnyColumn,
  and,
  eq,
  exists,
  gt,
  isNotNull,
  isNull,
  lt,
  not,
  notExists,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { currentGuestRun } from "./guest-scope.ts";
import { notHeldByPause } from "./pause-hold.ts";

/** The columns of `runs`, or of an alias of it, that these builders read. */
type RunTable = Record<
  | "accessScope"
  | "actorId"
  | "actorKind"
  | "agentId"
  | "createdAt"
  | "id"
  | "pendingFiles"
  | "requestId"
  | "scopeArtifactId"
  | "sessionId"
  | "status"
  | "subagentLevel"
  | "workspaceId",
  AnyColumn
>;

// Literal lists, so the claim spends no bound parameters on them (D1 allows 100).
const STARTING_SQL = sql.raw("('queued', 'offered')");
const LIVE_SQL = sql.raw("('running', 'waiting')");

const isStarting = (run: RunTable) => sql`${run.status} in ${STARTING_SQL}`;
const isLive = (run: RunTable) => sql`${run.status} in ${LIVE_SQL}`;

/** `other` was created before `run`, ties broken by id. */
const olderThan = (other: RunTable, run: RunTable) =>
  or(
    lt(other.createdAt, run.createdAt),
    and(eq(other.createdAt, run.createdAt), lt(other.id, run.id))
  );

const linuxVmConfig = sql`json_extract(${agents.runtimeConfig}, '$.environment') = 'linux-vm'`;

/**
 * The agent drives a computer or a VM, so its subagents count in its lane:
 * a computer agent, or a cloud agent on linux-vm. Same test as `claimSerial`.
 */
export const agentHasComputer = (db: Database, agentId: AnyColumn | SQL) =>
  exists(
    db
      .select({ id: agents.id })
      .from(agents)
      .where(
        and(
          eq(agents.id, agentId),
          or(
            isNotNull(agents.computerMachineId),
            and(eq(agents.runtime, "cloud"), linuxVmConfig)
          )
        )
      )
  );

/** The agent is a cloud agent on linux-vm, whose runs share one VM. */
const agentOnLinuxVm = (db: Database, agentId: AnyColumn | SQL) =>
  exists(
    db
      .select({ id: agents.id })
      .from(agents)
      .where(
        and(eq(agents.id, agentId), eq(agents.runtime, "cloud"), linuxVmConfig)
      )
  );

/**
 * `run` is in the agent's lane: one of its top-level runs, or any of its runs
 * when it has a computer. A subagent of an agent without one is outside the
 * lane and starts on its session's rules alone, as today.
 */
export const inLane = (db: Database, run: RunTable, agentId: AnyColumn | SQL) =>
  and(
    eq(run.agentId, agentId),
    or(eq(run.subagentLevel, 0), agentHasComputer(db, agentId))
  );

/**
 * A run that needs the VM to itself: on a linux-vm agent, a run with an
 * access scope. Every subagent run stores its scope (`runs.ts`, `insertOnce`),
 * narrowed from its parent's, so a run whose ancestor has a scope has one too.
 * `subagent_level > 0` is kept as a backstop for that rule. Run tokens book
 * each proxied request to its run, but every command runs as root in one
 * container and can read another run's token and env secrets, so runs with
 * different grants still never share the VM (parallel-runs.md, section 4.1).
 */
export const exclusive = (
  db: Database,
  run: RunTable,
  agentId: AnyColumn | SQL
): SQL =>
  sql`(${agentOnLinuxVm(db, agentId)} and (${run.accessScope} is not null or ${run.subagentLevel} > 0))`;

/**
 * `run` heads its session and could start if the agent had a free slot: it is
 * queued or offered, has no files still downloading, is not held by a pause,
 * is a current guest run, its session has no live run of any agent, and no
 * older queued or offered run of its session is free of a pause hold.
 * `name` keeps the aliases of nested subqueries apart.
 */
export const startable = (
  db: Database,
  run: RunTable,
  at: string,
  name: string
) => {
  const head = alias(runs, `${name}_head`);
  const busy = alias(runs, `${name}_busy`);
  return and(
    isStarting(run),
    isNull(run.pendingFiles),
    notHeldByPause(db, run),
    currentGuestRun(at, run),
    notExists(
      db
        .select({ id: busy.id })
        .from(busy)
        .where(and(eq(busy.sessionId, run.sessionId), isLive(busy)))
    ),
    notExists(
      db
        .select({ id: head.id })
        .from(head)
        .where(
          and(
            eq(head.sessionId, run.sessionId),
            isStarting(head),
            notHeldByPause(db, head),
            olderThan(head, run)
          )
        )
    )
  );
};

/** The number of the agent's lane runs that are running or waiting. */
export const liveInLane = (db: Database, agentId: AnyColumn | SQL) => {
  const live = alias(runs, "lane_live");
  return sql<number>`(${db
    .select({ n: sql`count(*)` })
    .from(live)
    .where(and(inLane(db, live, agentId), isLive(live)))})`;
};

/** The agent's live-run limit, read inside the query so a change is never missed. */
const limitOf = (db: Database, agentId: AnyColumn | SQL) =>
  sql<number>`(${db
    .select({ limit: agents.liveRunLimit })
    .from(agents)
    .where(eq(agents.id, agentId))})`;

/**
 * The claim condition above limit 1, on the `runs` table of the claim's
 * `UPDATE`. Every guard of today's query is kept. The agent lane rule becomes:
 * the oldest startable runs of the lane fill the free slots, and an exclusive
 * run starts alone, at the front of an empty lane, and is never passed.
 */
export const parallelClaimable = (db: Database, runId: string, at: string) =>
  and(eq(runs.id, runId), parallelStartable(db, at));

/**
 * Whether a row of `runs` would be claimed now above limit 1. The offers
 * select with it, so they name exactly the runs the claim takes.
 */
export const parallelStartable = (db: Database, at: string) => {
  const { agentId } = runs;
  const exclusiveLive = alias(runs, "x_live");
  const exclusiveWaiting = alias(runs, "x_wait");
  const ahead = alias(runs, "ahead");
  const live = liveInLane(db, agentId);
  const rank = sql<number>`(${db
    .select({ n: sql`count(*)` })
    .from(ahead)
    .where(
      and(
        inLane(db, ahead, agentId),
        startable(db, ahead, at, "ahead"),
        olderThan(ahead, runs)
      )
    )})`;
  return and(
    startable(db, runs, at, "claim"),
    or(
      // A subagent of an agent without a computer is outside the lane.
      and(gt(runs.subagentLevel, 0), not(agentHasComputer(db, agentId))),
      and(
        notExists(
          db
            .select({ id: exclusiveLive.id })
            .from(exclusiveLive)
            .where(
              and(
                inLane(db, exclusiveLive, agentId),
                isLive(exclusiveLive),
                exclusive(db, exclusiveLive, agentId)
              )
            )
        ),
        // Younger runs stop so an older exclusive run can drain the lane.
        notExists(
          db
            .select({ id: exclusiveWaiting.id })
            .from(exclusiveWaiting)
            .where(
              and(
                inLane(db, exclusiveWaiting, agentId),
                startable(db, exclusiveWaiting, at, "x_wait"),
                exclusive(db, exclusiveWaiting, agentId),
                olderThan(exclusiveWaiting, runs)
              )
            )
        ),
        or(not(exclusive(db, runs, agentId)), sql`${live} = 0 and ${rank} = 0`),
        sql`${live} + ${rank} < ${limitOf(db, agentId)}`
      )
    )
  );
};

/*
 * The machine variant (parallel runs on the Rust client, old PR.7). A machine
 * agent has no computer and no VM, so its lane is its top-level runs, and a
 * run parked on a question holds no slot: it has no process on the machine
 * (NV.4). A machine agent goes above limit 1 only while its machine's hello
 * named `parallel-runs`; otherwise its limit counts as 1, which drains it.
 */

/** A machine run holds its lane while it runs, or waits on a question with a lease. */
const isMachineLive = (run: RunTable & Record<"leaseUntil", AnyColumn>) =>
  sql`(${run.status} = 'running' or (${run.status} = 'waiting' and ${run.leaseUntil} is not null))`;

// A literal, so the claim spends no bound parameter on it.
const PARALLEL_RUNS_SQL = sql.raw(`'${FEATURE_PARALLEL_RUNS}'`);

/** The agent's machine said `parallel-runs` in its last hello (`machines.capabilities.features`). */
const announcedParallelRuns = (agentId: AnyColumn | SQL) =>
  sql`exists (select 1 from ${agents} pa join ${machines} pm on pm.id = pa.machine_id, json_each(case when json_valid(pm.capabilities) then pm.capabilities else '{}' end, '$.features') pf where pa.id = ${agentId} and pf.value = ${PARALLEL_RUNS_SQL})`;

/**
 * The live-run limit the claim and the offers apply: a machine agent whose
 * machine has not announced `parallel-runs` counts as 1, every other agent
 * has its stored limit. 1 when the agent is not found.
 */
export const effectiveLimitOf = (agentId: AnyColumn | SQL) =>
  sql<number>`coalesce((select case when ea.runtime = 'machine' and not ${announcedParallelRuns(sql`ea.id`)} then 1 else ea.live_run_limit end from ${agents} ea where ea.id = ${agentId}), 1)`;

/**
 * `run` heads its session and could start on a machine with a free slot, by
 * today's machine claim: queued or offered, no files still downloading, not
 * held by a pause, no live run in its session and no older queued or offered
 * run of its session free of a pause hold.
 */
export const machineStartable = (
  db: Database,
  run: RunTable & Record<"leaseUntil", AnyColumn>,
  name: string
) => {
  const head = alias(runs, `${name}_head`);
  const busy = alias(runs, `${name}_busy`);
  return and(
    isStarting(run),
    isNull(run.pendingFiles),
    notHeldByPause(db, run),
    notExists(
      db
        .select({ id: busy.id })
        .from(busy)
        .where(and(eq(busy.sessionId, run.sessionId), isMachineLive(busy)))
    ),
    notExists(
      db
        .select({ id: head.id })
        .from(head)
        .where(
          and(
            eq(head.sessionId, run.sessionId),
            isStarting(head),
            notHeldByPause(db, head),
            olderThan(head, run)
          )
        )
    )
  );
};

/** The number of the machine agent's top-level runs that hold a slot. */
export const machineLiveInLane = (db: Database, agentId: AnyColumn | SQL) => {
  const live = alias(runs, "m_lane_live");
  return sql<number>`(${db
    .select({ n: sql`count(*)` })
    .from(live)
    .where(
      and(
        eq(live.agentId, agentId),
        eq(live.subagentLevel, 0),
        isMachineLive(live)
      )
    )})`;
};

/**
 * Whether a row of `runs` would be claimed now by a machine that runs several
 * runs at once. A subagent run is outside the lane and starts on its session's
 * rules alone, as in today's machine claim. A top-level run starts when the
 * oldest startable runs of the lane, itself included, fit the free slots.
 * The machine claim adds its own guard that the agent is on the claiming
 * machine.
 */
export const machineParallelStartable = (db: Database) => {
  const { agentId } = runs;
  const ahead = alias(runs, "m_ahead");
  const rank = sql<number>`(${db
    .select({ n: sql`count(*)` })
    .from(ahead)
    .where(
      and(
        eq(ahead.agentId, agentId),
        eq(ahead.subagentLevel, 0),
        machineStartable(db, ahead, "m_ahead"),
        olderThan(ahead, runs)
      )
    )})`;
  return and(
    machineStartable(db, runs, "m_claim"),
    or(
      gt(runs.subagentLevel, 0),
      sql`${machineLiveInLane(db, agentId)} + ${rank} < ${effectiveLimitOf(agentId)}`
    )
  );
};
