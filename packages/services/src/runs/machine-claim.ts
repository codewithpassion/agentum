import type { Database } from "@repo/db";
import { agents } from "@repo/db/schema/agents";
import { runs } from "@repo/db/schema/runs";
import { sessions } from "@repo/db/schema/sessions";
import { runtimeConfigForRun, taskFolderPath } from "@repo/db/shared";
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
} from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { agentPrompt } from "../agent-prompt.ts";
import { findAgent } from "../agents.ts";
import { authorize, ForbiddenError } from "../authz.ts";
import { buildMcpServers } from "../connectors/mcp-servers.ts";
import { ServiceError } from "../errors.ts";
import { agentGrants } from "../library/access.ts";
import { librarySyncScope } from "../library/sync-paths.ts";
import type { LibraryService } from "../library.ts";
import {
  libraryMemoryReader,
  type MemoryFileReader,
} from "../memory/prompt.ts";
import {
  libraryTeamMemoryReader,
  type TeamMemoryReader,
} from "../memory/team.ts";
import { askKeysOf } from "../requests/ask-keys.ts";
import type { RunTokenClaims } from "../run-tokens.ts";
import { secretsGuidance } from "../secrets/guidance.ts";
import { RELAY_TOKEN_ENV } from "../secrets/relay.ts";
import type { SecretsService } from "../secrets.ts";
import { leadRoomOf } from "../teams/room-run.ts";
import type { Principal } from "../workspaces.ts";
import { machineParallelStartable } from "./claim-eligibility.ts";
import { requireOrdinaryMachineRun } from "./guest-scope.ts";
import { buildLaunchContext } from "./launch-context.ts";
import { notHeldByPause } from "./pause-hold.ts";
import { peerRootOf } from "./peer-root.ts";
import { findSessionById, loadRun } from "./queries.ts";
import { withHistory } from "./replay.ts";
import type { MachineClaim, RunRecord } from "./types.ts";

const CLAIM_ACTION = "runs.claim";
const STARTING: RunRecord["status"][] = ["queued", "offered"];

export interface MachineClaimDeps {
  /** Appends `run.started` once the claim has won. */
  announceStarted: (run: RunRecord) => Promise<void>;
  db: Database;
  /** Lease length in milliseconds. */
  leaseMs: number;
  /**
   * Lists the conflict copies the claim hands over. Without it, the claim names no library paths.
   * With `read` too, the claim puts the agent's memory notes into its instructions.
   */
  library?: Pick<LibraryService, "pendingConflicts"> &
    Partial<Pick<LibraryService, "read">>;
  now: () => Date;
  /** The agent's granted secrets. Without it, no secret reaches the machine. */
  secrets?: Pick<SecretsService, "announceDelivery" | "resolveForAgent">;
  /** Mints the run token. The claim is the only caller. */
  signToken: (claims: RunTokenClaims) => Promise<string>;
}

/** Reads the agent's memory files, when the daemon's library can read files. */
const memoryReaderFor = (
  library: MachineClaimDeps["library"],
  run: RunRecord,
  slug: string
): MemoryFileReader | undefined =>
  library?.read
    ? libraryMemoryReader({ read: library.read }, run, slug)
    : undefined;

/** Reads the team memory files of the run's teams, when the daemon's library can read files. */
const teamMemoryReaderFor = (
  library: MachineClaimDeps["library"],
  run: RunRecord
): TeamMemoryReader | undefined =>
  library?.read
    ? libraryTeamMemoryReader({ read: library.read }, run)
    : undefined;

/** The library part of a claim, for a daemon that syncs the library. */
const claimLibrary = async (
  deps: MachineClaimDeps,
  run: { agentId: string; id: string; workspaceId: string },
  agent: { id: string; slug: string },
  options: { libraryForDaemon?: boolean; libraryLiveForDaemon?: boolean }
): Promise<MachineClaim["library"]> => {
  const live = options.libraryLiveForDaemon === true;
  if (!(deps.library && (options.libraryForDaemon === true || live))) {
    return;
  }
  const roots = librarySyncScope(
    agent.slug,
    await agentGrants(deps.db, run.workspaceId, agent.id)
  );
  const paths = roots.map((root) => root.path);
  return {
    conflicts: await deps.library.pendingConflicts(
      {
        agentId: run.agentId,
        kind: "run",
        runId: run.id,
        workspaceId: run.workspaceId,
      },
      paths
    ),
    paths,
    ...(live ? { roots, taskFolder: taskFolderPath(agent.slug, run.id) } : {}),
  };
};

/**
 * A machine claims a run. Everything the seam 3 predicate says is one
 * conditional write: the run is `queued` or `offered`, has no pending files,
 * belongs to an agent on this machine, that agent has no `running` run, and
 * no older run of the same agent is still waiting. Two claimers racing see
 * one winner, because a single UPDATE is atomic. The token is signed before
 * the write, so a signing failure leaves the run untouched.
 */
const assertCurrentApprovalProtocol = async (
  db: Database,
  run: RunRecord,
  supported?: boolean
) => {
  const [session] = await db
    .select({ origin: sessions.origin })
    .from(sessions)
    .where(eq(sessions.id, run.sessionId))
    .limit(1);
  const untrusted =
    session?.origin === "artifact" || (await peerRootOf(db, run)) !== null;
  if (untrusted && !supported) {
    throw new ForbiddenError("runs.currentApprovalsRequired");
  }
};
/** A lead's room run must not start on a daemon that would ignore `teamRoom` and give it every tool. */
const assertTeamRoomProtocol = async (
  db: Database,
  run: RunRecord,
  supported?: boolean
) => {
  if (!supported && (await leadRoomOf(db, run)) !== null) {
    throw new ForbiddenError("runs.teamRoomRequired");
  }
};
export const claimForMachine = async (
  deps: MachineClaimDeps,
  principal: Principal,
  runId: string,
  options: {
    libraryForDaemon?: boolean;
    libraryLiveForDaemon?: boolean;
    currentApprovalsForDaemon?: boolean;
    requestsForDaemon?: boolean;
    questionsLaterForDaemon?: boolean;
    teamRoomForDaemon?: boolean;
    /** The claim's header named `parallel-runs`. */
    parallelRunsForDaemon?: boolean;
    platformUrl: string;
  }
): Promise<MachineClaim> => {
  if (principal.kind !== "machine") {
    throw new ForbiddenError(CLAIM_ACTION);
  }
  const { db } = deps;
  const run = await loadRun(db, runId, principal.workspaceId);
  if (!run) {
    throw new ServiceError("not_found", "Run not found");
  }
  // The ordinary daemon claim carries secrets, connectors and library tools.
  // A scoped daemon protocol must be integrated before guest claims can use it.
  requireOrdinaryMachineRun(run);
  authorize(principal, CLAIM_ACTION, {
    id: run.id,
    kind: "run",
    workspaceId: run.workspaceId,
  });
  const agent = await findAgent(db, {
    id: run.agentId,
    workspaceId: run.workspaceId,
  });
  if (agent?.machineId !== principal.machineId) {
    throw new ForbiddenError(CLAIM_ACTION);
  }

  await assertCurrentApprovalProtocol(
    db,
    run,
    supportsCurrentApprovals(options)
  );
  await assertTeamRoomProtocol(db, run, options.teamRoomForDaemon);
  const now = deps.now();
  const runToken = await deps.signToken({
    agentId: run.agentId,
    issuedAt: now.getTime(),
    runId: run.id,
    workspaceId: run.workspaceId,
  });
  // Resolved before the claim write, like the token: a secret that cannot be
  // read leaves the run untouched.
  const granted = await deps.secrets?.resolveForAgent(
    run.workspaceId,
    agent.id,
    run.id
  );

  // The library folders the daemon copies, and the conflict copies waiting in
  // them. Read before the claim write, like the token and the secrets.
  const library = await claimLibrary(deps, run, agent, options);

  const toolRules =
    options.requestsForDaemon === true
      ? await askKeysOf(db, { id: agent.id, workspaceId: run.workspaceId })
      : undefined;
  const claimed = await db
    .update(runs)
    .set({
      claimedBy: principal.machineId,
      // ISO 8601, because the run token check compares it as text.
      leaseUntil: new Date(now.getTime() + deps.leaseMs).toISOString(),
      startedAt: now.toISOString(),
      status: "running",
    })
    .where(
      and(
        eq(runs.id, run.id),
        eq(runs.workspaceId, run.workspaceId),
        inArray(runs.status, STARTING),
        isNull(runs.pendingFiles),
        notHeldByPause(db),
        exists(
          db
            .select({ id: agents.id })
            .from(agents)
            .where(
              and(
                eq(agents.id, runs.agentId),
                eq(agents.machineId, principal.machineId)
              )
            )
        ),
        laneOf(db, options.parallelRunsForDaemon, agent.liveRunLimit)
      )
    )
    .returning({ id: runs.id });
  if (claimed.length === 0) {
    throw new ServiceError("conflict", "Run cannot be claimed");
  }

  const [claimedRun, session] = await Promise.all([
    loadRun(db, run.id),
    findSessionById(db, {
      agentId: run.agentId,
      id: run.sessionId,
      workspaceId: run.workspaceId,
    }),
  ]);
  if (!(claimedRun && session)) {
    throw new ServiceError("not_found", "Run not found");
  }
  await deps.announceStarted(claimedRun);

  const env: Record<string, string> = { ...granted?.env };
  if (granted && granted.proxy.length > 0) {
    // The relay authenticates a call with the run's own token.
    env[RELAY_TOKEN_ENV] = runToken;
  }
  const context = await buildLaunchContext(db, claimedRun, agent, {
    readMemoryFile: memoryReaderFor(deps.library, claimedRun, agent.slug),
    readTeamMemoryFile: teamMemoryReaderFor(deps.library, claimedRun),
  });
  const guidance = granted
    ? secretsGuidance({
        base: options.platformUrl,
        env: Object.keys(granted.env),
        proxy: granted.proxy,
        surface: "machine",
      })
    : "";
  if (granted) {
    try {
      await deps.secrets?.announceDelivery(
        {
          agentId: claimedRun.agentId,
          runId: claimedRun.id,
          workspaceId: claimedRun.workspaceId,
        },
        {
          env: Object.keys(granted.env),
          proxy: granted.proxy,
          surface: "machine",
        }
      );
    } catch (error) {
      // The claim is committed: a log that failed must not fail the daemon's call.
      console.error(
        `Recording the secrets delivery for run ${claimedRun.id} failed: ${error instanceof Error ? error.name : "unknown error"}`
      );
    }
  }

  return {
    agent: {
      id: agent.id,
      model: context.model,
      name: agent.name,
      runtimeConfig: runtimeConfigForRun(
        agent.runtimeConfig,
        claimedRun.subagentLevel
      ),
      slug: agent.slug,
    },
    ...(Object.keys(env).length > 0 ? { env } : {}),
    inputFileIds: claimedRun.inputFileIds,
    instructions: [
      agentPrompt(agent, context.handoffNames, {
        artifacts: true,
        memory: context.memory,
        multiPerson: context.multiPerson,
      }),
      guidance,
      context.slack,
    ]
      .filter((part) => part !== "")
      .join("\n\n"),
    ...(library ? { library } : {}),
    mcpServers: buildMcpServers({
      connectors: context.connectors,
      platformUrl: options.platformUrl,
      runToken,
    }),
    run: {
      ...subagentClaim(claimedRun.subagentLevel),
      agentId: claimedRun.agentId,
      id: claimedRun.id,
      inputText: withHistory(context.history, claimedRun.inputText),
      sessionId: claimedRun.sessionId,
      workspaceId: claimedRun.workspaceId,
    },
    runToken,
    ...currentApprovalClaim(options.currentApprovalsForDaemon),
    ...questionsLaterClaim(options),
    ...teamRoomClaim(context.teamRoom),
    ...daemonRules(toolRules),
    session: {
      id: session.id,
      runtimeMachineId:
        session.agentId === run.agentId ? session.runtimeMachineId : null,
      runtimeRef: session.agentId === run.agentId ? session.runtimeRef : null,
    },
  };
};

/**
 * The claim's lane rule. Several runs at once only for a daemon that says so
 * in this claim and whose hello said so too: the stored limit and capability
 * are read again inside the UPDATE (`effectiveLimitOf`).
 */
const laneOf = (
  db: Database,
  parallelRunsForDaemon: boolean | undefined,
  liveRunLimit: number
) =>
  parallelRunsForDaemon === true && liveRunLimit > 1
    ? machineParallelStartable(db)
    : serialMachineLane(db);

/**
 * Today's machine lane, unchanged: no live run of the agent's top level or of
 * the session, and no older queued or offered run in either. The claim uses
 * it at limit 1 and for a daemon that does not run several runs at once.
 */
const serialMachineLane = (db: Database) => {
  const sibling = alias(runs, "sibling");
  const older = alias(runs, "older");
  return and(
    notExists(
      db
        .select({ id: sibling.id })
        .from(sibling)
        .where(
          and(
            or(
              and(
                eq(sibling.agentId, runs.agentId),
                eq(sibling.subagentLevel, 0),
                eq(runs.subagentLevel, 0)
              ),
              eq(sibling.sessionId, runs.sessionId)
            ),
            // A run parked on a question has no process, so it holds neither lane.
            or(
              eq(sibling.status, "running"),
              and(eq(sibling.status, "waiting"), isNotNull(sibling.leaseUntil))
            )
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
                eq(older.subagentLevel, 0),
                eq(runs.subagentLevel, 0)
              ),
              eq(older.sessionId, runs.sessionId)
            ),
            inArray(older.status, STARTING),
            notHeldByPause(db, older),
            or(
              lt(older.createdAt, runs.createdAt),
              and(eq(older.createdAt, runs.createdAt), lt(older.id, runs.id))
            )
          )
        )
    )
  );
};

const daemonRules = (toolRules: string[] | undefined) =>
  toolRules ? { toolRules } : {};

const currentApprovalClaim = (supported?: boolean) =>
  supported ? { currentApprovals: true as const } : {};

/** Only a daemon that raises requests and names the feature may end a turn on a question. */
const questionsLaterClaim = (options: {
  questionsLaterForDaemon?: boolean;
  requestsForDaemon?: boolean;
}) =>
  options.questionsLaterForDaemon === true && options.requestsForDaemon === true
    ? { questionsLater: true as const }
    : {};

/** Only a lead's run in its team room, so every other claim has no `teamRoom` key. */
const teamRoomClaim = (teamRoom: boolean) =>
  teamRoom ? { teamRoom: true as const } : {};

const supportsCurrentApprovals = (options: {
  currentApprovalsForDaemon?: boolean;
  requestsForDaemon?: boolean;
}) =>
  options.currentApprovalsForDaemon === true &&
  options.requestsForDaemon === true;

const subagentClaim = (level: number) =>
  level > 0 ? { subagentLevel: level } : {};
