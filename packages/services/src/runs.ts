/**
 * Runs (contracts C3 and C7). Every way to make an agent do something goes
 * through `startRun`: it derives who is asking from the principal, finds or
 * creates the session, inserts a queued run and hands it to the agent's
 * runtime adapter. `ingestRunEvents` and `completeRun` are what the runtime
 * calls back with, fenced so that only a `running` or `waiting` run accepts them. The types
 * (adapters, gateways, the input schema) are in `@repo/services/runs/types`.
 */
import type { Database } from "@repo/db";
import type { Atomic, Statement } from "@repo/db/atomic";
import { agents as agentRows } from "@repo/db/schema/agents";
import { events } from "@repo/db/schema/events";
import { guestRunScopes } from "@repo/db/schema/live-artifacts";
import { machines } from "@repo/db/schema/machines";
import { runRequests } from "@repo/db/schema/requests";
import { runs } from "@repo/db/schema/runs";
import { sessions } from "@repo/db/schema/sessions";
import {
  type AgentRuntime,
  MAX_LIVE_RUN_LIMIT,
  MAX_LIVE_SUBAGENTS,
  taskFolderPath,
} from "@repo/db/shared";
import { type GuestGrant, guestGrantSchema } from "@repo/protocol/live";
import {
  FEATURE_PARALLEL_SUBAGENTS,
  hasDaemonFeature,
} from "@repo/protocol/machine";
import type { Masker } from "@repo/protocol/masker";
import {
  REPEAT_STOP_AT,
  type RunStop,
  runStopSchema,
  stopMessage,
  streakOf,
  type ToolOutcome,
} from "@repo/protocol/safeguards";
import {
  and,
  asc,
  desc,
  eq,
  exists,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  max,
  notExists,
  or,
  sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { monotonicFactory, ulid } from "ulidx";
import { z } from "zod";
import {
  assertModelForRuntime,
  findAgent,
  findAgentWithWorkspaceCap,
} from "./agents.ts";
import { authorize, ForbiddenError } from "./authz.ts";
import { cloudEnvironmentOf } from "./cloud/environment.ts";
import { CLOUD_LEASE_MS } from "./cloud/lease.ts";
import {
  agentPaused,
  isUniqueViolation,
  ServiceError,
  workspaceLimitReached,
} from "./errors.ts";
import { payloadSchema } from "./events/payload.ts";
import {
  type Blobs,
  createEventsService,
  type PeopleLookup,
} from "./events.ts";
import type { LibraryService } from "./library.ts";
import { MANAGED_LEASE_MS } from "./managed/types.ts";
import {
  importRunTokenKey,
  type RunTokenClaims,
  signRunToken,
} from "./run-tokens.ts";
import { validateSubagentAccess } from "./runs/access-scope.ts";
import { authorizeArtifactRun } from "./runs/artifact-access.ts";
import {
  effectiveLimitOf,
  inLane,
  liveInLane,
  machineParallelStartable,
  machineStartable,
  parallelClaimable,
  parallelStartable,
  startable,
} from "./runs/claim-eligibility.ts";
import { runDefersQuestions } from "./runs/deferral.ts";
import {
  createFakeRuntime,
  type FakeRuntimeOptions,
} from "./runs/fake-runtime.ts";
import type { ProxyAccess } from "./runs/fake-tool.ts";
import { noneGateway } from "./runs/gateways.ts";
import {
  authenticateGuestRun,
  currentGuestRun,
  guestStartGuard,
  guestUnavailable,
  isGuestStartGuardFailure,
} from "./runs/guest-scope.ts";
import { type HandoffFiles, stageHandoffFiles } from "./runs/handoff-files.ts";
import { type ChildOutcome, handoffWakeText } from "./runs/handoff-wake.ts";
import { claimForMachine } from "./runs/machine-claim.ts";
import {
  HANDOFF_WAKE_PREFIX,
  isReservedRequestId,
  notHeldByPause,
} from "./runs/pause-hold.ts";
import { peerRootOf } from "./runs/peer-root.ts";
import {
  findSession,
  findSessionById,
  loadRun,
  loadRunByRequest,
  requireFiles,
} from "./runs/queries.ts";
import { type RunRow, toRecord, toSummary } from "./runs/records.ts";
import { cutResultText, readSessionHint } from "./runs/result-cut.ts";
import {
  type Actor,
  continuationSubject,
  deriveSubject,
  eventActor,
  MAX_RUN_DEPTH,
  START_ACTION,
  type Subject,
} from "./runs/subject.ts";
import {
  type AdapterDeps,
  type Clock,
  type Gateway,
  isParked,
  type MachineClaim,
  RUN_EVENT_TYPES,
  type RunEventInput,
  type RunRecord,
  type RunResult,
  type RunSummary,
  type RuntimeAdapter,
  type StartRunInput,
  type StartRunOptions,
  startRunInputSchema,
  TERMINAL_STATUSES,
  type Usage,
  usageSchema,
} from "./runs/types.ts";
import type { SecretsService } from "./secrets.ts";
import { visibleSessions } from "./sessions.ts";
import type { SpendService } from "./spend.ts";
import { type Principal, SYSTEM_PRINCIPAL } from "./workspaces.ts";

/** A claimed run is `running` until this long after the last heartbeat. */
export const LEASE_MS = 90_000;
/** A run still `queued` or `offered` after this long is offered again. */
export const STALE_QUEUE_MS = 60_000;
/**
 * A run still `queued` or `offered` after this long is failed, counted from
 * `created_at` or from when its agent was last free, whichever is later. An
 * agent is not free while one of its runs is `running` or `waiting`.
 */
export const UNCLAIMED_EXPIRY_MS = 60 * 60_000;
const LEASE_EXPIRED_ERROR = "Lease expired";
const NEVER_CLAIMED_ERROR = "Never claimed";
export const WAIT_MAX_MS = 120_000;
const WAIT_POLL_MS = 500;
/** Rows one tick job handles; the next minute takes the rest. */
const SWEEP_BATCH = 100;
/** Failed downloads of a run's pending files before the run is failed. */
export const MAX_PENDING_ATTEMPTS = 3;
const PENDING_FILES_ERROR = "Could not download the attached files";
/** One download of a run's pending files at a time; a lost holder frees it after this. */
const DOWNLOAD_LEASE_MS = 5 * 60_000;
/** The `message.user` event of a run started with `offerLater` keeps this much of the text. */
const EVENT_TEXT_CHARS = 20_000;
/** The most recent tool events a batch's repeat check reads: about ten call and result pairs. */
const RECENT_TOOL_EVENTS = 20;

/** Run ids rise within one millisecond, so the id tie-break of the start order is the creation order. */
const nextRunId = monotonicFactory();

/**
 * `main:<userId>` is a person's main thread, made by `sessions.main`. Only
 * that user may open a `ui` session under the key, so nobody can take it first.
 */
const requireOwnMainKey = (
  actor: { id: string; kind: string },
  input: ParsedInput
): void => {
  const key = input.session.externalKey;
  if (
    input.session.origin === "ui" &&
    key?.startsWith("main:") &&
    !(actor.kind === "user" && key === `main:${actor.id}`)
  ) {
    throw new ForbiddenError(START_ACTION);
  }
};

/** The session of a run, as a subquery, for a session that run starts. */
const parentSessionOf = (parentRunId: string | null) =>
  parentRunId === null
    ? null
    : sql<
        string | null
      >`(select session_id from runs where id = ${parentRunId})`;

/** The session origin of a hand-off: the `send_message` tool starts it. */
const HANDOFF_ORIGIN = "mcp";

/** Origins whose sessions are shared: a new one never inherits privacy from a parent run. */
const SHARED_ORIGINS: ReadonlySet<string> = new Set(["inbox", "qa", "slack"]);

/** A subagent or a parent's wake queues and nobody waits on it, so it skips the busy-ancestor refusal. */
const startsUnawaited = (options: StartRunOptions): boolean =>
  options.subagent !== undefined || options.wakesParent === true;

/** A parked run's continuation, a parent's wake or a subagent: the follow-up of work already under way, which a spend limit lets through. */
const startsWorkUnderWay = (options: StartRunOptions): boolean =>
  Boolean(options.continuationOf || options.wakesParent || options.subagent);

/** How a child run that ended reads in the wake its parent gets. */
const childOutcome = (child: RunRecord): ChildOutcome => {
  if (child.status === "done") {
    return "finished";
  }
  if (child.status === "cancelled") {
    return "cancelled";
  }
  return child.error === LEASE_EXPIRED_ERROR ||
    child.error === NEVER_CLAIMED_ERROR
    ? "timed out"
    : "failed";
};

/** The session fields a hand-off wake reads. */
interface WakeSession {
  actorId: string;
  actorKind: string;
  origin: string;
  private: boolean;
}

/** A private child session's files may reach only a parent session private to the same person. */
const sharesPrivacy = (child: WakeSession, parent: WakeSession): boolean =>
  !child.private ||
  ((parent.private || parent.origin === "ui") &&
    parent.actorKind === child.actorKind &&
    parent.actorId === child.actorId);

/** The run principal a run acts as. */
const runPrincipalOf = (
  run: RunRecord
): Extract<Principal, { kind: "run" }> => ({
  agentId: run.agentId,
  kind: "run",
  runId: run.id,
  workspaceId: run.workspaceId,
});

/** Who a new session belongs to and whether it is private. */
interface SessionOwner {
  actor: { id: string; kind: string };
  private: boolean;
}

const STARTING: RunRecord["status"][] = ["queued", "offered"];
/** A claimed run: working, or waiting for a person's answer. */
const LIVE: RunRecord["status"][] = ["running", "waiting"];
const ACTIVE: RunRecord["status"][] = ["queued", "offered", ...LIVE];

/** A lease longer than the machine default, by the agent runtime that needs it. */
const RUNTIME_LEASE_MS: Partial<Record<AgentRuntime, number>> = {
  cloud: CLOUD_LEASE_MS,
  managed: MANAGED_LEASE_MS,
};

const READ_ACTION = "runs.read";
const RUN_KIND = "run";

/** Longest summary of a skipped call, in characters. */
const DRY_RUN_SUMMARY_MAX = 200;

const dryRunSkipSchema = z.strictObject({
  summary: z.string(),
  tool: z.string().min(1).max(200),
});

const runResultSchema = z.strictObject({
  awaitingAnswer: z.literal(true).optional(),
  error: z.string().max(10_000).optional(),
  fileIds: z.array(z.string().min(1).max(200)).max(100).optional(),
  runtimeRef: z.string().min(1).max(500).optional(),
  status: z.enum(["done", "failed", "aborted"]),
  stop: runStopSchema.optional(),
  text: z.string().max(1_000_000).optional(),
  usage: usageSchema.optional(),
});

type RunResultInput = z.infer<typeof runResultSchema>;

/** The error a failed run stores: the safeguard's line when it stopped, else the runtime's. */
const failureError = (result: RunResultInput): string =>
  result.stop ? stopMessage(result.stop) : (result.error ?? "Run failed");

/** The event a safeguard stop records before `run.failed`, with its error line. */
const stopEvent = (
  stop: RunStop
): {
  payload: Record<string, unknown>;
  type: "run.limit_reached" | "run.repeat_stopped";
} => {
  const error = stopMessage(stop);
  return stop.kind === "turn_limit"
    ? { payload: { error, limit: stop.limit }, type: "run.limit_reached" }
    : {
        payload: { count: stop.count, error, tool: stop.tool },
        type: "run.repeat_stopped",
      };
};

const toolCallSchema = z.object({
  input: z.unknown(),
  name: z.string(),
  toolUseId: z.string(),
});
const toolResultSchema = z.object({
  ok: z.unknown(),
  toolUseId: z.string(),
});

const parseJson = (raw: string | null): unknown => {
  if (raw === null) {
    return;
  }
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    // A row that is not JSON is ignored by the caller.
  }
};

/**
 * The outcomes of the tool calls and results in ascending order. A result pairs
 * with the call that has its `toolUseId`; a result without one is skipped, and so
 * is a row that does not parse. Only `ok: false` counts as a failure.
 */
const toolOutcomes = (
  rows: readonly { payload: string | null; type: string }[]
): ToolOutcome[] => {
  const calls = new Map<string, z.infer<typeof toolCallSchema>>();
  const outcomes: ToolOutcome[] = [];
  for (const row of rows) {
    const payload = parseJson(row.payload);
    if (row.type === "tool.call") {
      const call = toolCallSchema.safeParse(payload);
      if (call.success) {
        calls.set(call.data.toolUseId, call.data);
      }
      continue;
    }
    const result = toolResultSchema.safeParse(payload);
    if (!result.success) {
      continue;
    }
    const call = calls.get(result.data.toolUseId);
    if (call) {
      outcomes.push({
        input: call.input,
        name: call.name,
        ok: result.data.ok !== false,
      });
    }
  }
  return outcomes;
};

/** `result` with the granted secret values taken out of its text and error. */
const maskResult = (
  result: RunResultInput,
  masker: Masker | null
): RunResultInput =>
  masker
    ? {
        ...result,
        ...(result.error === undefined
          ? {}
          : { error: masker.mask(result.error) }),
        ...(result.text === undefined
          ? {}
          : { text: masker.mask(result.text) }),
      }
    : result;

const runEventsSchema = z
  .array(
    z.strictObject({
      payload: payloadSchema,
      seq: z.number().int().min(1),
      type: z.enum(RUN_EVENT_TYPES),
    })
  )
  .max(500);

const assertArtifactReply = (input: z.output<typeof startRunInputSchema>) => {
  if (input.session.origin === "artifact" && input.reply.kind !== "none") {
    throw new ForbiddenError("runs.artifactOutboundReply");
  }
};

export interface RunsServiceOptions {
  adapters: readonly RuntimeAdapter[];
  /** Called after a batch holding a `tool.call` or `tool.result` is stored (a tool result follows the `network.request` and `browser.action` events the tool wrote while it ran), with the run's id. The memory service uses it to mark notes the run wrote before the outside text showed up. A throw is logged and never fails the ingest. */
  afterToolEvents?: (runId: string) => Promise<unknown>;
  /**
   * Opens an approval request for a run, for the fake runtime's `ask:<tool>`
   * mode. The requests service is built after this one, so the caller passes
   * a function that reaches it lazily. Only read when `devFakeRuntime` is true.
   */
  askApproval?: FakeRuntimeOptions["askApproval"];
  atomic: Atomic;
  /** Trusted selected-agent policy. Session/grant checks and atomic cap are enforced internally.
   * Must not charge: retries call this policy again. */
  authorizeGuestGrant?: (
    grant: GuestGrant,
    input: { agentId: string; artifactId: string; workspaceId: string }
  ) => Promise<void>;
  blobs: Blobs;
  clock: Clock;
  db: Database;
  /** Registers the echo runtime for agents whose runtime is `fake`. */
  devFakeRuntime: boolean;
  gateways: readonly Gateway[];
  /** Separate bounded executor; never replaces the ordinary member adapter.
   * Production admission still requires guestRuntimeReady and current policy. */
  guestAdapter?: RuntimeAdapter;
  /** Only enable runtimes enforcing scoped tools, service checks and owner approval routing. */
  guestRuntimeReady?: (runtime: string) => boolean;
  /** Emergency switch read at every scoped operation; absent means off. */
  guestsOff?: () => boolean;
  /**
   * The workspace library. A machine claim lists the conflict copies waiting
   * for the agent, and each new run gets its task folder. Without it, the claim
   * names no library paths and runs get no folder.
   */
  library?: Pick<LibraryService, "mkdir" | "pendingConflicts"> &
    Partial<Pick<LibraryService, "announce" | "read" | "stageWrite">>;
  people?: PeopleLookup;
  /**
   * Where the app is, for the fake runtime's tool mode (`/api/proxy`) and lead mode (`/mcp`): the
   * deployment's origin and a fetch that reaches it (a Worker cannot fetch its
   * own hostname). Only read when `devFakeRuntime` is true. Without it, a fake
   * run that asks for a tool, or a lead run that uses a team tool, fails.
   */
  proxy?: ProxyAccess;
  /**
   * `RUN_TOKEN_KEY` (base64, 32 bytes). Only the machine claim needs it, which
   * mints the run token; leave it out where no machine claims runs.
   */
  runTokenKey?: string;
  /**
   * The workspace secrets store. A machine claim hands the agent its secrets,
   * and everything a run writes to its transcript or result goes through the
   * agent's masker, so a granted value never lands in an event, a result or a
   * reply. Without it, no secret is delivered or masked.
   */
  secrets?: Pick<
    SecretsService,
    "announceDelivery" | "maskerFor" | "resolveForAgent"
  >;
  /**
   * Checks the weekly caps when a run finishes, and holds a start while the
   * workspace is over its cap. Without it, nothing pauses and nothing is held.
   * A failure at a run's end is logged and never changes how the run ended.
   */
  spend?: Pick<SpendService, "enforceCap" | "workspaceOver">;
}

type ParsedInput = ReturnType<typeof startRunInputSchema.parse>;

const artifactSelectionPatch = (
  session: typeof sessions.$inferSelect,
  agentId: string
) => {
  if (session.origin !== "artifact") {
    return {};
  }
  return {
    agentId,
    ...(session.agentId === agentId
      ? {}
      : { runtimeMachineId: null, runtimeRef: null }),
  };
};
const sessionPrivacy = (input: ParsedInput) =>
  input.session.origin !== "artifact" && (input.session.private ?? false);
const requireArtifactSessionMatch = (
  input: ParsedInput,
  session: typeof sessions.$inferSelect
) => {
  if (
    input.session.origin === "artifact" &&
    (session.origin !== "artifact" ||
      session.externalKey !== input.session.externalKey)
  ) {
    throw new ServiceError("not_found", "Session not found");
  }
};

/** What `sendWhileWorking` did: `steered` into the working run, or `queued` as a new run. */
interface SendResult {
  kind: "queued" | "steered";
  runId: string;
  sessionId: string;
}

interface StartResult {
  runId: string;
  sessionId: string;
  status: RunRecord["status"];
  /** Set when the message went into the session's running run (`StartRunOptions.steer`) and no run was started. */
  steered?: true;
}

/**
 * A requestId is a retry key for one caller on one agent. Another caller's
 * run is not handed back, whatever id they picked.
 */
const refuseForeignRequest = (
  existing: RunRecord,
  agentId: string,
  subject: Subject,
  scopeArtifactId: string | null
): void => {
  // Two runs of one agent share an actor, so the run tree and the person
  // behind it tell them apart.
  if (
    existing.scopeArtifactId !== scopeArtifactId ||
    existing.agentId !== agentId ||
    existing.actor.id !== subject.actor.id ||
    existing.actor.kind !== subject.actor.kind ||
    existing.parentRunId !== subject.parentRunId ||
    existing.onBehalfOfUserId !== subject.onBehalfOfUserId
  ) {
    throw new ServiceError(
      "conflict",
      "That requestId is already used by another request"
    );
  }
};

/** A peer's request, or a wake carrying a peer's answer: a run a peer's text sets going. */
const startsFromPeerText = (principal: Principal, options: StartRunOptions) =>
  principal.kind === "peer" || options.wakeOf !== undefined;

/** The subject of a run that continues a parked one. Only the platform itself starts one, for the parked run's own agent. */
const continuationSubjectOf = (
  principal: Principal,
  agent: { id: string; workspaceId: string },
  parked: RunRecord
): Subject => {
  if (
    principal.kind !== "system" ||
    parked.agentId !== agent.id ||
    parked.workspaceId !== agent.workspaceId
  ) {
    throw new ForbiddenError(START_ACTION);
  }
  return continuationSubject(parked);
};

export const createRunsService = ({
  adapters,
  afterToolEvents,
  askApproval,
  authorizeGuestGrant,
  guestAdapter,
  guestRuntimeReady,
  guestsOff,
  people,
  proxy,
  atomic,
  blobs,
  clock,
  db,
  devFakeRuntime,
  gateways,
  library,
  runTokenKey,
  secrets,
  spend,
}: RunsServiceOptions) => {
  const eventsService = createEventsService({ blobs, db, people });
  const adapterByKind = new Map<string, RuntimeAdapter>(
    adapters.map((adapter) => [adapter.kind, adapter])
  );
  if (devFakeRuntime) {
    adapterByKind.set(
      "fake",
      createFakeRuntime({
        askApproval,
        library,
        proxy,
        signToken: (claims) => signToken(claims),
      })
    );
  }
  const gatewayByKind = new Map<string, Gateway>([
    [noneGateway.kind, noneGateway],
    ...gateways.map((gateway): [string, Gateway] => [gateway.kind, gateway]),
  ]);

  const nowIso = () => clock.now().toISOString();

  /** The masker for the secrets this run's agent holds, or null. */
  const runMasker = (run: RunRecord): Promise<Masker | null> =>
    secrets
      ? secrets.maskerFor(run.workspaceId, run.agentId)
      : Promise.resolve(null);

  const requireRun = async (
    principal: Principal,
    runId: string
  ): Promise<RunRecord> => {
    const run = await loadRun(
      db,
      runId,
      principal.kind === "system" ? undefined : principal.workspaceId
    );
    if (!run) {
      throw new ServiceError("not_found", "Run not found");
    }
    return run;
  };

  /**
   * A user reaches the runs of the sessions it can see. A run of a hidden
   * session answers the same not-found as an unknown id.
   */
  const requireVisibleSession = async (
    principal: Principal,
    run: RunRecord
  ): Promise<void> => {
    if (principal.kind !== "user" && principal.kind !== "run") {
      return;
    }
    if (principal.kind === "run") {
      const caller = await loadRun(db, principal.runId, principal.workspaceId);
      await requireCurrentGuest(caller);
      if (!caller || caller.agentId !== principal.agentId) {
        throw new ServiceError("not_found", "Run not found");
      }
      if (!caller.scopeArtifactId) {
        const [session] = await db
          .select({ origin: sessions.origin })
          .from(sessions)
          .where(
            and(
              eq(sessions.id, run.sessionId),
              eq(sessions.workspaceId, principal.workspaceId)
            )
          )
          .limit(1);
        if (session && session.origin !== "artifact") {
          return;
        }
      }
    }
    const [visible] = await db
      .select({ id: sessions.id })
      .from(sessions)
      .where(
        and(
          await visibleSessions(db, principal, nowIso()),
          eq(sessions.id, run.sessionId)
        )
      )
      .limit(1);
    if (!visible) {
      throw new ServiceError("not_found", "Run not found");
    }
  };

  const appendRunEvent = (
    run: RunRecord,
    type: Parameters<typeof eventsService.append>[0]["type"],
    actor: Actor,
    payload: Record<string, unknown> = {}
  ) => {
    const result = eventsService.append({
      actor,
      agentId: run.agentId,
      payload,
      runId: run.id,
      sessionId: run.sessionId,
      type,
      workspaceId: run.workspaceId,
    });
    return result.then(async (event) => {
      if (["run.finished", "run.failed", "run.interrupted"].includes(type)) {
        await cancelSubagentTree(run);
      }
      return event;
    });
  };

  const agentActor = (run: RunRecord): Actor => ({
    id: run.agentId,
    kind: "agent",
  });

  const requireSystem = (principal: Principal, action: string) => {
    if (principal.kind !== "system") {
      throw new ForbiddenError(action);
    }
  };

  /** Who may write to a run: in-process runtimes, or the machine that claimed it. */
  const authorizeRunWrite = async (
    principal: Principal,
    run: RunRecord,
    action: string
  ) => {
    authorize(principal, action, {
      id: run.id,
      kind: RUN_KIND,
      workspaceId: run.workspaceId,
    });
    if (run.scopeArtifactId) {
      await adapterFor(run);
    }
    const allowed =
      principal.kind === "system" ||
      (principal.kind === "machine" && run.claimedBy === principal.machineId);
    if (!allowed) {
      throw new ForbiddenError(action);
    }
  };

  const requireGuestsEnabled = () => {
    if (guestsOff?.() ?? true) {
      throw guestUnavailable();
    }
  };
  const requireCurrentGuest = async (run: RunRecord | null) => {
    if (!run?.scopeArtifactId) {
      return;
    }
    requireGuestsEnabled();
    const [valid] = await db
      .select({ id: runs.id })
      .from(runs)
      .where(and(eq(runs.id, run.id), currentGuestRun(nowIso())));
    if (!valid) {
      throw guestUnavailable();
    }
  };

  const adapterFor = async (
    run: RunRecord
  ): Promise<{
    adapter: RuntimeAdapter | undefined;
    agent: Awaited<ReturnType<typeof findAgent>>;
  }> => {
    await requireCurrentGuest(run);
    const agent = await findAgent(db, {
      id: run.agentId,
      workspaceId: run.workspaceId,
    });
    if (
      run.scopeArtifactId &&
      !(authorizeGuestGrant && agent && guestRuntimeReady?.(agent.runtime))
    ) {
      throw guestUnavailable();
    }
    if (run.scopeArtifactId) {
      requireGuestsEnabled();
    }
    // A dry run is on the cloud runtime for good, even when its agent moves.
    return {
      adapter: agent
        ? (run.scopeArtifactId && guestAdapter) ||
          adapterByKind.get(run.dryRun ? "cloud" : agent.runtime)
        : undefined,
      agent,
    };
  };

  const guardScopedRuntime = async (principal: Principal, runId: string) => {
    const run = await loadRun(
      db,
      runId,
      principal.kind === "system" ? undefined : principal.workspaceId
    );
    if (run?.scopeArtifactId) {
      await adapterFor(run);
    }
  };

  const adapterDeps: AdapterDeps = {
    claimRun: (principal, runId, options) =>
      claimRun(principal, runId, options),
    clock,
    completeRun: (principal, runId, result) =>
      completeRun(principal, runId, result),
    ingestRunEvents: (principal, runId, batch) =>
      ingestRunEvents(principal, runId, batch),
  };

  /**
   * The managed runtime never asks `needsApproval`, so work a peer's text set
   * going cannot be handed to a managed agent: its tools could not be held.
   */
  const refusePeerHandoffToManaged = async (
    runtime: AgentRuntime,
    parentRunId: string | null,
    workspaceId: string,
    startedByPeer: boolean
  ) => {
    if (runtime !== "managed") {
      return;
    }
    const parent = parentRunId
      ? await loadRun(db, parentRunId, workspaceId)
      : null;
    if (startedByPeer || (parent && (await peerRootOf(db, parent)) !== null)) {
      throw new ServiceError(
        "invalid",
        "An agent on the managed runtime can't take work that started with a message from a peer, because its tool calls can't be held for approval."
      );
    }
  };

  const subjectOfStart = (
    principal: Principal,
    agent: { id: string; workspaceId: string },
    options: StartRunOptions
  ): Promise<Subject> | Subject =>
    options.continuationOf
      ? continuationSubjectOf(principal, agent, options.continuationOf)
      : deriveSubject(
          db,
          principal,
          agent.id,
          options.wakeOf,
          startsUnawaited(options)
        );

  type Prepared = Awaited<ReturnType<typeof prepareStart>>;

  /** Only a follow-up of work under way may carry a request id that the pause hold lets through. */
  const refuseReservedRequestId = (
    input: ParsedInput,
    options: Pick<StartRunOptions, "continuationOf" | "wakesParent">
  ) => {
    if (
      input.requestId &&
      isReservedRequestId(input.requestId) &&
      !(options.continuationOf || options.wakesParent)
    ) {
      throw new ServiceError("invalid", "That requestId is reserved");
    }
  };

  /**
   * A paused agent starts nothing new, from any origin. The follow-ups of work
   * already under way go on: the cap never kills a task, so a parked run's
   * continuation, a parent's wake and a subagent still start.
   */
  const refuseIfPaused = (
    agent: { name: string; pausedAt: string | null },
    options: StartRunOptions
  ) => {
    if (agent.pausedAt !== null && !startsWorkUnderWay(options)) {
      throw agentPaused(agent.name);
    }
  };

  /**
   * A workspace at its weekly limit starts nothing new, for every agent in it,
   * paused or not: a resume, a new agent or a restored one would otherwise get
   * past the pause. The same follow-ups as `refuseIfPaused` go on. The agent
   * read carries the cap, so with no workspace cap this runs no query.
   */
  const refuseIfWorkspaceOver = async (
    agent: {
      name: string;
      workspaceCapCents: number | null;
      workspaceId: string;
    },
    options: StartRunOptions
  ) => {
    if (
      agent.workspaceCapCents !== null &&
      !startsWorkUnderWay(options) &&
      (await spend?.workspaceOver(agent.workspaceId))
    ) {
      throw workspaceLimitReached(agent.name);
    }
  };

  const refuseScopedHandoff = async (principal: Principal) => {
    if (principal.kind !== "run") {
      return;
    }
    const parent = await loadRun(db, principal.runId, principal.workspaceId);
    if (parent?.scopeArtifactId) {
      throw new ForbiddenError(START_ACTION);
    }
  };

  /** Everything `startRun` checks before it writes. */
  const prepareStart = async (
    principal: Principal,
    input: ParsedInput,
    options: StartRunOptions
  ) => {
    const agent = await findAgentWithWorkspaceCap(db, {
      id: input.agentId,
      workspaceId:
        principal.kind === "system" ? undefined : principal.workspaceId,
    });
    const dryRunDraft = options.dryRun === true && agent?.status === "draft";
    if (!agent || (agent.status !== "active" && !dryRunDraft)) {
      throw new ServiceError("not_found", "Agent not found");
    }
    authorize(principal, START_ACTION, {
      kind: RUN_KIND,
      workspaceId: agent.workspaceId,
    });
    refuseIfPaused(agent, options);
    await refuseIfWorkspaceOver(agent, options);
    const adapter = adapterByKind.get(options.dryRun ? "cloud" : agent.runtime);
    if (!adapter) {
      throw new ServiceError(
        "invalid",
        `No runtime is registered for ${agent.runtime} agents`
      );
    }
    if (!gatewayByKind.has(input.reply.kind)) {
      throw new ServiceError(
        "invalid",
        `No gateway is registered for ${input.reply.kind} replies`
      );
    }
    assertArtifactReply(input);
    if (input.session.origin === "artifact") {
      await authorizeArtifactRun(
        db,
        principal,
        input.session.externalKey ?? "",
        agent.workspaceId,
        clock.now()
      );
    }
    const subject = await subjectOfStart(principal, agent, options);
    await refuseScopedHandoff(principal);
    await refusePeerHandoffToManaged(
      agent.runtime,
      subject.parentRunId,
      agent.workspaceId,
      startsFromPeerText(principal, options)
    );
    const fileIds = [...new Set(input.input.fileIds)];
    if (fileIds.length > 0 && subject.onBehalfOfUserId === null) {
      throw new ServiceError("invalid", "This caller cannot attach files");
    }
    await requireFiles(db, {
      fileIds,
      ownerUserId: subject.onBehalfOfUserId ?? undefined,
      workspaceId: agent.workspaceId,
    });
    return {
      adapter,
      agent,
      fileIds,
      guestAuthorization: undefined as
        | { grant: GuestGrant; memberId: string; sessionId: string }
        | undefined,
      principal,
      scopeArtifactId: null as string | null,
      subject,
    };
  };

  /**
   * The `run.queued` and `message.user` events of a new run as statements, for
   * a caller that wants them in the same atomic write as the run.
   */
  const queuedEvents = ({
    agent,
    fileIds,
    input,
    runId,
    sessionId,
    subject,
  }: {
    agent: Prepared["agent"];
    fileIds: string[];
    input: ParsedInput;
    runId: string;
    sessionId: string;
    subject: Subject;
  }): Statement[] => {
    const base = {
      actor: subject.actor,
      agentId: agent.id,
      runId,
      sessionId,
      workspaceId: agent.workspaceId,
    };
    return [
      eventsService.insertStatement({
        ...base,
        payload: { depth: subject.depth, origin: input.session.origin },
        type: "run.queued",
      }),
      eventsService.insertStatement({
        ...base,
        payload: {
          fileIds,
          text: input.input.text.slice(0, EVENT_TEXT_CHARS),
        },
        type: "message.user",
      }),
    ];
  };

  /** What a trusted caller wants in the same atomic write as the run. */
  const extraWrites = (
    queued: Parameters<typeof queuedEvents>[0],
    options: StartRunOptions
  ): Statement[] => [
    ...(options.offerLater ? queuedEvents(queued) : []),
    ...(options.alongside?.({
      runId: queued.runId,
      sessionId: queued.sessionId,
    }) ?? []),
  ];

  /** The session this run continues, if any: the trusted `sessionId`, else the one for the key. */
  const knownSession = async (
    { agent, subject, principal, scopeArtifactId }: Prepared,
    input: ParsedInput,
    options: StartRunOptions
  ) => {
    requireOwnMainKey(subject.actor, input);
    if (options.sessionId) {
      const session = await findSessionById(db, {
        agentId: agent.id,
        id: options.sessionId,
        workspaceId: agent.workspaceId,
      });
      if (!session) {
        throw new ServiceError("not_found", "Session not found");
      }
      if (
        scopeArtifactId &&
        (session.private ||
          session.origin !== "artifact" ||
          session.externalKey !== scopeArtifactId)
      ) {
        throw guestUnavailable();
      }
      requireArtifactSessionMatch(input, session);
      if (session.origin === "artifact" && !scopeArtifactId) {
        await authorizeArtifactRun(
          db,
          principal,
          session.externalKey ?? "",
          agent.workspaceId,
          clock.now()
        );
      }
      return session;
    }
    return input.session.externalKey
      ? await findSession(db, {
          actor: subject.actor,
          agentId: agent.id,
          externalKey: input.session.externalKey,
          origin: input.session.origin,
          workspaceId: agent.workspaceId,
        })
      : null;
  };

  /**
   * Writes the session (new, or its last-run time) and the run in one atomic
   * write. A duplicate `requestId` fails the unique index; the run that won is
   * read back and returned instead.
   */
  const guestInsertion = (prepared: Prepared, runId: string, at: string) => {
    const binding = prepared.guestAuthorization;
    if (!binding) {
      return { after: [], before: [] };
    }
    requireGuestsEnabled();
    return {
      after: [
        db.insert(guestRunScopes).values({
          memberId: binding.memberId,
          runId,
          sessionId: binding.sessionId,
          workspaceId: prepared.agent.workspaceId,
        }),
      ],
      before: [guestStartGuard(db, binding.grant, binding, at)],
    };
  };

  const recoverInsertion = async (
    error: unknown,
    prepared: Prepared,
    input: ParsedInput
  ) => {
    const mayRetry = prepared.guestAuthorization || isUniqueViolation(error);
    const existing =
      input.requestId && mayRetry
        ? await loadRunByRequest(
            db,
            prepared.agent.workspaceId,
            input.requestId
          )
        : null;
    if (existing) {
      refuseForeignRequest(
        existing,
        prepared.agent.id,
        prepared.subject,
        prepared.scopeArtifactId
      );
      await requireCurrentGuest(existing);
      return {
        inserted: false,
        runId: existing.id,
        sessionId: existing.sessionId,
        status: existing.status,
      };
    }
    if (prepared.guestAuthorization && isGuestStartGuardFailure(error)) {
      throw guestUnavailable();
    }
    let cause = error;
    for (let i = 0; i < 5 && cause instanceof Error; i += 1) {
      if (
        cause.message.includes("NOT NULL constraint failed: runs.input_text")
      ) {
        throw new ServiceError(
          "conflict",
          `The parent ended or already has ${MAX_LIVE_SUBAGENTS} live subagents`
        );
      }
      ({ cause } = cause);
    }
    throw error;
  };

  /** Runs inside the same atomic write as the child: concurrent starts cannot exceed the live-subagent cap. */
  const subagentGuard = (
    prepared: Prepared,
    options: StartRunOptions
  ): Statement[] => {
    if (!(options.subagent && prepared.subject.parentRunId)) {
      return [];
    }
    const parentId = prepared.subject.parentRunId;
    return [
      db
        .update(runs)
        .set({
          inputText: sql`case when ${inArray(runs.status, LIVE)} and
        (select subagents from agents where id = ${runs.agentId}) = 1 and
        not exists (with recursive ancestors(id, parent_run_id, status, agent_id, subagent_level, hops) as (
          select id, parent_run_id, status, agent_id, subagent_level, 0 from runs where id = ${parentId}
          union all select r.id, r.parent_run_id, r.status, r.agent_id, r.subagent_level, a.hops + 1 from runs r
            join ancestors a on r.id = a.parent_run_id
            where a.subagent_level > 0 and r.agent_id = a.agent_id and a.hops < ${MAX_RUN_DEPTH}
        ) select 1 from ancestors where status not in ('running','waiting')) and
        (select count(*) from runs child where child.parent_run_id = ${parentId}
          and child.subagent_level > 0 and child.status in ('queued','offered','running','waiting')) < ${MAX_LIVE_SUBAGENTS}
        then ${runs.inputText} else null end`,
        })
        .where(eq(runs.id, parentId)),
    ];
  };

  /**
   * The statement that opens the session of a new run, or touches the one it
   * continues. Not async: a query builder is a thenable and would run.
   */
  const sessionStatement = (
    { agent, subject }: Prepared,
    input: ParsedInput,
    at: {
      created: string;
      sessionId: string;
      target:
        | { kind: "continue"; session: typeof sessions.$inferSelect }
        | { kind: "open"; owner: SessionOwner };
    }
  ): Statement => {
    const { target } = at;
    if (target.kind === "continue") {
      return db
        .update(sessions)
        .set({
          lastRunAt: at.created,
          ...artifactSelectionPatch(target.session, agent.id),
        })
        .where(eq(sessions.id, target.session.id));
    }
    return db.insert(sessions).values({
      actorId: target.owner.actor.id,
      actorKind: target.owner.actor.kind,
      agentId: agent.id,
      createdAt: at.created,
      // Without a key the session is its own key, so the UI can send the
      // next message to it by id.
      externalKey: input.session.externalKey ?? at.sessionId,
      id: at.sessionId,
      lastRunAt: at.created,
      origin: input.session.origin,
      // The session of the run that started this one, when a run did.
      parentSessionId: parentSessionOf(subject.parentRunId),
      private: target.owner.private,
      workspaceId: agent.workspaceId,
    });
  };

  const insertOnce = async (
    prepared: Prepared,
    input: ParsedInput,
    options: StartRunOptions
  ): Promise<StartResult & { inserted: boolean }> => {
    const { agent, fileIds, subject } = prepared;
    const { workspaceId } = agent;
    const known = await knownSession(prepared, input, options);
    const now = clock.now();
    const created = now.toISOString();
    const runId = options.runId ?? nextRunId(now.getTime());
    const sessionId = known?.id ?? ulid(now.getTime());
    const sessionWrite = sessionStatement(prepared, input, {
      created,
      sessionId,
      target: known
        ? { kind: "continue", session: known }
        : {
            kind: "open",
            owner: await newSessionOwner(prepared, input, options),
          },
    });
    const runWrite = db.insert(runs).values({
      accessScope: options.subagent
        ? JSON.stringify(options.subagent.accessScope)
        : null,
      actorId: subject.actor.id,
      actorKind: subject.actor.kind,
      agentId: agent.id,
      createdAt: created,
      depth: subject.depth,
      dryRun: options.dryRun ?? false,
      id: runId,
      inputFileIds: JSON.stringify(fileIds),
      inputText: input.input.text,
      model: options.subagent ? options.subagent.model : null,
      onBehalfOfUserId: subject.onBehalfOfUserId,
      outputFileIds: "[]",
      parentRunId: subject.parentRunId,
      pendingFiles: options.pendingFiles?.length
        ? JSON.stringify(options.pendingFiles)
        : null,
      reply: JSON.stringify(input.reply),
      requestId: input.requestId ?? null,
      scopeArtifactId: prepared.scopeArtifactId,
      sessionId,
      status: "queued",
      subagentLevel: options.subagent ? options.subagent.level : 0,
      workspaceId,
    });
    const guestWrites = guestInsertion(prepared, runId, created);
    try {
      await atomic([
        ...guestWrites.before,
        ...subagentGuard(prepared, options),
        sessionWrite,
        runWrite,
        ...guestWrites.after,
        ...extraWrites(
          { agent, fileIds, input, runId, sessionId, subject },
          options
        ),
      ]);
      return { inserted: true, runId, sessionId, status: "queued" };
    } catch (error) {
      return recoverInsertion(error, prepared, input);
    }
  };

  /**
   * The person a hand-off's session stays private to, when the run that
   * handed off sits in a private or `ui` session: that session's own actor.
   */
  const privateParentActor = async (
    parentRunId: string | null,
    workspaceId: string
  ) => {
    if (parentRunId === null) {
      return null;
    }
    const [parent] = await db
      .select({
        actorId: sessions.actorId,
        actorKind: sessions.actorKind,
        origin: sessions.origin,
        private: sessions.private,
      })
      .from(runs)
      .innerJoin(sessions, eq(runs.sessionId, sessions.id))
      .where(and(eq(runs.id, parentRunId), eq(runs.workspaceId, workspaceId)))
      .limit(1);
    return parent &&
      parent.origin !== "artifact" &&
      (parent.private || parent.origin === "ui")
      ? parent
      : null;
  };

  /**
   * Who a new session belongs to and whether it is private. A subagent's keeps
   * the delegated person. A hand-off from a private or `ui` session stays
   * private to that session's own actor, unless the new session is shared
   * (`inbox`, `qa`, `slack`). Anything else belongs to the run's actor.
   */
  const newSessionOwner = async (
    { agent, subject }: Prepared,
    input: ParsedInput,
    options: StartRunOptions
  ): Promise<SessionOwner> => {
    const inherited =
      options.subagent || SHARED_ORIGINS.has(input.session.origin)
        ? null
        : await privateParentActor(subject.parentRunId, agent.workspaceId);
    if (inherited) {
      return {
        actor: { id: inherited.actorId, kind: inherited.actorKind },
        private: true,
      };
    }
    const delegated =
      options.subagent && sessionPrivacy(input) && subject.onBehalfOfUserId;
    return {
      actor: delegated
        ? { id: subject.onBehalfOfUserId as string, kind: "user" }
        : subject.actor,
      private: sessionPrivacy(input),
    };
  };

  /**
   * Two first messages with one session key race on the session index. The
   * loser finds the session on a second try.
   */
  const insertRun = async (
    prepared: Prepared,
    input: ParsedInput,
    options: StartRunOptions
  ) => {
    try {
      return await insertOnce(prepared, input, options);
    } catch (error) {
      if (!isUniqueViolation(error)) {
        throw error;
      }
      return await insertOnce(prepared, input, options);
    }
  };

  /**
   * A run's task folder. A failure is logged and the run goes on: the folder
   * is for the run's output, and the run can still do its work without it.
   */
  const makeTaskFolder = async (
    agent: Prepared["agent"],
    runId: string
  ): Promise<void> => {
    try {
      await library?.mkdir(
        {
          agentId: agent.id,
          kind: "run",
          runId,
          workspaceId: agent.workspaceId,
        },
        taskFolderPath(agent.slug, runId)
      );
    } catch (error) {
      console.error(
        "Creating the run's task folder failed",
        error instanceof Error ? error.name : "unknown"
      );
    }
  };

  /**
   * `options` is for trusted callers inside the Worker, never the request:
   * the Slack route passes the file descriptors that are still to be fetched
   * and the rows that must land in the same atomic write as the run.
   */
  const startRun = async (
    principal: Principal,
    rawInput: StartRunInput,
    options: StartRunOptions = {}
  ): Promise<StartResult> => {
    const input = startRunInputSchema.parse(rawInput);
    refuseReservedRequestId(input, options);
    const prepared = await prepareStart(principal, input, options);
    const steered = options.steer
      ? await steerSessionRun(prepared, input, options, options.steer)
      : null;
    return steered ?? finishStart(prepared, input, options);
  };

  /** Read-only admission probe. The start path repeats this check before charging. */
  const guestReadiness = async (grant: GuestGrant, agentId: string) => {
    if (
      !(authorizeGuestGrant && guestRuntimeReady) ||
      (guestsOff?.() ?? true) ||
      grant.role === "viewer" ||
      Date.parse(grant.expiresAt) <= clock.now().getTime()
    ) {
      throw guestUnavailable();
    }
    const agent = await findAgentWithWorkspaceCap(db, {
      id: agentId,
      workspaceId: grant.workspaceId,
    });
    const adapter = agent && (guestAdapter ?? adapterByKind.get(agent.runtime));
    if (
      agent?.status !== "active" ||
      !adapter ||
      !guestRuntimeReady(agent.runtime)
    ) {
      throw guestUnavailable();
    }
    refuseIfPaused(agent, {});
    await refuseIfWorkspaceOver(agent, {});
    try {
      await authorizeGuestGrant(grant, {
        agentId: agent.id,
        artifactId: grant.artifactId,
        workspaceId: grant.workspaceId,
      });
    } catch (error) {
      if (error instanceof ForbiddenError) {
        throw guestUnavailable();
      }
      throw error;
    }
    return { adapter, agent };
  };

  const startForGuest = async (
    rawGrant: GuestGrant,
    rawInput: StartRunInput,
    options: Pick<StartRunOptions, "offerLater" | "sessionId" | "alongside"> & {
      guestSessionToken?: string;
    } = {}
  ): Promise<StartResult> => {
    const grant = guestGrantSchema.parse(rawGrant);
    const input = startRunInputSchema.parse(rawInput);
    refuseReservedRequestId(input, {});
    if (
      !(authorizeGuestGrant && guestRuntimeReady) ||
      (guestsOff?.() ?? true) ||
      Date.parse(grant.expiresAt) <= clock.now().getTime() ||
      grant.role === "viewer" ||
      input.session.private === true ||
      input.session.origin !== "artifact" ||
      input.session.externalKey !== grant.artifactId ||
      input.input.fileIds.length ||
      input.reply.kind !== "none"
    ) {
      throw guestUnavailable();
    }
    const { agent, adapter } = await guestReadiness(grant, input.agentId);
    const binding = await authenticateGuestRun(
      db,
      grant,
      options.guestSessionToken,
      nowIso()
    );
    return finishStart(
      {
        adapter,
        agent,
        fileIds: [],
        guestAuthorization: { grant, ...binding },
        principal: SYSTEM_PRINCIPAL,
        scopeArtifactId: grant.artifactId,
        subject: {
          actor: { id: grant.guestId, kind: "guest" },
          depth: 0,
          onBehalfOfUserId: null,
          parentRunId: null,
        },
      },
      input,
      options
    );
  };

  const finishStart = async (
    prepared: Prepared,
    input: ParsedInput,
    options: StartRunOptions
  ): Promise<StartResult> => {
    const { inserted, ...started } = await insertRun(prepared, input, options);
    if (inserted && options.dryRun !== true && !prepared.scopeArtifactId) {
      await makeTaskFolder(prepared.agent, started.runId);
    }
    if (inserted && options.offerLater) {
      // `queuedEvents` wrote these in the atomic write, which skips the
      // listeners, so the stream hears of them here.
      try {
        await eventsService.notifyStored(
          prepared.agent.workspaceId,
          started.runId,
          ["run.queued", "message.user"]
        );
      } catch (error) {
        console.error("Run start listeners failed", error);
      }
    }
    if (!inserted || options.offerLater) {
      return started;
    }
    const run = await loadRun(db, started.runId, prepared.agent.workspaceId);
    if (!run) {
      throw new ServiceError("not_found", "Run not found");
    }
    const { actor } = prepared.subject;
    await appendRunEvent(run, "run.queued", actor, {
      depth: run.depth,
      origin: input.session.origin,
    });
    await appendRunEvent(run, "message.user", actor, {
      fileIds: prepared.fileIds,
      text: input.input.text,
    });
    // A run with pending files is offered once they are fetched.
    if (!run.pendingFiles) {
      await offerRun(run);
    }
    return started;
  };

  let importedTokenKey: Promise<CryptoKey> | undefined;
  const signToken = async (claims: RunTokenClaims) => {
    if (!runTokenKey) {
      throw new Error("Machine claims need runTokenKey (RUN_TOKEN_KEY).");
    }
    importedTokenKey ??= importRunTokenKey(runTokenKey);
    return await signRunToken(await importedTokenKey, claims);
  };

  /**
   * A machine's daemon claims a run over HTTP (seam 3). The conditional write
   * is in `claimForMachine`. 403 when the run's agent is on another machine,
   * 409 when the run cannot be claimed now.
   */
  const claimRunForMachine = async (
    principal: Principal,
    runId: string,
    options: {
      libraryForDaemon?: boolean;
      libraryLiveForDaemon?: boolean;
      currentApprovalsForDaemon?: boolean;
      requestsForDaemon?: boolean;
      questionsLaterForDaemon?: boolean;
      teamRoomForDaemon?: boolean;
      parallelRunsForDaemon?: boolean;
      platformUrl: string;
    }
  ): Promise<MachineClaim> => {
    await guardScopedRuntime(principal, runId);
    return claimForMachine(
      {
        announceStarted: async (run) => {
          await appendRunEvent(run, "run.started", agentActor(run));
        },
        db,
        leaseMs: LEASE_MS,
        library,
        now: () => clock.now(),
        secrets,
        signToken,
      },
      principal,
      runId,
      options
    );
  };

  /** What a successful claim writes. */
  const claimFields = (options?: { leaseMs?: number }) => ({
    claimedBy: "system",
    leaseUntil: new Date(
      clock.now().getTime() + (options?.leaseMs ?? LEASE_MS)
    ).toISOString(),
    startedAt: nowIso(),
    status: "running" as const,
  });

  /**
   * The claim of an agent at `live_run_limit` 1: today's query, unchanged.
   * `runs-parallel-claim.test.ts` holds a frozen copy and checks the two agree.
   */
  const claimSerial = (runId: string, options?: { leaseMs?: number }) => {
    const sibling = alias(runs, "sibling");
    const older = alias(runs, "older");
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
    return db
      .update(runs)
      .set(claimFields(options))
      .where(
        and(
          eq(runs.id, runId),
          currentGuestRun(nowIso()),
          inArray(runs.status, STARTING),
          // A run with pending Slack files is not claimable.
          isNull(runs.pendingFiles),
          notHeldByPause(db),
          // One running run per agent; a waiting run still holds its agent.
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
                  inArray(sibling.status, LIVE)
                )
              )
          ),
          // An agent's runs start in the order they were created, across its
          // sessions: no older one may still be waiting.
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
                  inArray(older.status, STARTING),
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
      .returning({ id: runs.id });
  };

  /**
   * The claim of an agent above `live_run_limit` 1: the oldest startable runs
   * of its lane fill the free slots (`runs/claim-eligibility.ts`).
   */
  const claimParallel = (runId: string, options?: { leaseMs?: number }) =>
    db
      .update(runs)
      .set(claimFields(options))
      .where(parallelClaimable(db, runId, nowIso()))
      .returning({ id: runs.id });

  /** The live-run limit of a run's agent; 1 when the run is not found. */
  const liveRunLimitOfRun = async (runId: string): Promise<number> => {
    const [row] = await db
      .select({ limit: agentRows.liveRunLimit })
      .from(runs)
      .innerJoin(agentRows, eq(agentRows.id, runs.agentId))
      .where(eq(runs.id, runId))
      .limit(1);
    return row?.limit ?? 1;
  };

  /**
   * An agent's live-run limit as the offers apply it: 1 for a machine agent
   * whose machine has not announced `parallel-runs`, and when the agent is
   * not found.
   */
  const liveRunLimitOfAgent = async (agentId: string): Promise<number> => {
    const [row] = await db
      .select({ limit: effectiveLimitOf(sql`${agentId}`) })
      .from(agentRows)
      .where(eq(agentRows.id, agentId))
      .limit(1);
    return Number(row?.limit ?? 1);
  };

  /** How many runs of the agent's lane are running or waiting. */
  const liveLaneCount = async (agentId: string): Promise<number> => {
    const [row] = await db
      .select({ n: sql<number>`count(*)` })
      .from(runs)
      .where(
        and(inLane(db, runs, sql`${agentId}`), inArray(runs.status, LIVE))
      );
    return Number(row?.n ?? 0);
  };

  const claimRun = async (
    principal: Principal,
    runId: string,
    options?: { leaseMs?: number }
  ): Promise<RunRecord> => {
    requireSystem(principal, "runs.claim");
    await guardScopedRuntime(principal, runId);
    // A claim that reads 1 is today's; one that reads more checks the limit
    // again inside its UPDATE, so a limit change in between is harmless.
    const claimed =
      (await liveRunLimitOfRun(runId)) > 1
        ? await claimParallel(runId, options)
        : await claimSerial(runId, options);
    if (claimed.length === 0) {
      await guardScopedRuntime(principal, runId);
      throw new ServiceError("conflict", "Run cannot be claimed");
    }
    const run = await loadRun(db, runId);
    if (!run) {
      throw new ServiceError("not_found", "Run not found");
    }
    await appendRunEvent(run, "run.started", agentActor(run));
    return run;
  };

  /**
   * Undoes a system claim whose runtime could not start the work. Only a
   * `running` run claimed by the system moves back to `offered`. A run in any
   * other state, such as one cancelled meanwhile, is left as it is.
   */
  const releaseRun = async (
    principal: Principal,
    runId: string
  ): Promise<void> => {
    requireSystem(principal, "runs.release");
    await db
      .update(runs)
      .set({
        claimedBy: null,
        leaseUntil: null,
        startedAt: null,
        status: "offered",
      })
      .where(
        and(
          eq(runs.id, runId),
          eq(runs.status, "running"),
          eq(runs.claimedBy, "system")
        )
      );
  };

  /**
   * The run asked a person something: `running` moves to `waiting`. The
   * heartbeat and the event upload carry on, and the lease keeps running, so a
   * runtime that dies while waiting is still reaped. Returns false, and
   * changes nothing, for a run that is not `running`.
   */
  const markWaiting = async (
    principal: Principal,
    runId: string
  ): Promise<boolean> => {
    requireSystem(principal, "runs.wait");
    const run = await requireRun(principal, runId);
    if (run.scopeArtifactId) {
      await adapterFor(run);
    }
    const moved = await db
      .update(runs)
      .set({ status: "waiting" })
      .where(
        and(
          eq(runs.id, run.id),
          currentGuestRun(nowIso()),
          eq(runs.status, "running")
        )
      )
      .returning({ id: runs.id });
    if (moved.length === 0) {
      await requireCurrentGuest(run);
      return false;
    }
    await appendRunEvent(run, "run.waiting", agentActor(run));
    return true;
  };

  /**
   * The answer came: `waiting` moves back to `running` and the lease restarts
   * from now, since the runtime's last heartbeat may be old. The lease is the
   * agent's runtime's own (90 seconds for a machine, 10 minutes for a cloud or
   * managed run) unless `options.leaseMs` says otherwise. Returns false, and
   * changes nothing, for a run that is not `waiting`, such as a cancelled one.
   */
  const markRunning = async (
    principal: Principal,
    runId: string,
    options?: { leaseMs?: number }
  ): Promise<boolean> => {
    requireSystem(principal, "runs.resume");
    const run = await requireRun(principal, runId);
    const { agent } = await adapterFor(run);
    const runtimeLeaseMs =
      (agent && RUNTIME_LEASE_MS[agent.runtime]) ?? LEASE_MS;
    const moved = await db
      .update(runs)
      .set({
        leaseUntil: new Date(
          clock.now().getTime() + (options?.leaseMs ?? runtimeLeaseMs)
        ).toISOString(),
        status: "running",
      })
      .where(
        and(
          eq(runs.id, run.id),
          eq(runs.status, "waiting"),
          // A parked run has no process to resume.
          isNotNull(runs.leaseUntil),
          currentGuestRun(nowIso())
        )
      )
      .returning({ id: runs.id });
    if (moved.length === 0) {
      await requireCurrentGuest(run);
      return false;
    }
    await appendRunEvent(run, "run.resumed", agentActor(run));
    return true;
  };

  /** Deliver a closed request through the runtime owned by this run. */
  const resumeRequest = async (
    principal: Principal,
    runId: string,
    request: import("./requests.ts").RequestRecord
  ): Promise<void> => {
    requireSystem(principal, "runs.resume");
    const run = await requireRun(principal, runId);
    if (TERMINAL_STATUSES.includes(run.status)) {
      return;
    }
    const { adapter } = await adapterFor(run);
    await adapter?.resume?.(run, request, adapterDeps);
  };

  const markAfterToolCall = async (
    runId: string,
    batch: readonly { type: string }[]
  ): Promise<void> => {
    if (
      !(
        afterToolEvents &&
        batch.some(
          (event) => event.type === "tool.call" || event.type === "tool.result"
        )
      )
    ) {
      return;
    }
    try {
      await afterToolEvents(runId);
    } catch (error) {
      console.error(
        `Marking notes after tool events of run ${runId} failed: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  };

  const ingestRunEvents = async (
    principal: Principal,
    runId: string,
    batch: readonly RunEventInput[]
  ): Promise<{ lastSeq: number }> => {
    const parsed = runEventsSchema.parse(batch);
    const run = await requireRun(principal, runId);
    await authorizeRunWrite(principal, run, "runs.ingest");
    if (!LIVE.includes(run.status)) {
      throw new ServiceError("conflict", `Run is ${run.status}, not running`);
    }
    const [last] = await db
      .select({ seq: max(events.seq) })
      .from(events)
      .where(
        and(eq(events.runId, run.id), eq(events.workspaceId, run.workspaceId))
      );
    let lastSeq = last?.seq ?? 0;
    // A batch the daemon sent twice is stored once.
    const fresh = parsed
      .filter((event) => event.seq > lastSeq)
      .sort((a, b) => a.seq - b.seq);
    const masker = fresh.length > 0 ? await runMasker(run) : null;
    for (const event of fresh) {
      // biome-ignore lint/performance/noAwaitInLoops: events are stored in seq order
      await eventsService.append(
        {
          actor: agentActor(run),
          agentId: run.agentId,
          payload: masker ? masker.maskDeep(event.payload) : event.payload,
          runId: run.id,
          seq: event.seq,
          sessionId: run.sessionId,
          type: event.type,
          workspaceId: run.workspaceId,
        },
        run.scopeArtifactId
          ? () => {
              requireGuestsEnabled();
              return sql`exists (select 1 from ${runs} where ${runs.id} = ${run.id}
          and ${runs.workspaceId} = ${run.workspaceId} and ${currentGuestRun(nowIso())})`;
            }
          : undefined
      );
      lastSeq = event.seq;
    }
    await markAfterToolCall(run.id, fresh);
    if (
      fresh.some(
        (event) => event.type === "tool.result" && event.payload.ok === false
      )
    ) {
      await stopOnRepeat(run);
    }
    return { lastSeq };
  };

  /**
   * Records what a dry run would have done instead of doing it, as a
   * `run.dry_run_skipped` event. The summary is masked with the agent's
   * secrets, then cut to `DRY_RUN_SUMMARY_MAX` characters. It bypasses
   * `ingestRunEvents`, whose `seq` numbering belongs to `toRunEvents`. Only
   * the run itself, or the system, may write it, and only on a live dry run.
   */
  const recordDryRunSkip = async (
    principal: Principal,
    runId: string,
    skip: { summary: string; tool: string }
  ): Promise<void> => {
    const { summary, tool } = dryRunSkipSchema.parse(skip);
    const run = await requireRun(principal, runId);
    authorize(principal, "runs.dry_run_skip", {
      id: run.id,
      kind: RUN_KIND,
      workspaceId: run.workspaceId,
    });
    if (
      principal.kind !== "system" &&
      !(principal.kind === "run" && principal.runId === run.id)
    ) {
      throw new ForbiddenError("runs.dry_run_skip");
    }
    if (!run.dryRun) {
      throw new ServiceError("conflict", "Run is not a dry run");
    }
    if (!LIVE.includes(run.status)) {
      throw new ServiceError("conflict", `Run is ${run.status}, not running`);
    }
    const masker = await runMasker(run);
    await appendRunEvent(run, "run.dry_run_skipped", agentActor(run), {
      summary: (masker ? masker.mask(summary) : summary).slice(
        0,
        DRY_RUN_SUMMARY_MAX
      ),
      tool: masker ? masker.mask(tool) : tool,
    });
  };

  /**
   * Ends a run that repeats one failing call `REPEAT_STOP_AT` times in a row, as
   * counted over its recent tool events. A cloud run is stopped by its own
   * runner, which keeps its usage, so it is left alone here. The stop is
   * conditional on the run still running, so it is recorded once.
   */
  const stopOnRepeat = async (run: RunRecord): Promise<void> => {
    const { adapter } = await adapterFor(run);
    if (!adapter || adapter.kind === "cloud") {
      return;
    }
    const rows = await db
      .select({ payload: events.payload, type: events.type })
      .from(events)
      .where(
        and(
          eq(events.runId, run.id),
          eq(events.workspaceId, run.workspaceId),
          inArray(events.type, ["tool.call", "tool.result"])
        )
      )
      .orderBy(desc(events.seq))
      .limit(RECENT_TOOL_EVENTS);
    const streak = streakOf(toolOutcomes(rows.reverse()));
    if (!streak || streak.count < REPEAT_STOP_AT) {
      return;
    }
    const stop: RunStop = {
      count: streak.count,
      kind: "repeat",
      tool: streak.tool,
    };
    const line = stopMessage(stop);
    const stopped = await db
      .update(runs)
      .set({ error: line, finishedAt: nowIso(), status: "failed" })
      .where(
        and(
          eq(runs.id, run.id),
          currentGuestRun(nowIso()),
          eq(runs.status, "running")
        )
      )
      .returning({ id: runs.id });
    if (stopped.length === 0) {
      return;
    }
    await recordStop(run, stop, line);
    try {
      await adapter.cancel(db, run, adapterDeps);
    } catch (cancelError) {
      console.error(
        `Cancelling run ${run.id} after a repeat stop failed: ${cancelError instanceof Error ? cancelError.message : String(cancelError)}`
      );
    }
    await offerNextWaiting(run);
    await wakeEnded(run);
  };

  /**
   * The daemon is still working: the lease moves to 90 seconds from now, or
   * to `options.leaseMs` for a caller that is the system (a cloud run's object).
   * Refused with 409 unless the run is `running` or `waiting` with a lease: a parked run has none. The write is conditional, so
   * a run the reaper just interrupted stays interrupted.
   */
  const heartbeatRun = async (
    principal: Principal,
    runId: string,
    options?: { leaseMs?: number }
  ): Promise<void> => {
    if (options?.leaseMs !== undefined) {
      requireSystem(principal, "runs.heartbeat.lease");
    }
    const run = await requireRun(principal, runId);
    await authorizeRunWrite(principal, run, "runs.heartbeat");
    const extended = await db
      .update(runs)
      .set({
        // ISO 8601: the run token check compares lease_until as text.
        leaseUntil: new Date(
          clock.now().getTime() + (options?.leaseMs ?? LEASE_MS)
        ).toISOString(),
      })
      .where(
        and(
          eq(runs.id, run.id),
          currentGuestRun(nowIso()),
          inArray(runs.status, LIVE),
          // A parked run has no process, and a late heartbeat must not give it a lease.
          isNotNull(runs.leaseUntil)
        )
      )
      .returning({ id: runs.id });
    if (extended.length === 0) {
      await requireCurrentGuest(run);
      throw new ServiceError("conflict", `Run is ${run.status}, not running`);
    }
  };

  /** The daemon says the local process of an interrupted run has exited. */
  const recordProcessEnded = async (run: RunRecord) => {
    if (run.status !== "interrupted") {
      throw new ServiceError(
        "conflict",
        `Run is ${run.status}, not interrupted`
      );
    }
    const recorded = await db
      .update(runs)
      .set({ processEndedAt: nowIso() })
      .where(
        and(
          eq(runs.id, run.id),
          eq(runs.status, "interrupted"),
          isNull(runs.processEndedAt)
        )
      )
      .returning({ id: runs.id });
    // Accepted once: the first call records it, a repeat is refused.
    if (recorded.length === 0) {
      throw new ServiceError("conflict", "The process end is already recorded");
    }
  };

  /**
   * The claiming machine stopped a running run on its own (SIGTERM, a 1012
   * close). The process has already exited, so the run ends `interrupted` with
   * `process_ended_at` set, and Retry is offered at once.
   */
  const abortedCompletion = async (
    principal: Principal,
    run: RunRecord,
    usage?: Usage
  ) => {
    if (!LIVE.includes(run.status)) {
      await recordProcessEnded(run);
      return;
    }
    const now = nowIso();
    const moved = await db
      .update(runs)
      .set({
        error: "Aborted by the machine",
        finishedAt: now,
        processEndedAt: now,
        status: "interrupted",
        ...(usage ? { usage: JSON.stringify(usage) } : {}),
      })
      .where(
        and(
          eq(runs.id, run.id),
          currentGuestRun(nowIso()),
          inArray(runs.status, LIVE)
        )
      )
      .returning({ id: runs.id });
    if (moved.length === 0) {
      throw new ServiceError("conflict", "Run is no longer running");
    }
    await appendRunEvent(run, "run.interrupted", eventActor(principal));
    if (usage) {
      await enforceCap(run.agentId);
    }
    await wakeEnded(run);
  };

  const deliverReply = async (
    run: RunRecord,
    message: { fileIds: string[]; text: string }
  ) => {
    const gateway = gatewayByKind.get(run.reply.kind);
    if (!gateway) {
      throw new ServiceError(
        "invalid",
        `No gateway is registered for ${run.reply.kind} replies`
      );
    }
    await gateway.deliver(run.reply, message, {
      agentId: run.agentId,
      onBehalfOfUserId: run.onBehalfOfUserId,
      runId: run.id,
      sessionId: run.sessionId,
      workspaceId: run.workspaceId,
    });
  };

  /**
   * The Claude Code session id, valid only on the machine that ran it. The
   * write applies only while the run is still `running` or `waiting`. It goes
   * in the same atomic write as the run's own update (`completeRun`, `parkRun`).
   */
  const runtimeRefWrite = (
    principal: Principal,
    run: RunRecord,
    runtimeRef: string
  ): Statement =>
    db
      .update(sessions)
      .set({
        runtimeMachineId:
          principal.kind === "machine" ? principal.machineId : null,
        runtimeRef,
      })
      .where(
        and(
          eq(sessions.id, run.sessionId),
          eq(sessions.agentId, run.agentId),
          exists(
            db
              .select({ id: runs.id })
              .from(runs)
              .where(
                and(
                  eq(runs.id, run.id),
                  currentGuestRun(nowIso()),
                  inArray(runs.status, LIVE)
                )
              )
          )
        )
      );

  /** Records a safeguard stop: its event with the system actor, then `run.failed` with the line. */
  const recordStop = async (run: RunRecord, stop: RunStop, error: string) => {
    const event = stopEvent(stop);
    await appendRunEvent(
      run,
      event.type,
      eventActor(SYSTEM_PRINCIPAL),
      event.payload
    );
    await appendRunEvent(run, "run.failed", agentActor(run), { error });
  };

  /** Records a failed run: its safeguard stop first, when it has one, else `run.failed` alone. */
  const recordFailure = async (run: RunRecord, result: RunResultInput) => {
    if (result.stop) {
      await recordStop(run, result.stop, failureError(result));
      return;
    }
    await appendRunEvent(run, "run.failed", agentActor(run), {
      error: failureError(result),
    });
  };

  /** The run's own write, preceded by the session's runtime ref when the turn reported one. */
  const writeWithRuntimeRef = async (
    principal: Principal,
    run: RunRecord,
    runtimeRef: string | undefined,
    runWrite: Statement
  ): Promise<void> => {
    await atomic(
      runtimeRef
        ? [runtimeRefWrite(principal, run, runtimeRef), runWrite]
        : [runWrite]
    );
  };

  /** Whether the run opened a question, open or closed. */
  const askedQuestion = async (run: RunRecord): Promise<boolean> => {
    const [asked] = await db
      .select({ id: runRequests.id })
      .from(runRequests)
      .where(
        and(
          eq(runRequests.runId, run.id),
          eq(runRequests.workspaceId, run.workspaceId),
          eq(runRequests.kind, "question")
        )
      )
      .limit(1);
    return asked !== undefined;
  };

  type ParkedListener = (run: RunRecord) => Promise<void>;
  const parkedListeners: ParkedListener[] = [];

  /**
   * A turn that ended on a question the platform answers later does not finish
   * the run. The run stays `waiting`, without a lease, so the reaper leaves it
   * alone and neither its agent nor its session is held. The listeners then
   * find out whether every question has closed already. The session id is
   * stored now, because the follow-up resumes it.
   */
  const parkRun = async (
    principal: Principal,
    run: RunRecord,
    result: RunResultInput,
    fileIds: string[]
  ): Promise<void> => {
    const parkWrite = db
      .update(runs)
      .set({
        leaseUntil: null,
        resultText: result.text ?? null,
        status: "waiting",
        usage: result.usage ? JSON.stringify(result.usage) : null,
      })
      .where(
        and(
          eq(runs.id, run.id),
          currentGuestRun(nowIso()),
          inArray(runs.status, LIVE),
          isNotNull(runs.leaseUntil)
        )
      )
      .returning({ id: runs.id });
    // One write, and its rows say whether this call parked the run: only the
    // winner delivers and wakes anything. A losing duplicate repeats the same
    // session id, which does no harm.
    let won = false;
    await atomic(
      [
        ...(result.runtimeRef
          ? [runtimeRefWrite(principal, run, result.runtimeRef)]
          : []),
        parkWrite,
      ],
      (results) => {
        won =
          z.array(z.object({ id: z.string() })).parse(results.at(-1)).length >
          0;
      }
    );
    if (!won) {
      throw new ServiceError("conflict", "Run is no longer running");
    }
    // Built from what this call wrote, so an answer or a cancel that lands now
    // cannot make the winner fail.
    const parkedRun: RunRecord = {
      ...run,
      leaseUntil: null,
      resultText: result.text ?? null,
      status: "waiting",
      usage: result.usage ?? null,
    };
    if (run.status !== "waiting") {
      await appendRunEvent(run, "run.waiting", agentActor(run));
    }
    await enforceCap(run.agentId);
    // The turn's own words (what it asked) reach the requester now, as a finished turn's would.
    try {
      await deliverReply(run, { fileIds, text: result.text ?? "" });
    } catch (error) {
      console.error(
        `Delivering the reply of parked run ${run.id} failed:`,
        error
      );
    }
    for (const listener of parkedListeners) {
      try {
        // biome-ignore lint/performance/noAwaitInLoops: listeners run in order
        await listener(parkedRun);
      } catch (error) {
        console.error(`Continuing parked run ${run.id} failed:`, error);
      }
    }
  };

  /** Parks a machine's `done` turn that says it ended on a question the run really asked. False for any other completion. */
  const parkIfAsking = async (
    principal: Principal,
    run: RunRecord,
    result: RunResultInput,
    fileIds: string[]
  ): Promise<boolean> => {
    if (isParked(run)) {
      throw new ServiceError(
        "conflict",
        "Run is already waiting for an answer"
      );
    }
    const asking =
      result.status === "done" &&
      result.awaitingAnswer === true &&
      principal.kind === "machine" &&
      (await askedQuestion(run)) &&
      (await runDefersQuestions(db, run));
    if (asking) {
      await parkRun(principal, run, result, fileIds);
    }
    return asking;
  };

  /**
   * Ends a parked run once its questions have closed. Only one caller wins,
   * so the follow-up that carries the answers starts once. Returns the run for
   * the winner and null for everyone else.
   */
  const settleParkedRun = async (
    principal: Principal,
    runId: string
  ): Promise<RunRecord | null> => {
    requireSystem(principal, "runs.settleParked");
    const run = await requireRun(principal, runId);
    const settled = await db
      .update(runs)
      .set({ finishedAt: nowIso(), status: "done" })
      .where(
        and(
          eq(runs.id, run.id),
          eq(runs.status, "waiting"),
          isNull(runs.leaseUntil)
        )
      )
      .returning({ id: runs.id });
    if (settled.length === 0) {
      return null;
    }
    await appendRunEvent(run, "run.finished", agentActor(run));
    return await loadRun(db, run.id);
  };

  /** The run is over. Pause the agent, or the workspace, if its week has passed a cap. */
  const enforceCap = async (agentId: string): Promise<void> => {
    try {
      await spend?.enforceCap(agentId);
    } catch (error) {
      console.error("Spend cap check failed", agentId, error);
    }
  };

  /**
   * A runtime reports its cost after its run was cancelled or interrupted.
   * Only `usage` is written, so status, reply and events stay as they are.
   */
  const recordLateUsage = async (run: RunRecord, usage: Usage) => {
    await db
      .update(runs)
      .set({ usage: JSON.stringify(usage) })
      .where(
        and(
          eq(runs.id, run.id),
          inArray(runs.status, ["cancelled", "interrupted"])
        )
      );
    await enforceCap(run.agentId);
  };

  /**
   * Handles a completion that needs no live run: an `aborted` one, or a late
   * report with usage for a run that is already cancelled or interrupted.
   * Returns true when it handled the completion.
   */
  const completeEndedRun = async (
    principal: Principal,
    run: RunRecord,
    result: RunResult
  ): Promise<boolean> => {
    const ended = run.status === "cancelled" || run.status === "interrupted";
    if (ended && result.usage) {
      await recordLateUsage(run, result.usage);
    }
    if (result.status === "aborted") {
      await abortedCompletion(principal, run, result.usage);
      return true;
    }
    return ended && result.usage !== undefined;
  };

  const completeRun = async (
    principal: Principal,
    runId: string,
    rawResult: RunResult
  ): Promise<void> => {
    const run = await requireRun(principal, runId);
    await authorizeRunWrite(principal, run, "runs.complete");
    const result = maskResult(
      runResultSchema.parse(rawResult),
      await runMasker(run)
    );
    if (
      (await completeEndedRun(principal, run, result)) ||
      result.status === "aborted"
    ) {
      return;
    }
    if (!LIVE.includes(run.status)) {
      throw new ServiceError("conflict", `Run is ${run.status}, not running`);
    }
    const fileIds = [...new Set(result.fileIds ?? [])];
    await requireFiles(db, {
      fileIds,
      runId: run.id,
      workspaceId: run.workspaceId,
    });
    if (await parkIfAsking(principal, run, result, fileIds)) {
      return;
    }
    const failed = result.status === "failed";
    const error = failed ? failureError(result) : null;
    const finishedAt = nowIso();
    const runWrite = db
      .update(runs)
      .set({
        error,
        finishedAt,
        resultText: result.text ?? null,
        status: result.status,
        usage: result.usage ? JSON.stringify(result.usage) : null,
      })
      .where(
        and(
          eq(runs.id, run.id),
          currentGuestRun(nowIso()),
          inArray(runs.status, LIVE)
        )
      );
    // The session write goes first: it only applies while the run is live.
    await writeWithRuntimeRef(principal, run, result.runtimeRef, runWrite);
    const after = await loadRun(db, run.id);
    // Told apart from a concurrent completion with the same status by the
    // time this call wrote: only the call whose write applied sees its own.
    // Two calls within one millisecond still tie, because the table has no
    // per-call column to use as a nonce.
    if (after?.status !== result.status || after.finishedAt !== finishedAt) {
      throw new ServiceError("conflict", "Run is no longer running");
    }
    await enforceCap(run.agentId);
    if (failed) {
      await recordFailure(run, result);
      await offerNextWaiting(run);
      await wakeHandoffParent(after);
      return;
    }
    await appendRunEvent(run, "run.finished", agentActor(run));
    try {
      await deliverReply(run, { fileIds, text: result.text ?? "" });
    } finally {
      await offerNextWaiting(run);
      await wakeHandoffParent(after);
    }
  };

  const wakeEnded = async (run: RunRecord): Promise<void> => {
    const ended = await loadRun(db, run.id);
    if (ended) {
      await wakeHandoffParent(ended);
    }
  };

  /**
   * A finished hand-off to another agent leaves its files to the wake: they are
   * staged into the wake run's task folder, and their rows commit with the run,
   * so it can never start without them. A subagent shares its parent's
   * folders and needs no copy. A child in a private session hands its files
   * only to a parent session that is private to the same person.
   */
  const handoffFiles = async (
    child: RunRecord,
    parent: RunRecord,
    wakeRunId: string,
    sessionsOf: { child: WakeSession; parent: WakeSession }
  ): Promise<HandoffFiles | null> => {
    if (
      !(library?.read && library.stageWrite) ||
      childOutcome(child) !== "finished" ||
      child.agentId === parent.agentId ||
      !sharesPrivacy(sessionsOf.child, sessionsOf.parent)
    ) {
      return null;
    }
    const slugs = await db
      .select({ id: agentRows.id, slug: agentRows.slug })
      .from(agentRows)
      .where(inArray(agentRows.id, [child.agentId, parent.agentId]));
    const slugOf = (id: string) => slugs.find((row) => row.id === id)?.slug;
    const childSlug = slugOf(child.agentId);
    const parentSlug = slugOf(parent.agentId);
    if (!(childSlug && parentSlug)) {
      return null;
    }
    try {
      return await stageHandoffFiles(
        { db, library: { read: library.read, stageWrite: library.stageWrite } },
        {
          from: {
            folder: taskFolderPath(childSlug, child.id),
            principal: runPrincipalOf(child),
          },
          to: {
            folder: taskFolderPath(parentSlug, wakeRunId),
            principal: { ...runPrincipalOf(parent), runId: wakeRunId },
          },
        }
      );
    } catch (error) {
      console.error(`Copying the files of ${child.id} failed:`, error);
      return null;
    }
  };

  /**
   * Starts the wake with its staged files. Once the run is in, listeners hear
   * of the files. When it is not (refused, or another call won the request
   * id), the stored bytes are removed, and a refused start is tried once more
   * without files, so a failed copy never costs the parent its wake.
   */
  const startWithFiles = async (
    files: HandoffFiles | null,
    wake: { runId: string; workspaceId: string; principal: Principal },
    start: (files: HandoffFiles | null) => Promise<unknown>
  ): Promise<void> => {
    let failure: unknown = null;
    try {
      await start(files);
    } catch (error) {
      failure = error;
    }
    if (files && files.staged.length > 0) {
      if (await loadRun(db, wake.runId, wake.workspaceId)) {
        await library?.announce?.(wake.principal, files.copied);
      } else {
        await Promise.all(files.staged.map((staged) => staged.abandon()));
        if (failure) {
          await start(null);
          return;
        }
      }
    }
    if (failure) {
      throw failure;
    }
  };

  /** The parent a child that ended wakes, with both sessions, or null when it wakes none. */
  const wakeTarget = async (child: RunRecord) => {
    if (!child.parentRunId || child.dryRun || child.scopeArtifactId) {
      return null;
    }
    const parent = await loadRun(db, child.parentRunId, child.workspaceId);
    if (
      !parent ||
      parent.subagentLevel > 0 ||
      (child.subagentLevel === 0 && parent.agentId === child.agentId) ||
      (child.status === "cancelled" &&
        child.subagentLevel > 0 &&
        !ACTIVE.includes(parent.status)) ||
      (await resultRead(child))
    ) {
      return null;
    }
    const [parentSession, childSession] = await Promise.all(
      [parent.sessionId, child.sessionId].map(async (id) => {
        const [row] = await db
          .select({
            actorId: sessions.actorId,
            actorKind: sessions.actorKind,
            origin: sessions.origin,
            private: sessions.private,
          })
          .from(sessions)
          .where(eq(sessions.id, id))
          .limit(1);
        return row;
      })
    );
    if (
      !parentSession ||
      parentSession.origin === "artifact" ||
      childSession?.origin !== HANDOFF_ORIGIN
    ) {
      return null;
    }
    return { childSession, parent, parentSession };
  };

  /**
   * A hand-off or subagent child that ends, however it ends (finished,
   * failed, cancelled, interrupted or never claimed), wakes the run that
   * started it in that run's own session, whether the parent is live or has
   * ended. A live parent's wake queues behind it like any message to a busy
   * session. The wake's request id is per child, so a child wakes once. A run
   * an inbox post or a Q&A answer started has its own wake and loop guard, so
   * it wakes nothing here. A hand-off to the parent's own agent is that agent's
   * own wake and wakes nothing, which ends chains of wakes; a subagent is the
   * same agent by design and does wake. A parent that is itself a subagent is not woken: a wake started without
   * the subagent's scope would run with the agent's full access. A subagent the parent's own end
   * cancels does not wake the ended parent, however the parent ended. A
   * subagent whose end the parent already read through `subagent_status` or
   * `wait_subagents` (a `run.result_read` event) does not wake it either. The woken run is a child of
   * the parent, one level deeper, so a chain of wakes ends at `MAX_RUN_DEPTH`.
   * A refused start leaves the child's end as it was. A finished child's
   * files go to the wake first (`handoffFiles`).
   */
  const wakeHandoffParent = async (child: RunRecord): Promise<void> => {
    try {
      const target = await wakeTarget(child);
      if (!target) {
        return;
      }
      const { childSession, parent, parentSession } = target;
      const requestId = `${HANDOFF_WAKE_PREFIX}${child.id}`;
      // The child woke its parent already; a second copy would have no run.
      if (await loadRunByRequest(db, parent.workspaceId, requestId)) {
        return;
      }
      const runId = nextRunId(clock.now().getTime());
      const files = await handoffFiles(child, parent, runId, {
        child: childSession,
        parent: parentSession,
      });
      const wakePrincipal = { ...runPrincipalOf(parent), runId };
      await startWithFiles(
        files,
        { principal: wakePrincipal, runId, workspaceId: parent.workspaceId },
        (staged) =>
          startRun(
            runPrincipalOf(parent),
            {
              agentId: parent.agentId,
              input: {
                text: handoffWakeText(
                  {
                    error: child.error,
                    id: child.id,
                    inputText: child.inputText,
                    outcome: childOutcome(child),
                    resultText: child.resultText,
                    sessionId: child.sessionId,
                  },
                  staged
                ),
              },
              reply:
                parent.reply.kind === "a2a" ? { kind: "none" } : parent.reply,
              requestId,
              session: {
                origin:
                  parentSession.origin as StartRunInput["session"]["origin"],
              },
            },
            {
              alongside: () =>
                staged?.staged.flatMap((write) => write.statements) ?? [],
              runId,
              sessionId: parent.sessionId,
              wakesParent: true,
            }
          )
      );
    } catch (error) {
      if (!(error instanceof ServiceError || error instanceof ForbiddenError)) {
        console.error(`Waking the parent of ${child.id} failed:`, error);
      }
    }
  };

  /**
   * A person's reply in a thread an agent's hand-off started. `sessionId` is a
   * trusted option, so the session is checked here: the person must see it, and
   * it must be a sub-thread, because every other kind of thread has its own
   * place to reply.
   */
  const replyInSubThread = async (
    principal: Principal,
    raw: {
      input: { fileIds?: string[]; text: string };
      requestId?: string;
      sessionId: string;
    }
  ): Promise<StartResult> => {
    if (principal.kind !== "user") {
      throw new ForbiddenError(START_ACTION);
    }
    const [session] = await db
      .select()
      .from(sessions)
      .where(
        and(
          eq(sessions.id, raw.sessionId),
          await visibleSessions(db, principal)
        )
      )
      .limit(1);
    if (!session) {
      throw new ServiceError("not_found", "Session not found");
    }
    if (session.parentSessionId === null || session.origin === "artifact") {
      throw new ServiceError("invalid", "This thread has no sub-thread reply");
    }
    return await startRun(
      principal,
      {
        agentId: session.agentId,
        input: raw.input,
        requestId: raw.requestId,
        session: {
          origin: session.origin as StartRunInput["session"]["origin"],
        },
      },
      { sessionId: session.id }
    );
  };

  /**
   * Hands a message to `working` when it is a `running` top-level run, not a
   * dry run, for the same person as the sender, the message has no files, and
   * its runtime steers. True when the runtime took it. False leaves the
   * message to be queued as the next run.
   */
  const steerWorking = async (
    prepared: Prepared,
    working: RunRecord,
    message: { operationId: string; text: string }
  ): Promise<boolean> => {
    // Another person's message never runs under this run's delegation: in a
    // thread several people can see, it queues as their own run. The run may
    // be the person's own or a hand-off's (actor `agent`) working for them.
    const samePerson =
      prepared.subject.actor.kind === "user" &&
      working.onBehalfOfUserId !== null &&
      working.onBehalfOfUserId === prepared.subject.onBehalfOfUserId;
    const canSteer =
      samePerson &&
      working.status === "running" &&
      working.subagentLevel === 0 &&
      !working.dryRun &&
      prepared.fileIds.length === 0;
    return (
      canSteer && ((await prepared.adapter.steer?.(working, message)) ?? false)
    );
  };

  /** The running top-level run of a session, if one works now. */
  const runningRunOf = async (session: {
    id: string;
    workspaceId: string;
  }): Promise<RunRecord | null> => {
    const [row] = await db
      .select({ id: runs.id })
      .from(runs)
      .where(
        and(
          eq(runs.workspaceId, session.workspaceId),
          eq(runs.sessionId, session.id),
          eq(runs.status, "running"),
          eq(runs.subagentLevel, 0)
        )
      )
      .limit(1);
    return row ? await loadRun(db, row.id, session.workspaceId) : null;
  };

  /**
   * `StartRunOptions.steer`: the message goes into the session's running run
   * instead of starting a new one, when that run answers in the same place
   * and `steerWorking` takes it (same person, a runtime that steers). The `alongside`
   * writes land after the steer, so a retry with the same `operationId` (the
   * runtime's steer is idempotent on it) is refused by them, not steered
   * twice. Null in every other case, and the caller starts the run.
   */
  const steerSessionRun = async (
    prepared: Prepared,
    input: ParsedInput,
    options: StartRunOptions,
    steer: { operationId: string }
  ): Promise<StartResult | null> => {
    if (options.pendingFiles?.length) {
      return null;
    }
    const session = await knownSession(prepared, input, options);
    const working = session ? await runningRunOf(session) : null;
    if (
      !working ||
      // Both went through replyTargetSchema, so their keys are in one order.
      JSON.stringify(working.reply) !== JSON.stringify(input.reply) ||
      !(await steerWorking(prepared, working, {
        operationId: steer.operationId,
        text: input.input.text,
      }))
    ) {
      return null;
    }
    const writes =
      options.alongside?.({
        runId: working.id,
        sessionId: working.sessionId,
      }) ?? [];
    if (writes.length > 0) {
      await atomic(writes);
    }
    await appendRunEvent(working, "message.user", prepared.subject.actor, {
      fileIds: [],
      steered: true,
      text: input.input.text,
    });
    return {
      runId: working.id,
      sessionId: working.sessionId,
      status: working.status,
      steered: true,
    };
  };

  /**
   * A message a person sends while a run of the session works. A `running`
   * run on a runtime that can steer takes it into the work in progress, and it
   * is shown as a `message.user` event of that run. Steering is skipped for a
   * message with files and for a subagent or dry run, and a runtime that
   * refuses (or has no steer) leaves the message to be queued. Every other
   * message starts the session's next run, which waits for its turn.
   */
  const sendWhileWorking = async (
    principal: Principal,
    raw: {
      input: { fileIds?: string[]; text: string };
      requestId?: string;
      runId: string;
    }
  ): Promise<SendResult> => {
    if (principal.kind !== "user") {
      throw new ForbiddenError(START_ACTION);
    }
    const working = await requireRun(principal, raw.runId);
    await requireVisibleSession(principal, working);
    const session = await findSessionById(db, {
      agentId: working.agentId,
      id: working.sessionId,
      workspaceId: working.workspaceId,
    });
    if (!session) {
      throw new ServiceError("not_found", "Session not found");
    }
    // The sessions a person replies in from the thread: one the UI started, or a hand-off's sub-thread.
    if (
      session.origin === "artifact" ||
      (session.origin !== "ui" && session.parentSessionId === null)
    ) {
      throw new ServiceError("invalid", "This thread takes no replies here");
    }
    const input = startRunInputSchema.parse({
      agentId: working.agentId,
      input: raw.input,
      requestId: raw.requestId,
      session: { origin: session.origin },
    });
    const options = { sessionId: session.id };
    refuseReservedRequestId(input, {});
    const prepared = await prepareStart(principal, input, options);
    if (
      await steerWorking(prepared, working, {
        operationId: `steer-${raw.requestId ?? ulid()}`,
        text: input.input.text,
      })
    ) {
      // After the steer, so a refused one leaves no message beside the queued run.
      await appendRunEvent(working, "message.user", prepared.subject.actor, {
        fileIds: [],
        steered: true,
        text: input.input.text,
      });
      return {
        kind: "steered",
        runId: working.id,
        sessionId: working.sessionId,
      };
    }
    return {
      kind: "queued",
      ...(await finishStart(prepared, input, options)),
    };
  };

  /** Only same-agent subagent edges confer ownership; a hand-off ends the chain. */
  const reachesSubagentParent = async (
    target: RunRecord,
    parent: { id: string; agentId: string; workspaceId: string }
  ): Promise<boolean> => {
    let cursor: RunRecord | null = target;
    for (let hops = 0; hops < MAX_RUN_DEPTH && cursor?.parentRunId; hops += 1) {
      if (cursor.agentId !== parent.agentId || cursor.subagentLevel === 0) {
        return false;
      }
      if (cursor.parentRunId === parent.id) {
        return true;
      }
      // biome-ignore lint/performance/noAwaitInLoops: each parent id comes from the previous run
      cursor = await loadRun(db, cursor.parentRunId, parent.workspaceId);
    }
    return false;
  };

  /** Whether a run of the calling run's agent, in its workspace, started `run`. */
  const startedByAgent = async (
    run: RunRecord,
    principal: Extract<Principal, { kind: "run" }>
  ): Promise<boolean> => {
    if (!run.parentRunId) {
      return false;
    }
    const parent = await loadRun(db, run.parentRunId, principal.workspaceId);
    return parent?.agentId === principal.agentId;
  };

  const getRun = async (
    principal: Principal,
    runId: string
  ): Promise<RunSummary> => {
    const run = await requireRun(principal, runId);
    authorize(principal, READ_ACTION, {
      id: run.id,
      kind: RUN_KIND,
      workspaceId: run.workspaceId,
    });
    await requireVisibleSession(principal, run);
    // A run reads its own agent's runs and the hand-offs its agent started,
    // also from an earlier run: "what's the state?" arrives in a new run.
    if (
      principal.kind === "run" &&
      run.agentId !== principal.agentId &&
      run.parentRunId !== principal.runId &&
      run.subagentLevel === 0 &&
      !(await startedByAgent(run, principal))
    ) {
      throw new ServiceError("not_found", "Run not found");
    }
    if (
      principal.kind === "run" &&
      run.subagentLevel > 0 &&
      principal.runId !== run.id &&
      !(await reachesSubagentParent(run, {
        agentId: principal.agentId,
        id: principal.runId,
        workspaceId: principal.workspaceId,
      }))
    ) {
      throw new ServiceError("not_found", "Run not found");
    }
    const summary = toSummary(run);
    // A parent that polled its hand-off to the end has the answer already.
    await noteResultRead(principal, run, summary);
    return summary;
  };

  /**
   * Polls until the run is finished or `waitMs` has passed, then returns its
   * summary either way. A caller checks `status` to tell done from pending.
   */
  const waitForRun = async (
    principal: Principal,
    runId: string,
    waitMs: number
  ): Promise<RunSummary> => {
    const deadline =
      clock.now().getTime() + Math.min(Math.max(waitMs, 0), WAIT_MAX_MS);
    for (;;) {
      // biome-ignore lint/performance/noAwaitInLoops: polling is sequential by nature
      const summary = await getRun(principal, runId);
      const remaining = deadline - clock.now().getTime();
      if (TERMINAL_STATUSES.includes(summary.status) || remaining <= 0) {
        return summary;
      }
      await clock.sleep(Math.min(WAIT_POLL_MS, remaining));
    }
  };

  const cleanupAdapter = async (run: RunRecord) => {
    const agent = await findAgent(db, {
      id: run.agentId,
      workspaceId: run.workspaceId,
    });
    return agent
      ? (run.scopeArtifactId && guestAdapter) ||
          adapterByKind.get(run.dryRun ? "cloud" : agent.runtime)
      : undefined;
  };

  const cancelRun = async (
    principal: Principal,
    runId: string
  ): Promise<void> => {
    if (principal.kind === "run") {
      throw new ForbiddenError("runs.cancel");
    }
    const run = await requireRun(principal, runId);
    await requireVisibleSession(principal, run);
    authorize(principal, "runs.cancel", {
      id: run.id,
      kind: RUN_KIND,
      workspaceId: run.workspaceId,
    });
    await cancelOwnedRun(run, eventActor(principal));
  };

  const cancelOwnedRun = async (
    run: RunRecord,
    actor: Actor
  ): Promise<void> => {
    const cancelled = await db
      .update(runs)
      .set({ finishedAt: nowIso(), status: "cancelled" })
      .where(and(eq(runs.id, run.id), inArray(runs.status, ACTIVE)))
      .returning({ id: runs.id });
    if (cancelled.length === 0) {
      throw new ServiceError("conflict", `Run is already ${run.status}`);
    }
    await appendRunEvent(run, "run.cancelled", actor);
    const adapter = await cleanupAdapter(run);
    try {
      await adapter?.cancel(db, run, adapterDeps);
    } finally {
      try {
        await cancelSubagentTree(run);
      } catch (error) {
        console.error(`Cancelling subagents of ${run.id} failed:`, error);
      }
    }
    await offerNextWaiting(run);
    await wakeEnded(run);
  };

  /**
   * Counts a failed download and frees the run for the next try. The third
   * failure fails the run, with an event, and returns true; before that the
   * caller rethrows and a later attempt tries again.
   */
  const recordFailedDownload = async (run: RunRecord): Promise<boolean> => {
    const waiting = and(
      eq(runs.id, run.id),
      inArray(runs.status, STARTING),
      isNotNull(runs.pendingFiles)
    );
    const [counted] = await db
      .update(runs)
      .set({
        leaseUntil: null,
        pendingAttempts: sql`${runs.pendingAttempts} + 1`,
      })
      .where(waiting)
      .returning({ attempts: runs.pendingAttempts });
    if (!counted || counted.attempts < MAX_PENDING_ATTEMPTS) {
      return false;
    }
    const failed = await db
      .update(runs)
      .set({
        error: PENDING_FILES_ERROR,
        finishedAt: nowIso(),
        status: "failed",
      })
      .where(waiting)
      .returning({ id: runs.id });
    if (failed.length > 0) {
      await appendRunEvent(run, "run.failed", eventActor(SYSTEM_PRINCIPAL), {
        error: PENDING_FILES_ERROR,
      });
      await offerNextWaiting(run);
      await wakeEnded(run);
    }
    return true;
  };

  type DownloadOutcome = "downloaded" | "failed" | "skipped";

  /**
   * Takes the run's download lease, or says someone else holds it. The lease
   * rides on `lease_until`, which a queued run does not otherwise use.
   */
  const claimDownload = async (run: RunRecord): Promise<boolean> => {
    const now = nowIso();
    const claimed = await db
      .update(runs)
      .set({
        leaseUntil: new Date(
          clock.now().getTime() + DOWNLOAD_LEASE_MS
        ).toISOString(),
      })
      .where(
        and(
          eq(runs.id, run.id),
          inArray(runs.status, STARTING),
          isNotNull(runs.pendingFiles),
          or(isNull(runs.leaseUntil), lt(runs.leaseUntil, now))
        )
      )
      .returning({ id: runs.id });
    return claimed.length > 0;
  };

  /** Fetches a run's leftover Slack files through its reply gateway. */
  const downloadPendingFiles = async (
    run: RunRecord
  ): Promise<DownloadOutcome> => {
    const gateway = gatewayByKind.get(run.reply.kind);
    if (
      !(
        run.pendingFiles &&
        gateway?.downloadPendingFiles &&
        (await claimDownload(run))
      )
    ) {
      return "skipped";
    }
    let fileIds: string[];
    try {
      fileIds = await gateway.downloadPendingFiles(run.pendingFiles, {
        agentId: run.agentId,
        onBehalfOfUserId: run.onBehalfOfUserId,
        runId: run.id,
        workspaceId: run.workspaceId,
      });
    } catch (error) {
      if (await recordFailedDownload(run)) {
        return "failed";
      }
      throw error;
    }
    const stored = await db
      .update(runs)
      .set({
        inputFileIds: JSON.stringify([...run.inputFileIds, ...fileIds]),
        leaseUntil: null,
        pendingFiles: null,
      })
      .where(
        and(
          eq(runs.id, run.id),
          inArray(runs.status, STARTING),
          isNotNull(runs.pendingFiles)
        )
      )
      .returning({ id: runs.id });
    return stored.length > 0 ? "downloaded" : "skipped";
  };

  const offerRun = async (run: RunRecord): Promise<boolean> => {
    const { adapter, agent } = await adapterFor(run);
    if (!(agent && adapter)) {
      return false;
    }
    await adapter.dispatch(db, run, agent, adapterDeps);
    return true;
  };

  /**
   * At limit 1, today's offer: the oldest waiting run of the agent or the
   * session, and the oldest of the session. Its claim refuses the run while
   * another run of the agent still runs.
   */
  const offerQueueHeads = async (run: RunRecord): Promise<void> => {
    const oldest = (sessionOnly: boolean) =>
      db
        .select({ id: runs.id, pendingFiles: runs.pendingFiles })
        .from(runs)
        .where(
          and(
            sessionOnly
              ? eq(runs.sessionId, run.sessionId)
              : or(
                  eq(runs.agentId, run.agentId),
                  eq(runs.sessionId, run.sessionId)
                ),
            eq(runs.workspaceId, run.workspaceId),
            inArray(runs.status, STARTING)
          )
        )
        .orderBy(asc(runs.createdAt), asc(runs.id))
        .limit(1);
    const [agentQueue, sessionQueue] = await Promise.all([
      oldest(false),
      oldest(true),
    ]);
    const offered = new Set<string>();
    for (const next of [agentQueue[0], sessionQueue[0]]) {
      // A run still downloading holds its queue's order.
      if (!next || next.pendingFiles || offered.has(next.id)) {
        continue;
      }
      offered.add(next.id);
      try {
        // biome-ignore lint/performance/noAwaitInLoops: offer each queue head once
        const waiting = await loadRun(db, next.id);
        if (waiting) {
          await offerRun(waiting);
        }
      } catch (error) {
        console.error(`Offering run ${next.id} failed:`, error);
      }
    }
  };

  /**
   * Offers the agent's oldest waiting run as soon as one of its runs ends, for
   * a runtime that sets `offerNextOnEnd`. Its claim refuses the run while
   * another run of the agent still runs. The sweep is the backstop, so a
   * failure is logged and never thrown.
   */
  const offerNextWaiting = async (run: RunRecord): Promise<void> => {
    try {
      const { adapter } = await adapterFor(run);
      if (!adapter?.offerNextOnEnd) {
        return;
      }
      await ((await liveRunLimitOfAgent(run.agentId)) > 1
        ? offerParallel(run.agentId, run.workspaceId, {
            machine: adapter.kind === "machine",
            sessionId: run.sessionId,
          })
        : offerQueueHeads(run));
    } catch (error) {
      console.error(
        `Offering the next run of agent ${run.agentId} failed: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  };

  /**
   * Above limit 1: offers every run of the agent that the claim would take
   * now, which is the oldest startable runs up to the free slots, and the head
   * of `sessionId` when it can start. That head may be another agent's run in
   * an artifact session; its own agent's limit applies when it claims. A
   * machine agent uses the machine claim's rules. Each offer is logged on
   * failure and never thrown.
   */
  const offerParallel = async (
    agentId: string,
    workspaceId: string,
    { machine, sessionId }: { machine: boolean; sessionId?: string }
  ): Promise<void> => {
    const at = nowIso();
    const lane = await db
      .select({ id: runs.id })
      .from(runs)
      .where(
        and(
          eq(runs.agentId, agentId),
          eq(runs.workspaceId, workspaceId),
          machine ? machineParallelStartable(db) : parallelStartable(db, at)
        )
      )
      .orderBy(asc(runs.createdAt), asc(runs.id))
      .limit(MAX_LIVE_RUN_LIMIT + MAX_LIVE_SUBAGENTS);
    const head = sessionId
      ? await db
          .select({ id: runs.id })
          .from(runs)
          .where(
            and(
              eq(runs.sessionId, sessionId),
              eq(runs.workspaceId, workspaceId),
              machine
                ? machineStartable(db, runs, "head")
                : startable(db, runs, at, "head")
            )
          )
          .orderBy(asc(runs.createdAt), asc(runs.id))
          .limit(1)
      : [];
    const ids = new Set([...lane, ...head].map((row) => row.id));
    for (const id of ids) {
      try {
        // biome-ignore lint/performance/noAwaitInLoops: offer each run once, in order
        const waiting = await loadRun(db, id);
        if (waiting) {
          await offerRun(waiting);
        }
      } catch (error) {
        console.error(`Offering run ${id} failed:`, error);
      }
    }
  };

  /**
   * Offers the runs an agent can start now, after something freed its slots
   * without a run ending: its limit was raised or it was resumed. Above limit
   * 1 only; at 1 the sweep starts the next run, as before.
   */
  const refillAgent = async (
    principal: Principal,
    agentId: string
  ): Promise<void> => {
    requireSystem(principal, "runs.refill");
    const [agent] = await db
      .select({
        limit: effectiveLimitOf(sql`${agentId}`),
        runtime: agentRows.runtime,
        workspaceId: agentRows.workspaceId,
      })
      .from(agentRows)
      .where(eq(agentRows.id, agentId))
      .limit(1);
    if (
      !agent ||
      Number(agent.limit) <= 1 ||
      !adapterByKind.get(agent.runtime)?.offerNextOnEnd
    ) {
      return;
    }
    try {
      await offerParallel(agentId, agent.workspaceId, {
        machine: agent.runtime === "machine",
      });
    } catch (error) {
      console.error(`Refilling agent ${agentId} failed:`, error);
    }
  };

  /**
   * A download can land while a live run of the agent is ending, so the offer
   * above is refused and the run's own end offered before the files were in.
   * If the run is still waiting and the agent has no live run now, the claim
   * is free: offer the agent's next run again instead of leaving it to the
   * sweep.
   */
  const offerAgainIfFree = async (run: RunRecord): Promise<void> => {
    const limit = await liveRunLimitOfAgent(run.agentId);
    if (limit > 1 && (await adapterFor(run)).adapter?.kind === "machine") {
      // The machine offers select only what its claim would take, so they need no pre-check.
      const current = await loadRun(db, run.id);
      if (current && STARTING.includes(current.status)) {
        await offerNextWaiting(current);
      }
      return;
    }
    if (limit > 1) {
      // Above limit 1 the claim needs a free session and a free slot.
      const [sessionLive] = await db
        .select({ id: runs.id })
        .from(runs)
        .where(
          and(eq(runs.sessionId, run.sessionId), inArray(runs.status, LIVE))
        )
        .limit(1);
      const current = await loadRun(db, run.id);
      if (
        !sessionLive &&
        (await liveLaneCount(run.agentId)) < limit &&
        current &&
        STARTING.includes(current.status)
      ) {
        await offerNextWaiting(current);
      }
      return;
    }
    const [live] = await db
      .select({ id: runs.id })
      .from(runs)
      .where(
        and(
          or(eq(runs.agentId, run.agentId), eq(runs.sessionId, run.sessionId)),
          inArray(runs.status, LIVE)
        )
      )
      .limit(1);
    const current = await loadRun(db, run.id);
    if (!live && current && STARTING.includes(current.status)) {
      await offerNextWaiting(current);
    }
  };

  /**
   * Tells the run's runtime that the reaper or the sweep ended the run, for a
   * runtime that has an `abandon`. A failure is logged and never thrown, so one
   * run cannot stop the job that is ending the others.
   */
  const abandonEnded = async (run: RunRecord): Promise<void> => {
    try {
      const adapter = await cleanupAdapter(run);
      await adapter?.abandon?.(run);
    } catch (error) {
      console.error(
        `Stopping the runtime of run ${run.id} failed: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  };

  /**
   * Offers one queued run to its agent's runtime, for the job a caller
   * defers until after it has answered (the sweep does it for a job that did
   * not run). A run still waiting on files is left alone.
   */
  const offerQueuedRun = async (
    principal: Principal,
    runId: string
  ): Promise<void> => {
    requireSystem(principal, "runs.offer");
    const run = await loadRun(db, runId);
    if (run && STARTING.includes(run.status) && !run.pendingFiles) {
      await offerRun(run);
    }
  };

  /**
   * How many runs a waiting run is behind, for the Slack "queued" note: the
   * agent's live runs plus its older waiting ones, in the run's lane. Null when
   * the run is live, has ended, or has a free slot and a free session, so it
   * starts without waiting on another run.
   */
  const queuedAhead = async (
    principal: Principal,
    runId: string
  ): Promise<number | null> => {
    requireSystem(principal, "runs.offer");
    const run = await loadRun(db, runId);
    if (!(run && STARTING.includes(run.status))) {
      return null;
    }
    const [busy, limit, [sessionLive], [olderWaiting]] = await Promise.all([
      liveLaneCount(run.agentId),
      liveRunLimitOfAgent(run.agentId),
      db
        .select({ id: runs.id })
        .from(runs)
        .where(
          and(eq(runs.sessionId, run.sessionId), inArray(runs.status, LIVE))
        )
        .limit(1),
      db
        .select({ n: sql<number>`count(*)` })
        .from(runs)
        .where(
          and(
            inLane(db, runs, sql`${run.agentId}`),
            inArray(runs.status, STARTING),
            or(
              lt(runs.createdAt, run.createdAt),
              and(eq(runs.createdAt, run.createdAt), lt(runs.id, run.id))
            )
          )
        ),
    ]);
    if (busy < limit && !sessionLive) {
      return null;
    }
    return Math.max(busy + Number(olderWaiting?.n ?? 0), 1);
  };

  /**
   * Fetches the pending files of one run and offers it, for the Slack route's
   * `waitUntil` job (the sweep does the same for a job that did not finish).
   * A failed attempt throws; the third one fails the run and returns
   * "failed".
   */
  const fetchPendingFiles = async (
    principal: Principal,
    runId: string
  ): Promise<DownloadOutcome> => {
    requireSystem(principal, "runs.fetch_pending");
    const run = await loadRun(db, runId);
    if (!(run?.pendingFiles && STARTING.includes(run.status))) {
      return "skipped";
    }
    const outcome = await downloadPendingFiles(run);
    if (outcome === "downloaded") {
      const fetched = await loadRun(db, runId);
      if (fetched && STARTING.includes(fetched.status)) {
        await offerRun(fetched);
        await offerAgainIfFree(fetched);
      }
    }
    return outcome;
  };

  interface SweepResult {
    downloaded: string[];
    failed: { message: string; runId: string }[];
    offered: string[];
  }

  /** One stale run: fetch its files, then offer it again if it is claimable. */
  const sweepRun = async (row: RunRow, result: SweepResult) => {
    let run = toRecord(row);
    if (run.pendingFiles) {
      const outcome = await downloadPendingFiles(run);
      if (outcome === "failed") {
        result.failed.push({ message: PENDING_FILES_ERROR, runId: run.id });
        return;
      }
      if (outcome === "downloaded") {
        result.downloaded.push(run.id);
        run = (await loadRun(db, run.id)) ?? run;
      }
    }
    if (run.pendingFiles) {
      // Still downloading, so the run cannot be claimed yet.
      return;
    }
    if (await offerRun(run)) {
      result.offered.push(run.id);
    }
  };

  /**
   * Fails every run that nobody claimed within `UNCLAIMED_EXPIRY_MS`. A run
   * queued behind a `running` or `waiting` run of its agent is spared, and
   * the hour restarts when that run ends, so the agent gets the chance to
   * take it. The write is conditional on the starting statuses, so a claim
   * that wins is kept.
   */
  const expireUnclaimedRuns = async (
    expiryCutoff: string,
    result: SweepResult
  ) => {
    const busy = alias(runs, "busy");
    const sessionBusy = alias(runs, "session_busy");
    const laneEnded = alias(runs, "lane_ended");
    const limit = effectiveLimitOf(runs.agentId);
    const expired = await db
      .select()
      .from(runs)
      .where(
        and(
          inArray(runs.status, STARTING),
          lt(runs.createdAt, expiryCutoff),
          // Above limit 1 a run is spared while its session is busy, while
          // the agent's slots are all taken, or while its session or lane
          // ended a run in the window. A free slot with no recent end means
          // nobody is taking the run.
          or(
            and(
              sql`${limit} > 1`,
              notExists(
                db
                  .select({ id: sessionBusy.id })
                  .from(sessionBusy)
                  .where(
                    and(
                      eq(sessionBusy.sessionId, runs.sessionId),
                      isNotNull(sessionBusy.startedAt),
                      or(
                        inArray(sessionBusy.status, LIVE),
                        gte(sessionBusy.finishedAt, expiryCutoff)
                      )
                    )
                  )
              ),
              sql`${liveInLane(db, runs.agentId)} < ${limit}`,
              notExists(
                db
                  .select({ id: laneEnded.id })
                  .from(laneEnded)
                  .where(
                    and(
                      inLane(db, laneEnded, runs.agentId),
                      isNotNull(laneEnded.startedAt),
                      gte(laneEnded.finishedAt, expiryCutoff)
                    )
                  )
              )
            ),
            and(
              sql`${limit} <= 1`,
              notExists(
                db
                  .select({ id: busy.id })
                  .from(busy)
                  .where(
                    and(
                      or(
                        eq(busy.agentId, runs.agentId),
                        eq(busy.sessionId, runs.sessionId)
                      ),
                      isNotNull(busy.startedAt),
                      or(
                        inArray(busy.status, LIVE),
                        gte(busy.finishedAt, expiryCutoff)
                      )
                    )
                  )
              )
            )
          )
        )
      )
      .orderBy(asc(runs.createdAt), asc(runs.id))
      .limit(SWEEP_BATCH);
    for (const row of expired) {
      try {
        // biome-ignore lint/performance/noAwaitInLoops: compare-and-set per run, so a claim that wins is respected
        const moved = await db
          .update(runs)
          .set({
            error: NEVER_CLAIMED_ERROR,
            finishedAt: nowIso(),
            status: "failed",
          })
          .where(and(eq(runs.id, row.id), inArray(runs.status, STARTING)))
          .returning({ id: runs.id });
        if (moved.length > 0) {
          await appendRunEvent(
            toRecord(row),
            "run.failed",
            eventActor(SYSTEM_PRINCIPAL),
            { error: NEVER_CLAIMED_ERROR }
          );
          await abandonEnded(toRecord(row));
          await offerNextWaiting(toRecord(row));
          await wakeEnded(toRecord(row));
          result.failed.push({ message: NEVER_CLAIMED_ERROR, runId: row.id });
        }
      } catch (error) {
        result.failed.push({
          message: error instanceof Error ? error.message : String(error),
          runId: row.id,
        });
      }
    }
  };

  /**
   * The minute tick's queue job: fails every run nobody claimed within an
   * hour, then offers again every younger run that has sat `queued` or
   * `offered` for over 60 seconds, after fetching its leftover files. An
   * offer is idempotent because the claim is a conditional write. It looks at
   * the least recently swept runs first, so runs it cannot move on do not hold
   * the window.
   */
  const sweepQueuedRuns = async (principal: Principal) => {
    requireSystem(principal, "runs.sweep");
    const nowMs = clock.now().getTime();
    const cutoff = new Date(nowMs - STALE_QUEUE_MS).toISOString();
    const expiryCutoff = new Date(nowMs - UNCLAIMED_EXPIRY_MS).toISOString();
    const result: SweepResult = { downloaded: [], failed: [], offered: [] };
    await expireUnclaimedRuns(expiryCutoff, result);
    const stale = await db
      .select()
      .from(runs)
      .where(
        and(
          inArray(runs.status, STARTING),
          lt(runs.createdAt, cutoff),
          gte(runs.createdAt, expiryCutoff)
        )
      )
      .orderBy(
        asc(sql`coalesce(${runs.sweptAt}, ${runs.createdAt})`),
        asc(runs.id)
      )
      .limit(SWEEP_BATCH);
    for (const row of stale) {
      try {
        // biome-ignore lint/performance/noAwaitInLoops: one update per row, since D1 caps bound parameters at 100
        await db
          .update(runs)
          .set({ sweptAt: nowIso() })
          .where(and(eq(runs.id, row.id), inArray(runs.status, STARTING)));
        await sweepRun(row, result);
      } catch (error) {
        result.failed.push({
          message: error instanceof Error ? error.message : String(error),
          runId: row.id,
        });
      }
    }
    return result;
  };

  /**
   * The minute tick's lease job. A run whose lease passed becomes
   * `interrupted` and stays there: a lost heartbeat does not prove the
   * process stopped, so the run is never queued again.
   */
  const reapExpiredLeases = async (principal: Principal) => {
    requireSystem(principal, "runs.reap");
    const now = nowIso();
    const expired = await db
      .select()
      .from(runs)
      .where(and(inArray(runs.status, LIVE), lt(runs.leaseUntil, now)))
      .limit(SWEEP_BATCH);
    const interrupted: string[] = [];
    for (const row of expired) {
      // biome-ignore lint/performance/noAwaitInLoops: compare-and-set per run, so a heartbeat that wins is respected
      const moved = await db
        .update(runs)
        .set({
          error: LEASE_EXPIRED_ERROR,
          finishedAt: now,
          status: "interrupted",
        })
        .where(
          and(
            eq(runs.id, row.id),
            inArray(runs.status, LIVE),
            lt(runs.leaseUntil, now)
          )
        )
        .returning({ id: runs.id });
      if (moved.length > 0) {
        await appendRunEvent(
          toRecord(row),
          "run.interrupted",
          eventActor(principal)
        );
        await abandonEnded(toRecord(row));
        await offerNextWaiting(toRecord(row));
        await wakeEnded(toRecord(row));
        interrupted.push(row.id);
      }
    }
    return { interrupted };
  };

  const authorizeScopedRun = async (principal: Principal, runId: string) => {
    const run = await requireRun(principal, runId);
    if (
      principal.kind === "run" &&
      (principal.runId !== run.id || principal.agentId !== run.agentId)
    ) {
      throw guestUnavailable();
    }
    authorize(principal, READ_ACTION, {
      id: run.id,
      kind: RUN_KIND,
      workspaceId: run.workspaceId,
    });
    if (run.scopeArtifactId) {
      await adapterFor(run);
    }
  };

  const guestContext = async (principal: Principal, runId: string) => {
    requireSystem(principal, "runs.guestContext");
    await authorizeScopedRun(principal, runId);
    const run = await loadRun(db, runId);
    if (!run?.scopeArtifactId) {
      throw guestUnavailable();
    }
    const rows = (
      await eventsService.transcript(
        SYSTEM_PRINCIPAL,
        run.workspaceId,
        run.sessionId
      )
    )
      .filter((event) =>
        ["message.user", "message.assistant"].includes(event.type)
      )
      .slice(-32);
    const messages = await Promise.all(
      rows.map(async (event) => ({
        actor: event.actor,
        payload: await eventsService.readPayload(SYSTEM_PRINCIPAL, event),
        type: event.type,
      }))
    );
    await authorizeScopedRun(principal, runId);
    return JSON.stringify(messages).slice(-160_000);
  };

  const guestExecution = async (principal: Principal, runId: string) => {
    requireSystem(principal, "runs.guestExecution");
    const run = await loadRun(db, runId);
    if (!run?.scopeArtifactId || run.actor.kind !== "guest") {
      throw guestUnavailable();
    }
    if (!TERMINAL_STATUSES.includes(run.status)) {
      await authorizeScopedRun(principal, runId);
    }
    const agent = await findAgent(db, {
      id: run.agentId,
      workspaceId: run.workspaceId,
    });
    if (!agent) {
      throw guestUnavailable();
    }
    return { model: agent.model, name: agent.name, run };
  };

  const subagentCaller = async (principal: Principal, write = false) => {
    if (principal.kind !== "run") {
      throw new ForbiddenError("runs.subagents");
    }
    const parent = await requireRun(principal, principal.runId);
    authorize(principal, READ_ACTION, {
      id: parent.id,
      kind: RUN_KIND,
      workspaceId: parent.workspaceId,
    });
    if (parent.agentId !== principal.agentId || parent.scopeArtifactId) {
      throw new ForbiddenError("runs.subagents");
    }
    const agent = await findAgent(db, {
      id: parent.agentId,
      workspaceId: parent.workspaceId,
    });
    if (
      !(agent && LIVE.includes(parent.status)) ||
      (write && !agent.subagents)
    ) {
      throw new ForbiddenError("runs.subagents");
    }
    return { agent, parent };
  };

  const subagentUnavailable = async (
    agent: Awaited<ReturnType<typeof subagentCaller>>["agent"]
  ): Promise<string | undefined> => {
    if (
      agent.computerMachineId ||
      (agent.runtime === "cloud" &&
        cloudEnvironmentOf(agent.runtimeConfig) === "linux-vm")
    ) {
      return "Agents with a computer cannot start subagents yet, because they share one computer.";
    }
    if (agent.runtime === "machine") {
      const [machine] = await db
        .select({ capabilities: machines.capabilities })
        .from(machines)
        .where(
          and(
            eq(machines.id, agent.machineId ?? ""),
            eq(machines.workspaceId, agent.workspaceId)
          )
        )
        .limit(1);
      const features: unknown = machine
        ? JSON.parse(machine.capabilities).features
        : undefined;
      if (
        !hasDaemonFeature(
          Array.isArray(features)
            ? features
                .filter(
                  (feature): feature is string => typeof feature === "string"
                )
                .join(",")
            : undefined,
          FEATURE_PARALLEL_SUBAGENTS
        )
      ) {
        return "Update the agentum client on this machine to use subagents.";
      }
    }
  };

  const requireSubagentStart = async (principal: Principal) => {
    const caller = await subagentCaller(principal, true);
    const unavailable = await subagentUnavailable(caller.agent);
    if (unavailable) {
      throw new ServiceError("invalid", unavailable);
    }
    return caller;
  };

  const subagentLevelOf = async (run: RunRecord): Promise<number> => {
    let level = run.subagentLevel;
    let cursor = run;
    while (cursor.parentRunId) {
      // biome-ignore lint/performance/noAwaitInLoops: the bounded chain is traversed sequentially
      const parent = await loadRun(db, cursor.parentRunId, run.workspaceId);
      if (
        !parent ||
        cursor.subagentLevel === 0 ||
        parent.agentId !== run.agentId
      ) {
        break;
      }
      level = Math.max(level, parent.subagentLevel);
      cursor = parent;
    }
    return level;
  };

  const subagentTools = async (principal: Principal) => {
    if (principal.kind !== "run") {
      return;
    }
    try {
      const { parent, agent } = await subagentCaller(principal);
      if (await subagentUnavailable(agent)) {
        return;
      }
      if (!agent.subagents) {
        const [child] = await db
          .select({ id: runs.id })
          .from(runs)
          .where(
            and(
              eq(runs.parentRunId, parent.id),
              eq(runs.agentId, parent.agentId),
              sql`${runs.subagentLevel} > 0`
            )
          )
          .limit(1);
        return child ? { message: false, start: false } : undefined;
      }
      return {
        start:
          (await subagentLevelOf(parent)) < 2 && parent.depth < MAX_RUN_DEPTH,
      };
    } catch (error) {
      if (error instanceof ForbiddenError) {
        return;
      }
      throw error;
    }
  };

  const ownSubagent = async (principal: Principal, id: string) => {
    const { parent } = await subagentCaller(principal);
    const target = await loadRun(db, id, parent.workspaceId);
    if (target && (await reachesSubagentParent(target, parent))) {
      return target;
    }
    throw new ServiceError("not_found", "Subagent not found");
  };

  const startSubagent = async (
    principal: Principal,
    raw: {
      task: string;
      model: string;
      connectors?: string[];
      secrets?: string[];
      tools?: string[];
      requestId?: string;
    }
  ): Promise<RunSummary> => {
    const input = z
      .strictObject({
        connectors: z.array(z.string().min(1)).max(200).optional(),
        model: z.string().min(1).max(100),
        requestId: z.string().min(1).max(200).optional(),
        secrets: z.array(z.string().min(1)).max(200).optional(),
        task: z.string().min(1).max(100_000),
        tools: z.array(z.string().min(1)).max(500).optional(),
      })
      .parse(raw);
    const { parent, agent } = await requireSubagentStart(principal);
    const level = await subagentLevelOf(parent);
    if (level >= 2) {
      throw new ServiceError(
        "invalid",
        "Subagents can nest only two levels deep"
      );
    }
    if (input.requestId) {
      const existing = await loadRunByRequest(
        db,
        parent.workspaceId,
        input.requestId
      );
      if (existing) {
        if (
          existing.parentRunId !== parent.id ||
          existing.subagentLevel === 0 ||
          existing.agentId !== agent.id
        ) {
          throw new ServiceError(
            "conflict",
            "That requestId is already used by another request"
          );
        }
        return toSummary(existing);
      }
    }
    assertModelForRuntime(agent.runtime, input.model);
    const accessScope = await validateSubagentAccess(db, parent, input);
    const [parentSession] = await db
      .select({ origin: sessions.origin, private: sessions.private })
      .from(sessions)
      .where(
        and(
          eq(sessions.id, parent.sessionId),
          eq(sessions.workspaceId, parent.workspaceId)
        )
      )
      .limit(1);
    const started = await startRun(
      principal,
      {
        agentId: agent.id,
        input: { text: input.task },
        requestId: input.requestId,
        session: {
          origin: "mcp",
          private:
            parentSession?.private === true || parentSession?.origin === "ui",
        },
      },
      {
        subagent: {
          accessScope,
          level: level + 1,
          model: input.model,
        },
      }
    );
    return getRun(principal, started.runId);
  };

  /** Whether the parent already read how this subagent ended. */
  const resultRead = async (child: RunRecord): Promise<boolean> => {
    const [read] = await db
      .select({ id: events.id })
      .from(events)
      .where(
        and(
          eq(events.runId, child.id),
          eq(events.workspaceId, child.workspaceId),
          eq(events.type, "run.result_read")
        )
      )
      .limit(1);
    return read !== undefined;
  };

  /**
   * A parent saw how its subagent or hand-off ended, so the child's wake would
   * only repeat it. Records the read, which stops a wake not yet started, and
   * cancels a wake that is still waiting behind the parent. Only the direct
   * parent counts: it is the run a wake goes to.
   */
  const noteResultRead = async (
    principal: Principal,
    child: RunRecord,
    summary: RunSummary
  ): Promise<void> => {
    if (
      principal.kind !== "run" ||
      child.parentRunId !== principal.runId ||
      !TERMINAL_STATUSES.includes(summary.status)
    ) {
      return;
    }
    const reader: Actor = { id: principal.runId, kind: "run" };
    if (!(await resultRead(child))) {
      await appendRunEvent(child, "run.result_read", reader);
    }
    const [wake] = await db
      .select()
      .from(runs)
      .where(
        and(
          eq(runs.workspaceId, child.workspaceId),
          eq(runs.requestId, `${HANDOFF_WAKE_PREFIX}${child.id}`),
          inArray(runs.status, STARTING)
        )
      )
      .limit(1);
    if (wake) {
      try {
        await cancelOwnedRun(toRecord(wake), reader);
      } catch (error) {
        // The wake started meanwhile; it runs as before.
        if (!(error instanceof ServiceError && error.code === "conflict")) {
          throw error;
        }
      }
    }
  };

  /** A subagent's summary for its parent, with a long result or error cut. */
  const forParent = (summary: RunSummary): RunSummary => ({
    ...summary,
    error:
      summary.error === null
        ? null
        : cutResultText(summary.error, readSessionHint(summary.sessionId)),
    resultText:
      summary.resultText === null
        ? null
        : cutResultText(summary.resultText, readSessionHint(summary.sessionId)),
  });

  const subagentStatus = async (
    principal: Principal,
    id: string,
    waitMs = 0
  ) => {
    await ownSubagent(principal, id);
    // getRun notes the read, which skips the child's wake.
    const summary = await waitForRun(principal, id, waitMs);
    return forParent(summary);
  };

  /**
   * Waits until every listed subagent has ended or `waitMs` has passed, then
   * returns each one's summary in the order asked. Every id must be one of the
   * caller's own subagents, checked before any waiting.
   */
  const waitSubagents = async (
    principal: Principal,
    ids: string[],
    waitMs = 0
  ): Promise<RunSummary[]> => {
    const unique = [...new Set(ids)];
    if (unique.length === 0 || unique.length > MAX_LIVE_SUBAGENTS) {
      throw new ServiceError(
        "invalid",
        `Wait on 1 to ${MAX_LIVE_SUBAGENTS} subagents at a time`
      );
    }
    const children: RunRecord[] = [];
    let workspaceId = "";
    for (const id of unique) {
      // biome-ignore lint/performance/noAwaitInLoops: every id is checked before any waiting
      const child = await ownSubagent(principal, id);
      children.push(child);
      ({ workspaceId } = child);
    }
    const deadline =
      clock.now().getTime() + Math.min(Math.max(waitMs, 0), WAIT_MAX_MS);
    // One query per poll: a Worker invocation has a bounded number of them.
    for (;;) {
      // biome-ignore lint/performance/noAwaitInLoops: polling is sequential by nature
      const statuses = await db
        .select({ status: runs.status })
        .from(runs)
        .where(
          and(inArray(runs.id, unique), eq(runs.workspaceId, workspaceId))
        );
      const remaining = deadline - clock.now().getTime();
      if (
        remaining <= 0 ||
        statuses.every((row) => TERMINAL_STATUSES.includes(row.status))
      ) {
        break;
      }
      await clock.sleep(Math.min(WAIT_POLL_MS, remaining));
    }
    const summaries: RunSummary[] = [];
    for (const child of children) {
      // biome-ignore lint/performance/noAwaitInLoops: each read is authorized and noted in turn
      const summary = await getRun(principal, child.id);
      summaries.push(forParent(summary));
    }
    return summaries;
  };

  const messageSubagent = async (
    principal: Principal,
    id: string,
    text: string
  ) => {
    const run = await ownSubagent(principal, id);
    const { parent } = await requireSubagentStart(principal);
    const level = await subagentLevelOf(parent);
    if (level >= 2) {
      throw new ServiceError(
        "invalid",
        "Subagents can nest only two levels deep"
      );
    }
    const agent = await findAgent(db, {
      id: run.agentId,
      workspaceId: run.workspaceId,
    });
    if (!agent) {
      throw new ServiceError("not_found", "Agent not found");
    }
    assertModelForRuntime(agent.runtime, run.model ?? agent.model);
    const accessScope = await validateSubagentAccess(
      db,
      parent,
      run.accessScope ?? {}
    );
    const started = await startRun(
      principal,
      {
        agentId: run.agentId,
        input: { text },
        session: { origin: "mcp" },
      },
      {
        sessionId: run.sessionId,
        subagent: {
          accessScope,
          level: Math.max(level + 1, run.subagentLevel),
          model: run.model ?? agent.model,
        },
      }
    );
    return getRun(principal, started.runId);
  };

  const cancelSubagentTree = async (parent: RunRecord): Promise<void> => {
    const children = await db
      .select()
      .from(runs)
      .where(
        and(
          eq(runs.parentRunId, parent.id),
          eq(runs.agentId, parent.agentId),
          sql`${runs.subagentLevel} > 0`
        )
      );
    for (const row of children) {
      const child = toRecord(row);
      if (child.subagentLevel > 0 && ACTIVE.includes(child.status)) {
        try {
          // biome-ignore lint/performance/noAwaitInLoops: cancellation follows the bounded run tree
          await cancelRun(SYSTEM_PRINCIPAL, child.id);
        } catch (error) {
          if (!(error instanceof ServiceError && error.code === "conflict")) {
            console.error(`Cancelling subagent ${child.id} failed:`, error);
          }
          // A child that finished during cancellation still has its descendants checked.
          await cancelSubagentTree(child);
        }
      } else {
        await cancelSubagentTree(child);
      }
    }
  };

  const stopSubagent = async (principal: Principal, id: string) => {
    const run = await ownSubagent(principal, id);
    await cancelOwnedRun(
      run,
      principal.kind === "run"
        ? { id: principal.runId, kind: "run" }
        : eventActor(principal)
    );
  };

  const listSubagents = async (principal: Principal) => {
    const { parent, agent } = await subagentCaller(principal);
    const rows = await db
      .select()
      .from(runs)
      .where(sql`${runs.id} in (
        with recursive owned(id, hops) as (
          select id, 0 from runs where id = ${parent.id} and workspace_id = ${parent.workspaceId}
          union all
          select child.id, owned.hops + 1 from runs child indexed by runs_parent_idx
            join owned on child.parent_run_id = owned.id
            where child.workspace_id = ${parent.workspaceId} and child.agent_id = ${parent.agentId}
              and child.subagent_level > 0 and owned.hops < ${MAX_RUN_DEPTH}
        ) select id from owned where hops > 0
      )`)
      .orderBy(asc(runs.createdAt), asc(runs.id));
    return rows.map((row) => {
      const run = toRecord(row);
      return {
        ...toSummary(run),
        model: run.model ?? agent.model,
        summary: (run.resultText ?? run.inputText)
          .replace(/\s+/g, " ")
          .slice(0, 200),
      };
    });
  };

  return {
    authorizeScopedRun,
    cancelRun,
    claimRun,
    claimRunForMachine,
    completeRun,
    fetchPendingFiles,
    getRun,
    guestContext,
    guestExecution,
    guestReadiness: async (grant: GuestGrant, agentId: string) => {
      await guestReadiness(grant, agentId);
    },
    heartbeatRun,
    ingestRunEvents,
    listSubagents,
    markRunning,
    markWaiting,
    messageSubagent,
    offerQueuedRun,
    /**
     * Lets the composition root react to each run event after it is written,
     * such as the Slack status. A listener runs inside the request that wrote
     * the event, so it must be quick; one that throws is logged and does not
     * fail the write.
     */
    onEvent: eventsService.onAppend,
    /** Registers a listener for a run that parked on a question, once it is parked. */
    onParked: (listener: ParkedListener) => {
      parkedListeners.push(listener);
    },
    queuedAhead,
    reapExpiredLeases,
    recordDryRunSkip,
    refillAgent,
    releaseRun,
    replyInSubThread,
    resumeRequest,
    sendWhileWorking,
    settleParkedRun,
    startForGuest,
    startRun,
    startSubagent,
    stopSubagent,
    subagentStatus,
    subagentTools,
    sweepQueuedRuns,
    waitForRun,
    waitSubagents,
  };
};

export type RunsService = ReturnType<typeof createRunsService>;
