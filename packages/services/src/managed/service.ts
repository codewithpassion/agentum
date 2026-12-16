/**
 * The Managed Agents runtime behind `ManagedRuntime.dispatch`. A `ManagedPoller`
 * (one Durable Object per run, woken by an alarm) calls `step` until it says
 * stop. A step is idempotent and driven by D1:
 *
 * 1. claim the run (`queued`/`offered` -> `running`), unless another run of its
 *    session is still running, because one Anthropic session takes one turn
 *    at a time;
 * 2. send the input: register or sync the Anthropic agent when its model,
 *    instructions or MCP servers changed, make a session with its own vault
 *    holding the session token, or send into the session that is already
 *    there;
 * 3. read the session's events, store the messages and tool calls as run
 *    events, move the lease, and when the session goes idle, complete the run.
 *
 * The session token (`ag_ses_`, see run-tokens.ts) is how a managed agent
 * reaches `/mcp` and the connector proxy: the MCP servers are fixed on the
 * Anthropic agent, so the credential rides per session in a vault.
 */
import type { Database } from "@repo/db";
import type { Atomic } from "@repo/db/atomic";
import { agents } from "@repo/db/schema/agents";
import { machines } from "@repo/db/schema/machines";
import {
  managedAgents,
  managedRuns,
  managedSessions,
} from "@repo/db/schema/managed";
import { runRequests } from "@repo/db/schema/requests";
import { runs } from "@repo/db/schema/runs";
import { sessions as artifactSessions } from "@repo/db/schema/sessions";
import {
  CHOICES_MAX,
  type EffortLevel,
  effortOf,
  type RequestKind,
  runtimeConfigForRun,
  taskFolderPath,
} from "@repo/db/shared";
import {
  computerInstructions,
  workspaceInstructions,
} from "@repo/protocol/attachments";
import {
  BROWSER_HELD_TOOLS,
  BROWSER_MODE_KEY,
  BROWSER_TOOLS,
  browserAllowsTakeover,
  browserEnabled,
  TAKEOVER_TARGET_KINDS,
} from "@repo/protocol/browser";
import type { GateDecision } from "@repo/protocol/browser-gate";
import {
  base64Length,
  checkImage,
  oversizeReason,
  toBase64,
} from "@repo/protocol/images";
import {
  ASK_USER_TOOL,
  toolKey as canonicalToolKey,
  outcomeText,
  REQUEST_TAKEOVER_TOOL,
} from "@repo/protocol/requests";
import { PLATFORM_KEY } from "@repo/protocol/server-keys";
import {
  and,
  asc,
  eq,
  inArray,
  isNull,
  lt,
  notExists,
  or,
  sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { agentPrompt } from "../agent-prompt.ts";
import { type AgentRecord, findAgent } from "../agents.ts";
import type { BrowserGate } from "../browser/gate.ts";
import { mcpServerUrls } from "../connectors/mcp-servers.ts";
import { hashToken } from "../crypto.ts";
import { isServiceError } from "../errors.ts";
import type { Payload } from "../events/payload.ts";
import type { EventsService } from "../events.ts";
import { agentHomePath, ensureAgentHome } from "../library/home.ts";
import { resolveLibraryPath } from "../library/path.ts";
import type { LibraryService } from "../library.ts";
import { notDetachedApproval } from "../mail/approval.ts";
import {
  libraryMemoryReader,
  memorySection,
  type PromptMemory,
} from "../memory/prompt.ts";
import { libraryTeamMemoryReader } from "../memory/team.ts";
import { askKeysOf as askKeysOfAgent } from "../requests/ask-keys.ts";
import { outcomeOf } from "../requests/records.ts";
import type { RequestsService } from "../requests.ts";
import { importRunTokenKey, signSessionToken } from "../run-tokens.ts";
import { buildLaunchContext } from "../runs/launch-context.ts";
import { notHeldByPause } from "../runs/pause-hold.ts";
import { loadRun } from "../runs/queries.ts";
import { withHistory } from "../runs/replay.ts";
import type { Clock, RunRecord, Usage } from "../runs/types.ts";
import type { RunsService } from "../runs.ts";
import { secretsGuidance } from "../secrets/guidance.ts";
import { RELAY_TOKEN_ENV } from "../secrets/relay.ts";
import type { SecretsService } from "../secrets.ts";
import { type Principal, SYSTEM_PRINCIPAL } from "../workspaces.ts";
import { modelFor } from "./config.ts";
import {
  type EventCursor,
  isAbnormalStop,
  reduceEvents,
  type SessionEvent,
} from "./events.ts";
import {
  DESKTOP_SCREENSHOT_TOOL,
  type IdCache,
  LIBRARY_VIEW_IMAGE_TOOL,
  type ManagedGateway,
  type McpServerRef,
  type PolledEvents,
  type SkillRef,
} from "./gateway.ts";
import { type ManagedKeysService, NO_KEY_MESSAGE } from "./keys.ts";
import {
  LIBRARY_SKILL_NAME,
  LIBRARY_TOKEN_ENV,
  libraryTransferGuidance,
  SANDBOX_LIBRARY_PATH,
  withLibraryTransferSkill,
} from "./library-transfer.ts";
import { finalReply, toRunEvents } from "./run-events.ts";
import {
  createSkillsSync,
  MAX_SKILLS,
  type SkillsSource,
  skillsGuidance,
} from "./skills-sync.ts";
import {
  type DesktopScreenshot,
  MANAGED_CLAIMER,
  MANAGED_LEASE_MS,
  type ManagedPollerPort,
  type ManagedStepResult,
} from "./types.ts";
import { managedRunUsage } from "./usage.ts";

/** How often a running run's session is read. */
export const POLL_MS = 2000;
/** How often a run that waits for a person is read. Nothing happens in the session until an answer is sent. */
export const WAITING_POLL_MS = 15_000;
/** The wait before trying a run that must wait for its session's previous run. */
export const BUSY_RETRY_MS = 5000;
/** Polls that fail in a row before the run fails. */
export const FAILURE_LIMIT = 5;
const MAX_BACKOFF_MS = 30_000;
/** A run still going after this long is stopped. */
export const RUN_MAX_MS = 60 * 60_000;
/** A session is not reused after this long, so its token does not live for ever. */
export const SESSION_MAX_AGE_MS = 7 * 24 * 60 * 60_000;
/** Anthropic holds 20 credentials per vault: the platform server and the connectors. */
export const MAX_SERVERS = 20;
const PAGE_SIZE = 500;

const NO_BASE_URL_ERROR =
  "PUBLIC_BASE_URL is not set, so the managed agent has no address to reach the platform at.";
const LOOPBACK_ERROR =
  "PUBLIC_BASE_URL points at this machine, which Anthropic cannot reach. Run a tunnel (cloudflared tunnel --config /dev/null --url http://localhost:<port>) and set PUBLIC_BASE_URL to its address.";
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "0.0.0.0"]);

/** An address only this machine can reach. Anthropic refuses to register one. */
const isLoopback = (url: string): boolean => {
  try {
    const { hostname } = new URL(url);
    return LOOPBACK_HOSTS.has(hostname) || hostname.endsWith(".localhost");
  } catch {
    return false;
  }
};

const STARTING: RunRecord["status"][] = ["queued", "offered"];
const DONE: ManagedStepResult = { next: null };

export interface ManagedServiceOptions {
  atomic: Atomic;
  /** The server's pre-call gate: decides a blocked call, and opens the approval, tab grant or takeover it needs. */
  browserGate: Pick<BrowserGate, "evaluate">;
  clock: Clock;
  db: Database;
  /**
   * A screenshot of the machine's desktop, for the `desktop_screenshot` tool.
   * Without it the tool answers that screenshots are unavailable. `run` names
   * the desktop lease's holder, so runs take turns on the desktop.
   */
  desktopScreenshot?: (
    machineId: string,
    run: { agentId: string; runId: string }
  ) => Promise<DesktopScreenshot>;
  events: EventsService;
  /** The gateway on one workspace's key. Tests give a fake. */
  gatewayFor: (key: { apiKey: string; environment: IdCache }) => ManagedGateway;
  keys: Pick<ManagedKeysService, "rememberEnvironment" | "resolve">;
  /** The workspace library. A run's agent keeps its home folder there. */
  library: Pick<LibraryService, "mkdir" | "stat"> &
    Partial<Pick<LibraryService, "read">>;
  /**
   * The helper script (`library.js`) that moves files between the sandbox
   * disk and the library. With it, each session gets a library token in its
   * vault and each agent a built-in skill that carries the script.
   */
  libraryTransfer?: { helper: string };
  poller: ManagedPollerPort;
  /** `PUBLIC_BASE_URL`: where the Anthropic agent reaches `/mcp` and the proxy. */
  publicBaseUrl?: string;
  /** Opens the question an `ask_user` call asks. */
  requests: Pick<RequestsService, "open">;
  /** What the runs service lends. Lazy where the two services depend on each other. */
  runs: Pick<
    RunsService,
    "completeRun" | "heartbeatRun" | "ingestRunEvents" | "offerQueuedRun"
  >;
  /** `RUN_TOKEN_KEY`. Signs the session tokens. */
  runTokenKey?: string;
  /** The secrets an agent is granted: env values go into the sandbox, proxy secrets go through the relay. */
  secrets?: Pick<SecretsService, "announceDelivery" | "resolveForAgent">;
  /** The skills a run's agent has, as the central store resolves them for that run. */
  skills: (run: RunRecord) => SkillsSource;
}

/**
 * A library path as the model may write it: `/library/agents/...`,
 * `/workspace/library/agents/...` or `agents/...`, all the same file. A path
 * that names no library file comes back empty.
 */
export const libraryPathOf = (raw: string): string => {
  try {
    return resolveLibraryPath(raw.trim());
  } catch {
    return "";
  }
};

/** What went wrong, without anything the API might have echoed back. */
const describeError = (error: unknown): string => {
  if (isServiceError(error)) {
    return error.message;
  }
  const status = (error as { status?: unknown } | null)?.status;
  if (typeof status === "number") {
    return `Anthropic answered ${status}`;
  }
  return error instanceof Error ? error.name : "unknown error";
};

const budgetMessage = "The session reached its spend limit";

const stopMessage = (stopReason: string | null, errors: string[]): string => {
  const base =
    stopReason === "budget_reached"
      ? budgetMessage
      : `The session stopped before it finished (${stopReason ?? "unknown"})`;
  return errors.length > 0 ? `${base}: ${errors.join("; ")}` : base;
};

/**
 * The line that tells a managed run where its files go. With the transfer
 * skill the agent saves them in its `/library` copy and pushes them, the one
 * way a file on its disk reaches the library. Without it (an agent at the
 * skill limit) the folder is reached with the library tools only.
 */
export const taskFolderNote = (
  slug: string,
  runId: string,
  transfer: boolean
): string => {
  const folder = taskFolderPath(slug, runId);
  return transfer
    ? `[Your task folder is ${folder}. Save files for the user in ${SANDBOX_LIBRARY_PATH}/${folder}/, then run the ${LIBRARY_SKILL_NAME} push with ${folder}. Files left only on your disk are not attached and are lost when the session ends. Everything pushed there shows in the task's Files panel.]`
    : `[Save files for the user in ${folder}. It is a folder in the workspace library, reached with the library tools, not on your disk. Everything there shows in the task's Files panel.]`;
};

/** What became of a blocked call: answered at once, a request opened for a person, or nobody can answer it. */
type CallOutcome = "answered" | "opened" | "refused";

/** The computer an agent drives, as far as the managed runtime cares. */
interface AgentComputer {
  /** The machine reports a desktop. */
  desktop: boolean;
  machineId: string;
}

const hasDesktop = (computer: AgentComputer | null) =>
  computer?.desktop === true;

/**
 * The tools follow the computer, and a running session keeps its tools, so a
 * new or lost computer, or a changed desktop, retires the session. An agent
 * with no computer adds nothing, so its fingerprint stays what it was.
 */
const computerFingerprint = (computer: AgentComputer | null) =>
  computer ? { computer } : {};

/**
 * The takeover tool's part of the fingerprint, for an agent that has it: its
 * schema can change, and an agent with no computer gains it with the browser.
 */
const takeoverFingerprint = (
  computer: AgentComputer | null,
  takeover: boolean
) =>
  hasDesktop(computer) || takeover ? { takeover: REQUEST_TAKEOVER_TOOL } : {};

/** A tab grant allows or denies the held call as an approval does; a takeover or a question is a custom tool's result. */
const confirmsHeldCall = (kind: RequestKind): boolean =>
  kind === "approval" || kind === "browser_grant";

/**
 * The thinking level a run uses. A subagent keeps its own settings, so it gets
 * none from the agent. Managed Agents has no context-size setting (Anthropic
 * compacts a session itself), so the agent's `contextBudget` is not used here.
 */
const effortOfRun = (agent: AgentRecord, run: RunRecord) =>
  effortOf(runtimeConfigForRun(agent.runtimeConfig, run.subagentLevel));

/**
 * The fingerprint a session is created and reused under. A session made before the room limits
 * existed, or by a run outside the room, has every tool, so a room run never reuses it. The
 * registered agent keeps the plain fingerprint.
 */
const sessionFingerprintOf = (
  fingerprint: string,
  teamRoom: boolean
): Promise<string> | string =>
  teamRoom ? hashToken(`${fingerprint}:team-room`) : fingerprint;

/** The thinking level's part of the fingerprint: none when there is none, so an agent without one keeps its fingerprint. */
const effortFingerprint = (effort: EffortLevel | undefined) =>
  effort === undefined ? {} : { effort };

/** The Anthropic agent's system text: its instructions, its files, then what it is told about skills, Slack, secrets and moving files. */
/** A new session's first message, led by the agent's notes when it has any. */
const withMemory = (text: string, memory: PromptMemory | null): string =>
  [memory ? memorySection(memory) : "", text]
    .filter((part) => part !== "")
    .join("\n\n");

const systemOf = (
  agent: AgentRecord,
  handoffNames: string[],
  skillNames: string[],
  slackText: string,
  secretsText: string,
  libraryText: string,
  computer: AgentComputer | null,
  multiPerson: boolean
): string =>
  [
    // Preserve the managed runtime's default identity when instructions are blank.
    agentPrompt(
      {
        ...agent,
        instructions: agent.instructions.trim() || `You are ${agent.name}.`,
      },
      handoffNames,
      { artifacts: true, multiPerson }
    ),
    workspaceInstructions({
      // A managed run's reply is shown as it is: nothing reads the markers.
      attachments: false,
      home: `${agentHomePath(agent.slug)}/`,
      homeIsLocal: false,
      library: null,
      scratch: { lasts: "session", path: "/workspace" },
    }),
    skillsGuidance(skillNames),
    slackText,
    secretsText,
    libraryText,
    computer ? computerInstructions({ desktop: computer.desktop }) : "",
  ]
    .filter((part) => part !== "")
    .join("\n\n");

/** The browser tools a managed session holds for the gate. */
const heldBrowserTools = (runtimeConfig: Record<string, unknown>) =>
  runtimeConfig[BROWSER_MODE_KEY] === "shared_tab"
    ? BROWSER_TOOLS.map((tool) => tool.name)
    : BROWSER_HELD_TOOLS;

export const createManagedService = ({
  atomic,
  browserGate,
  clock,
  db,
  desktopScreenshot,
  events,
  gatewayFor,
  keys,
  library,
  libraryTransfer,
  poller,
  publicBaseUrl,
  requests,
  runs: runsApi,
  runTokenKey,
  secrets,
  skills: skillsOf,
}: ManagedServiceOptions) => {
  const nowIso = () => clock.now().toISOString();
  const skillsSync = createSkillsSync({ db, now: nowIso });

  let tokenKey: Promise<CryptoKey> | undefined;
  const sessionTokenKey = () => {
    if (!runTokenKey) {
      throw new Error("Managed sessions need runTokenKey (RUN_TOKEN_KEY).");
    }
    tokenKey ??= importRunTokenKey(runTokenKey);
    return tokenKey;
  };

  /** What the run's session used, for a run that has one. */
  const usageOf = (
    run: RunRecord,
    session: Pick<SessionRow, "anthropicSessionId">,
    gateway: ManagedGateway
  ) =>
    session.anthropicSessionId
      ? managedRunUsage({
          db,
          gateway,
          run,
          sessionId: session.anthropicSessionId,
        })
      : Promise.resolve(undefined);

  const failRun = async (run: RunRecord, error: string, usage?: Usage) => {
    try {
      await runsApi.completeRun(SYSTEM_PRINCIPAL, run.id, {
        error,
        status: "failed",
        ...(usage ? { usage } : {}),
      });
    } catch (caught) {
      // Cancelled or finished meanwhile: the run is no longer ours to fail.
      if (!isServiceError(caught)) {
        throw caught;
      }
    }
  };

  /** Takes a starting run unless its session still has a run going. */
  const claim = async (run: RunRecord): Promise<boolean> => {
    const now = clock.now();
    const sibling = alias(runs, "sibling");
    const older = alias(runs, "older");
    const claimed = await db
      .update(runs)
      .set({
        claimedBy: MANAGED_CLAIMER,
        leaseUntil: new Date(now.getTime() + MANAGED_LEASE_MS).toISOString(),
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
          notExists(
            db
              .select({ id: sibling.id })
              .from(sibling)
              .where(
                and(
                  eq(sibling.sessionId, runs.sessionId),
                  inArray(sibling.status, ["running", "waiting"])
                )
              )
          ),
          notExists(
            db
              .select({ id: older.id })
              .from(older)
              .where(
                and(
                  eq(older.sessionId, runs.sessionId),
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
    if (claimed.length === 0) {
      return false;
    }
    await events.append({
      actor: { id: run.agentId, kind: "agent" },
      agentId: run.agentId,
      payload: {},
      runId: run.id,
      sessionId: run.sessionId,
      type: "run.started",
      workspaceId: run.workspaceId,
    });
    return true;
  };

  const gatewayOf = (
    workspaceId: string,
    key: { apiKey: string; environmentId: string | null }
  ) =>
    gatewayFor({
      apiKey: key.apiKey,
      environment: {
        read: () => Promise.resolve(key.environmentId),
        write: (id) => keys.rememberEnvironment(workspaceId, id),
      },
    });

  /**
   * The tool keys the agent's rules ask about, sorted, with the platform tools a switch covers.
   * The browser tools that can need a person always ask while the browser is on, so the gate sees
   * each call with its input ("Approvals and requests" rule 2). In shared mode every browser tool
   * can need a person, because a call without a grant asks for one (rule 3).
   */
  const runAskKeys = async (agent: AgentRecord, run: RunRecord) => {
    const result = browserEnabled(agent.runtimeConfig)
      ? [
          ...new Set([
            ...(await askKeysOf(agent)),
            ...heldBrowserTools(agent.runtimeConfig).map(
              (tool) => `${PLATFORM_KEY}/${tool}`
            ),
          ]),
        ].sort()
      : await askKeysOf(agent);
    const [room] = await db
      .select({ origin: artifactSessions.origin })
      .from(artifactSessions)
      .where(eq(artifactSessions.id, run.sessionId))
      .limit(1);
    if (room?.origin === "artifact") {
      result.push("*");
    }
    return result;
  };
  const askKeysOf = (agent: AgentRecord): Promise<string[]> =>
    askKeysOfAgent(db, agent);

  /** The computer an agent has, and whether it reports a desktop. Null when it has none. */
  const computerOf = async (agent: {
    id: string;
    workspaceId: string;
  }): Promise<AgentComputer | null> => {
    const [row] = await db
      .select({
        capabilities: machines.computerCapabilities,
        machineId: machines.id,
      })
      .from(agents)
      .innerJoin(machines, eq(machines.id, agents.computerMachineId))
      .where(
        and(
          eq(agents.id, agent.id),
          eq(agents.workspaceId, agent.workspaceId),
          eq(machines.workspaceId, agent.workspaceId)
        )
      )
      .limit(1);
    if (!row) {
      return null;
    }
    const reported = row.capabilities
      ? (JSON.parse(row.capabilities) as { desktop?: unknown })
      : {};
    return { desktop: reported.desktop === true, machineId: row.machineId };
  };

  const ensureRegistered = async ({
    agent,
    askKeys,
    desktop,
    effort,
    fingerprint,
    isolated,
    gateway,
    model,
    servers,
    skills,
    system,
    takeover,
  }: {
    agent: AgentRecord;
    askKeys: string[];
    desktop: boolean;
    effort: EffortLevel | undefined;
    fingerprint: string;
    isolated: boolean;
    gateway: ManagedGateway;
    model: string;
    servers: McpServerRef[];
    skills: SkillRef[];
    system: string;
    takeover: boolean;
  }): Promise<string> => {
    const input = {
      askKeys,
      desktop,
      effort,
      mcpServers: servers,
      model,
      name: agent.name,
      skills,
      system,
      takeover,
    };
    const [row] = await db
      .select()
      .from(managedAgents)
      .where(eq(managedAgents.agentId, agent.id))
      .limit(1);
    if (!row) {
      const { anthropicAgentId } = await gateway.registerAgent({
        ...input,
        instructions: agent.instructions,
      });
      // Two sessions registering at once leave one orphan agent at Anthropic;
      // both use the row that won.
      await db
        .insert(managedAgents)
        .values({
          agentId: agent.id,
          anthropicAgentId,
          createdAt: nowIso(),
          fingerprint,
          syncedAt: nowIso(),
          workspaceId: agent.workspaceId,
        })
        .onConflictDoNothing();
      const [winner] = await db
        .select({ id: managedAgents.anthropicAgentId })
        .from(managedAgents)
        .where(eq(managedAgents.agentId, agent.id))
        .limit(1);
      return winner?.id ?? anthropicAgentId;
    }
    // Sessions override their model. Reuse the provider agent without syncing
    // a helper's configuration over its parent's while both are running.
    if (!isolated && row.fingerprint !== fingerprint) {
      await gateway.syncAgent({
        ...input,
        anthropicAgentId: row.anthropicAgentId,
      });
      await db
        .update(managedAgents)
        .set({ fingerprint, syncedAt: nowIso() })
        .where(eq(managedAgents.agentId, agent.id));
    }
    return row.anthropicAgentId;
  };

  type SessionRow = typeof managedSessions.$inferSelect;

  const cursorOf = (session: SessionRow): EventCursor | undefined =>
    session.cursorEventId
      ? {
          lastEventId: session.cursorEventId,
          lastProcessedAt: session.cursorProcessedAt,
        }
      : undefined;

  const dropVault = async (gateway: ManagedGateway, vaultId: string) => {
    try {
      await gateway.deleteVault(vaultId);
    } catch (error) {
      console.error("Deleting a managed session vault failed:", error);
    }
  };

  /**
   * Ends a session's life: it is never reused, and its token stops working.
   * With `onlyRun`, it closes only a session still serving that run, in the
   * same write that checks it, so a run that has moved on is never cut off.
   * Returns whether this call closed it.
   */
  const closeSession = async (
    session: Pick<SessionRow, "sessionId" | "vaultId">,
    gateway: ManagedGateway | null,
    onlyRun?: string
  ): Promise<boolean> => {
    const closed = await db
      .update(managedSessions)
      .set({ closedAt: nowIso() })
      .where(
        and(
          eq(managedSessions.sessionId, session.sessionId),
          isNull(managedSessions.closedAt),
          onlyRun === undefined
            ? undefined
            : eq(managedSessions.currentRunId, onlyRun)
        )
      )
      .returning({ id: managedSessions.sessionId });
    // A session closed earlier has had its vault dropped already.
    if (gateway && closed.length > 0) {
      await dropVault(gateway, session.vaultId);
    }
    return closed.length > 0;
  };

  /**
   * Points an open session at this run, before its message is sent: the
   * session's token acts as this run from now on. False when the session was
   * closed meanwhile, such as by a cancel, and a new one is needed.
   */
  const takeOver = async (
    session: Pick<SessionRow, "sessionId">,
    run: RunRecord
  ): Promise<boolean> => {
    const taken = await db
      .update(managedSessions)
      .set({ currentRunId: run.id })
      .where(
        and(
          eq(managedSessions.sessionId, session.sessionId),
          isNull(managedSessions.closedAt)
        )
      )
      .returning({ id: managedSessions.sessionId });
    return taken.length > 0;
  };

  /** Tells Anthropic to stop a session. Best effort: it runs on paths that are already failing. */
  const stopSession = async (
    gateway: ManagedGateway,
    session: Pick<SessionRow, "anthropicSessionId">
  ) => {
    if (!session.anthropicSessionId) {
      return;
    }
    try {
      await gateway.interrupt(session.anthropicSessionId);
    } catch (error) {
      console.error(`Stopping a session failed: ${describeError(error)}`);
    }
  };

  const isReusable = (session: SessionRow | undefined, fingerprint: string) =>
    session !== undefined &&
    session.closedAt === null &&
    session.anthropicSessionId !== null &&
    session.agentFingerprint === fingerprint &&
    clock.now().getTime() - Date.parse(session.createdAt) < SESSION_MAX_AGE_MS;

  /**
   * Moves the cursor past whatever the session did that no run read, such as
   * the end of a run the reaper interrupted, so the new run starts clean.
   */
  const skipUnreadEvents = async (
    gateway: ManagedGateway,
    session: SessionRow,
    anthropicSessionId: string
  ) => {
    const unread = await gateway.pollEvents(
      anthropicSessionId,
      cursorOf(session)
    );
    if (unread.cursor) {
      await db
        .update(managedSessions)
        .set({
          cursorEventId: unread.cursor.lastEventId,
          cursorProcessedAt: unread.cursor.lastProcessedAt,
        })
        .where(eq(managedSessions.sessionId, session.sessionId));
    }
  };

  /** Makes the Anthropic session, with a vault that holds this session's token. */
  const createSession = async ({
    agent,
    anthropicAgentId,
    effort,
    env,
    fingerprint,
    gateway,
    libraryHost,
    model,
    overrides,
    relayHost,
    run,
    servers,
    text,
  }: {
    agent: AgentRecord;
    anthropicAgentId: string;
    effort: EffortLevel | undefined;
    env: Record<string, string>;
    fingerprint: string;
    gateway: ManagedGateway;
    /** The Worker's host, when the sandbox gets the library token. */
    libraryHost: string | null;
    model: string;
    overrides: Parameters<ManagedGateway["createSession"]>[0]["overrides"];
    /** The host the relay listens on, when the agent has proxy secrets. */
    relayHost: string | null;
    run: RunRecord;
    servers: McpServerRef[];
    text: string;
  }) => {
    const issuedAt = clock.now().getTime();
    const token = await signSessionToken(await sessionTokenKey(), {
      agentId: agent.id,
      issuedAt,
      sessionId: run.sessionId,
      workspaceId: run.workspaceId,
    });
    const vaultId = await gateway.createVault({
      displayName: `agentum ${run.sessionId}`,
    });
    try {
      for (const server of servers) {
        // biome-ignore lint/performance/noAwaitInLoops: Anthropic takes the credentials of one vault one at a time
        await gateway.createBearerCredential({
          displayName: server.name,
          mcpServerUrl: server.url,
          token,
          vaultId,
        });
      }
      for (const [name, value] of Object.entries(env)) {
        // biome-ignore lint/performance/noAwaitInLoops: Anthropic takes the credentials of one vault one at a time
        await gateway.createEnvironmentVariableCredential({
          name,
          value,
          vaultId,
        });
      }
      if (libraryHost !== null) {
        await gateway.createEnvironmentVariableCredential({
          hosts: [libraryHost],
          name: LIBRARY_TOKEN_ENV,
          value: token,
          vaultId,
        });
      }
      if (relayHost !== null) {
        await gateway.createEnvironmentVariableCredential({
          hosts: [relayHost],
          name: RELAY_TOKEN_ENV,
          value: token,
          vaultId,
        });
      }
      // The row goes in before the session exists: the agent may call a tool
      // the moment the session starts, and the token is checked against it.
      const values = {
        agentFingerprint: fingerprint,
        anthropicSessionId: null,
        closedAt: null,
        createdAt: nowIso(),
        currentRunId: run.id,
        cursorEventId: null,
        cursorProcessedAt: null,
        tokenIssuedAt: issuedAt,
        vaultId,
      };
      await db
        .insert(managedSessions)
        .values({
          ...values,
          sessionId: run.sessionId,
          workspaceId: run.workspaceId,
        })
        .onConflictDoUpdate({ set: values, target: managedSessions.sessionId });
      const created = await gateway.createSession({
        anthropicAgentId,
        effort,
        model,
        overrides:
          run.subagentLevel > 0 || overrides?.teamRoom === true
            ? overrides
            : undefined,
        text,
        title: agent.name,
        vaultIds: [vaultId],
      });
      await db
        .update(managedSessions)
        .set({ anthropicSessionId: created.sessionId })
        .where(eq(managedSessions.sessionId, run.sessionId));
    } catch (error) {
      await dropVault(gateway, vaultId);
      throw error;
    }
  };

  /**
   * What the agent is told: the run's input, a plain word about files it
   * cannot get, and the run's task folder. The folder is a library path with
   * the run's id in it, so it travels here and not in the system text, which
   * is part of the agent fingerprint and would make every run a new agent.
   */
  const messageOf = (
    run: RunRecord,
    agent: AgentRecord,
    transfer: boolean
  ): string =>
    [
      run.inputText,
      run.inputFileIds.length === 0
        ? ""
        : `[${run.inputFileIds.length} attached file(s) could not be passed to you: managed agents cannot read Agentum files. Say so if you need what was in them.]`,
      taskFolderNote(agent.slug, run.id, transfer),
    ]
      .filter((part) => part !== "")
      .join("\n\n");

  /**
   * What the run's agent is granted, shaped for the launch. The vault holds one
   * credential per MCP server, per env secret, one for the relay token when
   * there are proxy secrets, and one for the library token. Null, with the run failed, when that is over the limit.
   */
  const grantsFor = async (
    run: RunRecord,
    agent: AgentRecord,
    base: string,
    servers: readonly McpServerRef[]
  ) => {
    if (servers.length > MAX_SERVERS) {
      await failRun(
        run,
        `A managed agent reaches at most ${MAX_SERVERS - 1} connectors, and this one has ${servers.length - 1}.`
      );
      return null;
    }
    const granted = await secrets?.resolveForAgent(
      run.workspaceId,
      agent.id,
      run.id
    );
    const env = granted?.env ?? {};
    const envNames = Object.keys(env);
    const proxy = granted?.proxy ?? [];
    const credentials =
      servers.length +
      envNames.length +
      (proxy.length > 0 ? 1 : 0) +
      (libraryTransfer ? 1 : 0);
    if (credentials > MAX_SERVERS) {
      await failRun(
        run,
        `A managed agent needs ${credentials} credentials, and the limit is ${MAX_SERVERS}.`
      );
      return null;
    }
    const hasGrants = envNames.length > 0 || proxy.length > 0;
    return {
      deliver: () =>
        secrets?.announceDelivery(
          { agentId: run.agentId, runId: run.id, workspaceId: run.workspaceId },
          { env: envNames, proxy, surface: "managed" }
        ),
      env,
      envNames,
      // A changed secret changes the revision, so the session holding the old value is not reused.
      fingerprintPart:
        granted && hasGrants ? { secrets: granted.revision } : {},
      guidance: secretsGuidance({
        base,
        env: envNames,
        proxy,
        surface: "managed",
      }),
      proxy,
      relayHost: proxy.length > 0 ? new URL(base).hostname : null,
    };
  };

  /** The run's skills, with the library transfer skill when the service has its helper. */
  const skillsWithLibrary = (
    run: RunRecord
  ): Promise<SkillsSource> | SkillsSource =>
    libraryTransfer
      ? withLibraryTransferSkill(skillsOf(run), {
          helper: libraryTransfer.helper,
          workspaceId: run.workspaceId,
        })
      : skillsOf(run);

  /** The host the library token is limited to, when the service has the helper. */
  const libraryHostOf = (base: string): string | null =>
    libraryTransfer ? new URL(base).hostname : null;

  /** Whether the agent's skills include the transfer skill. */
  const hasTransferSkill = (resolved: readonly { name: string }[]): boolean =>
    libraryTransfer !== undefined &&
    resolved.some((skill) => skill.name === LIBRARY_SKILL_NAME);

  /** What the agent is told about moving files, when its skills include the transfer skill. */
  const libraryGuidanceOf = (
    agent: AgentRecord,
    base: string,
    resolved: readonly { name: string }[]
  ): string =>
    hasTransferSkill(resolved)
      ? libraryTransferGuidance({ base, slug: agent.slug })
      : "";

  /** Reads the team memory files of the run's teams as the run, when the library can read files. */
  const teamMemoryReaderOf = (run: RunRecord) => {
    const readLibrary = library.read;
    return readLibrary
      ? libraryTeamMemoryReader(
          { read: (principal, path) => readLibrary(principal, path) },
          run
        )
      : undefined;
  };

  /** Reads the agent's memory files as the run, when the library can read files. */
  const memoryReaderOf = (run: RunRecord, agent: AgentRecord) => {
    const readLibrary = library.read;
    return readLibrary
      ? libraryMemoryReader(
          { read: (principal, path) => readLibrary(principal, path) },
          run,
          agent.slug
        )
      : undefined;
  };

  /** Sends the run's input to Anthropic. Returns false when the run was failed instead. */
  const launch = async (
    run: RunRecord,
    agent: AgentRecord
  ): Promise<boolean> => {
    const key = await keys.resolve(run.workspaceId);
    if (!key) {
      await failRun(run, NO_KEY_MESSAGE);
      return false;
    }
    if (!publicBaseUrl) {
      await failRun(run, NO_BASE_URL_ERROR);
      return false;
    }
    if (isLoopback(publicBaseUrl)) {
      await failRun(run, LOOPBACK_ERROR);
      return false;
    }
    const principal = {
      agentId: run.agentId,
      kind: "run" as const,
      runId: run.id,
      workspaceId: run.workspaceId,
    };
    await ensureAgentHome(
      {
        mkdir: (path) => library.mkdir(principal, path),
        stat: (path) => library.stat(principal, path),
      },
      agent.slug
    );
    const context = await buildLaunchContext(db, run, agent, {
      readMemoryFile: memoryReaderOf(run, agent),
      readTeamMemoryFile: teamMemoryReaderOf(run),
    });
    const servers = mcpServerUrls({
      connectors: context.connectors,
      platformUrl: publicBaseUrl,
    });
    const grants = await grantsFor(run, agent, publicBaseUrl, servers);
    if (!grants) {
      return false;
    }
    const source = await skillsWithLibrary(run);
    const resolved = await source.list();
    if (resolved.length > MAX_SKILLS) {
      await failRun(
        run,
        `A managed agent has at most ${MAX_SKILLS} skills, and this one has ${resolved.length}.`
      );
      return false;
    }
    const gateway = gatewayOf(run.workspaceId, key);
    const model = modelFor(context.model);
    const effort = effortOfRun(agent, run);
    const { refs, stale } = await skillsSync.sync({
      agent,
      gateway,
      skills: resolved,
      source,
    });
    const computer = await computerOf(agent);
    const system = systemOf(
      agent,
      context.handoffNames,
      resolved.map((skill) => skill.name),
      context.slack,
      grants.guidance,
      libraryGuidanceOf(agent, publicBaseUrl, resolved),
      computer,
      context.multiPerson
    );
    const askKeys = await runAskKeys(agent, run);
    const takeover = browserAllowsTakeover(agent.runtimeConfig);
    const fingerprint = await hashToken(
      JSON.stringify({
        // The rules and the custom tools every agent has are part of the registered agent.
        askKeys,
        askUser: ASK_USER_TOOL,
        viewImage: LIBRARY_VIEW_IMAGE_TOOL,
        ...takeoverFingerprint(computer, takeover),
        ...effortFingerprint(effort),
        model,
        name: agent.name,
        servers,
        skills: refs,
        system,
        ...computerFingerprint(computer),
        ...grants.fingerprintPart,
      })
    );

    const sessionFingerprint = await sessionFingerprintOf(
      fingerprint,
      context.teamRoom
    );

    await skillsSync.removeStale(gateway, stale);
    const [session] = await db
      .select()
      .from(managedSessions)
      .where(eq(managedSessions.sessionId, run.sessionId))
      .limit(1);
    const text = withHistory(
      context.history,
      messageOf(run, agent, hasTransferSkill(resolved))
    );
    const idle =
      session?.anthropicSessionId &&
      isReusable(session, sessionFingerprint) &&
      (await gateway.getSession(session.anthropicSessionId)) === "idle";
    if (session?.anthropicSessionId && idle && (await takeOver(session, run))) {
      await skipUnreadEvents(gateway, session, session.anthropicSessionId);
      await gateway.sendMessage(session.anthropicSessionId, text);
    } else {
      if (session && (await closeSession(session, gateway))) {
        await stopSession(gateway, session);
      }
      const anthropicAgentId = await ensureRegistered({
        agent,
        askKeys,
        desktop: hasDesktop(computer),
        effort,
        fingerprint,
        gateway,
        isolated: run.subagentLevel > 0,
        model,
        servers,
        skills: refs,
        system,
        takeover,
      });
      await createSession({
        agent,
        anthropicAgentId,
        effort,
        env: grants.env,
        fingerprint: sessionFingerprint,
        gateway,
        libraryHost: libraryHostOf(publicBaseUrl),
        model,
        overrides: {
          askKeys,
          desktop: hasDesktop(computer),
          mcpServers: servers,
          skills: refs,
          system,
          takeover,
          teamRoom: context.teamRoom,
        },
        relayHost: grants.relayHost,
        run,
        servers,
        // The notes ride in a new session's first message. In the registered
        // agent's system text they would enter the fingerprint, dropping a live
        // session whenever a note changes or another person speaks, and they
        // would be stored in the agent's shared configuration.
        text: withMemory(text, context.memory),
      });
    }
    await db
      .update(managedRuns)
      .set({ sentAt: nowIso() })
      .where(eq(managedRuns.runId, run.id));
    try {
      await grants.deliver();
    } catch (error) {
      // The message is sent: a log that failed must not fail the launch.
      console.error(
        `Recording the secrets delivery failed: ${describeError(error)}`
      );
    }
    return true;
  };

  /** The next run waiting in this session, if any, is offered now. */
  const offerNext = async (run: RunRecord) => {
    const [next] = await db
      .select({ id: runs.id })
      .from(runs)
      .where(
        and(
          eq(runs.sessionId, run.sessionId),
          inArray(runs.status, STARTING),
          isNull(runs.pendingFiles)
        )
      )
      .orderBy(asc(runs.createdAt), asc(runs.id))
      .limit(1);
    if (next) {
      await runsApi.offerQueuedRun(SYSTEM_PRINCIPAL, next.id);
    }
  };

  const endFailed = async (
    run: RunRecord,
    session: SessionRow,
    gateway: ManagedGateway,
    error: string
  ) => {
    const usage = await usageOf(run, session, gateway);
    // Whatever the session was doing is unknown, so it is never reused.
    await closeSession(session, gateway);
    await failRun(run, error, usage);
    await offerNext(run);
  };

  /** Stores what the session did since the last read, and moves the lease. */
  const storeProgress = async (
    run: RunRecord,
    session: SessionRow,
    managedRun: typeof managedRuns.$inferSelect,
    polled: PolledEvents
  ) => {
    const mapped = toRunEvents(polled.events, managedRun.nextSeq);
    for (let from = 0; from < mapped.events.length; from += PAGE_SIZE) {
      // biome-ignore lint/performance/noAwaitInLoops: pages are stored in seq order
      await runsApi.ingestRunEvents(
        SYSTEM_PRINCIPAL,
        run.id,
        mapped.events.slice(from, from + PAGE_SIZE)
      );
    }
    const cursor = polled.cursor ?? cursorOf(session);
    await atomic([
      db
        .update(managedRuns)
        .set({ failures: 0, nextSeq: mapped.nextSeq })
        .where(eq(managedRuns.runId, run.id)),
      db
        .update(managedSessions)
        .set({
          cursorEventId: cursor ? cursor.lastEventId : null,
          cursorProcessedAt: cursor ? cursor.lastProcessedAt : null,
        })
        .where(eq(managedSessions.sessionId, session.sessionId)),
    ]);
    await runsApi.heartbeatRun(SYSTEM_PRINCIPAL, run.id, {
      leaseMs: MANAGED_LEASE_MS,
    });
  };

  /** The questions an `ask_user` call carries, whatever the model put in its input. */
  const questionOf = (input: Record<string, unknown>) => {
    const asked = input.question;
    const choices = Array.isArray(input.choices)
      ? input.choices.filter(
          (choice): choice is string =>
            typeof choice === "string" && choice !== ""
        )
      : [];
    return {
      ...(choices.length > 0 ? { choices: choices.slice(0, CHOICES_MAX) } : {}),
      ...(input.multiSelect === true ? { multiSelect: true } : {}),
      question:
        typeof asked === "string" && asked.trim() !== ""
          ? asked
          : "The agent asked a question without any text.",
    };
  };

  /** The picture of the desktop, or the reason for the model that there is none. */
  const screenshotOf = async (run: RunRecord): Promise<DesktopScreenshot> => {
    const computer = await computerOf({
      id: run.agentId,
      workspaceId: run.workspaceId,
    });
    if (!computer?.desktop) {
      return {
        message: "This agent has no computer with a desktop.",
        ok: false,
      };
    }
    if (!desktopScreenshot) {
      return {
        message: "Desktop screenshots are not available here.",
        ok: false,
      };
    }
    try {
      return await desktopScreenshot(computer.machineId, {
        agentId: run.agentId,
        runId: run.id,
      });
    } catch (error) {
      return {
        message: `The screenshot failed: ${describeError(error)}`,
        ok: false,
      };
    }
  };

  /**
   * The library image a `library_view_image` call names, read as the run, or
   * the reason for the model that there is none. Never throws: a refusal is a
   * result the model reads, not a failed run.
   */
  const libraryImageOf = async (
    run: RunRecord,
    input: Record<string, unknown>
  ): Promise<DesktopScreenshot> => {
    const readLibrary = library.read;
    if (!readLibrary) {
      return { message: "Library images are not available here.", ok: false };
    }
    const raw = input.path;
    if (typeof raw !== "string" || libraryPathOf(raw) === "") {
      return {
        message:
          "Give the image's library path, such as agents/<slug>/tasks/<runId>/chart.png.",
        ok: false,
      };
    }
    const path = libraryPathOf(raw);
    const principal: Principal = {
      agentId: run.agentId,
      kind: "run",
      runId: run.id,
      workspaceId: run.workspaceId,
    };
    try {
      const entry = await library.stat(principal, path);
      if (entry.kind === "dir") {
        return { message: `${path} is a folder, not an image.`, ok: false };
      }
      // Refused before the read, so a large file is never loaded.
      const oversize = oversizeReason(base64Length(entry.size));
      if (oversize !== null) {
        return { message: `${path} is not shown: ${oversize}.`, ok: false };
      }
      const { bytes } = await readLibrary(principal, path);
      const check = checkImage(bytes, base64Length(bytes.byteLength));
      return check.ok
        ? { image: { data: toBase64(bytes), mediaType: check.type }, ok: true }
        : { message: `${path} is not shown: ${check.reason}.`, ok: false };
    } catch (error) {
      if (isServiceError(error) && error.code === "not_found") {
        return {
          message: `${path} is not in the library, or you may not read it. Check the path.`,
          ok: false,
        };
      }
      return {
        message: `Reading ${path} failed: ${describeError(error)}`,
        ok: false,
      };
    }
  };

  /** Answers a custom tool call with the picture, or with the reason there is none. */
  const answerWithImage = (
    gateway: ManagedGateway,
    anthropicSessionId: string,
    toolUseId: string,
    outcome: DesktopScreenshot
  ): Promise<void> =>
    outcome.ok
      ? gateway.sendCustomToolImageResult(
          anthropicSessionId,
          toolUseId,
          outcome.image
        )
      : gateway.sendCustomToolResult(
          anthropicSessionId,
          toolUseId,
          outcome.message
        );

  /**
   * Whether a wait the gate names belongs to this call. The gate can hand back
   * a request another call opened (the same tool and input, or the same new
   * origin), and an answer reaches only the call the request was opened for.
   */
  const waitsOnOwnRequest = async (
    decision: Extract<GateDecision, { action: "wait" }>,
    toolUseId: string
  ): Promise<boolean> => {
    const [row] = await db
      .select({ toolUseId: runRequests.toolUseId })
      .from(runRequests)
      .where(eq(runRequests.id, decision.requestId))
      .limit(1);
    return row?.toolUseId === toolUseId;
  };

  /** Asks the gate for the takeover a `request_human_takeover` call asks for, or answers the call when none opens. */
  const openTakeover = async (
    run: RunRecord,
    gateway: ManagedGateway,
    anthropicSessionId: string,
    tool: NonNullable<SessionEvent["tool"]>
  ): Promise<CallOutcome> => {
    const asked = tool.input.reason;
    const target = TAKEOVER_TARGET_KINDS.find(
      (kind) => kind === tool.input.target
    );
    const refuse = async (why: string): Promise<CallOutcome> => {
      await gateway.sendCustomToolResult(
        anthropicSessionId,
        tool.id,
        `No takeover was opened: ${why}. Go on without the computer or stop and say what you need.`
      );
      return "answered";
    };
    let decision: GateDecision;
    try {
      decision = await browserGate.evaluate(SYSTEM_PRINCIPAL, {
        input: {
          reason:
            typeof asked === "string" && asked.trim() !== ""
              ? asked
              : "The agent asked for a takeover without a reason.",
          ...(target === undefined ? {} : { target }),
        },
        kind: "custom_tool",
        runId: run.id,
        toolKey: REQUEST_TAKEOVER_TOOL.name,
        toolUseId: tool.id,
      });
    } catch (error) {
      if (!isServiceError(error)) {
        throw error;
      }
      // No computer, or a takeover already open: a result, not a failed run.
      return await refuse(error.message);
    }
    // A takeover always needs a person, so an allow is refused all the same.
    if (decision.action === "allow") {
      return await refuse("the gate opened no request");
    }
    if (decision.action === "deny") {
      return await refuse(decision.reason);
    }
    if (!(await waitsOnOwnRequest(decision, tool.id))) {
      return await refuse("another takeover is already waiting");
    }
    return "opened";
  };

  /**
   * Asks the gate about a call the session holds for confirmation: confirmed
   * at once when nobody is needed, or held on the request the gate opened.
   */
  const gateToolCall = async (
    run: RunRecord,
    gateway: ManagedGateway,
    anthropicSessionId: string,
    tool: NonNullable<SessionEvent["tool"]>
  ): Promise<CallOutcome> => {
    const decision = await browserGate.evaluate(SYSTEM_PRINCIPAL, {
      input: tool.input as Payload,
      kind: "tool",
      runId: run.id,
      toolKey: canonicalToolKey({
        name: tool.name,
        runtime: "managed",
        server: tool.server,
      }),
      toolUseId: tool.id,
    });
    if (decision.action === "allow") {
      await gateway.confirmTool(anthropicSessionId, tool.id, "allow");
      return "answered";
    }
    if (decision.action === "deny") {
      await gateway.confirmTool(
        anthropicSessionId,
        tool.id,
        "deny",
        decision.reason
      );
      return "answered";
    }
    if (!(await waitsOnOwnRequest(decision, tool.id))) {
      await gateway.confirmTool(
        anthropicSessionId,
        tool.id,
        "deny",
        "Another call waits on the same request. Try again once it is answered."
      );
      return "answered";
    }
    return "opened";
  };

  /**
   * Handles the one blocked call: a picture is answered at once, a question
   * opens a request, and the gate decides a takeover and every held tool call.
   * "refused" is a call nobody can answer.
   */
  const openRequest = async (
    run: RunRecord,
    call: SessionEvent,
    gateway: ManagedGateway,
    anthropicSessionId: string
  ): Promise<CallOutcome> => {
    const { tool } = call;
    if (!tool) {
      return "refused";
    }
    if (call.type === "agent.custom_tool_use") {
      if (tool.name === DESKTOP_SCREENSHOT_TOOL.name) {
        await answerWithImage(
          gateway,
          anthropicSessionId,
          tool.id,
          await screenshotOf(run)
        );
        return "answered";
      }
      if (tool.name === LIBRARY_VIEW_IMAGE_TOOL.name) {
        await answerWithImage(
          gateway,
          anthropicSessionId,
          tool.id,
          await libraryImageOf(run, tool.input)
        );
        return "answered";
      }
      if (tool.name === REQUEST_TAKEOVER_TOOL.name) {
        return await openTakeover(run, gateway, anthropicSessionId, tool);
      }
      if (tool.name !== ASK_USER_TOOL.name) {
        return "refused";
      }
      await requests.open(SYSTEM_PRINCIPAL, {
        kind: "question",
        questions: [questionOf(tool.input)],
        runId: run.id,
        toolName: tool.name,
        toolUseId: tool.id,
      });
      return "opened";
    }
    return await gateToolCall(run, gateway, anthropicSessionId, tool);
  };

  /**
   * Opens a request for each call the session is blocked on. A blocked call
   * can sit in an earlier page than the idle that names it, so a call not in
   * this page is looked for in the whole session. `answerable` is false when a
   * call cannot be answered, such as a custom tool this platform did not
   * register. `answered` is true when a call was answered at once, which lets
   * the session go on, so it is read again soon.
   */
  const openRequests = async (
    run: RunRecord,
    session: SessionRow,
    gateway: ManagedGateway,
    polled: PolledEvents,
    blocked: readonly string[]
  ): Promise<{ answerable: boolean; answered: boolean }> => {
    const { anthropicSessionId } = session;
    const calls = new Map<string, SessionEvent>();
    const collect = (page: readonly SessionEvent[]) => {
      for (const event of page) {
        if (event.tool) {
          calls.set(event.id, event);
        }
      }
    };
    collect(polled.events);
    if (blocked.some((id) => !calls.has(id)) && anthropicSessionId) {
      collect((await gateway.pollEvents(anthropicSessionId, undefined)).events);
    }
    const handle = (call: SessionEvent | undefined): Promise<CallOutcome> =>
      call && anthropicSessionId
        ? openRequest(run, call, gateway, anthropicSessionId)
        : Promise.resolve("refused");
    let answered = false;
    for (const id of new Set(blocked)) {
      // biome-ignore lint/performance/noAwaitInLoops: requests open in the order the calls were made
      const outcome = await handle(calls.get(id));
      if (outcome === "refused") {
        return { answerable: false, answered };
      }
      answered ||= outcome === "answered";
    }
    return { answerable: true, answered };
  };

  /**
   * Sends each closed request's answer to the session, once. The delivery is
   * claimed on `delivered_at` before it is sent, so a repeated step skips it,
   * and given back when the send fails so the next step tries again.
   */
  const deliverAnswers = async (
    run: RunRecord,
    session: SessionRow,
    gateway: ManagedGateway
  ) => {
    const { anthropicSessionId } = session;
    if (!anthropicSessionId) {
      return;
    }
    const closed = await db
      .select()
      .from(runRequests)
      .where(
        and(
          eq(runRequests.runId, run.id),
          eq(runRequests.workspaceId, run.workspaceId),
          isNull(runRequests.deliveredAt),
          // A mail approval is no tool call of the session, so nothing to confirm.
          notDetachedApproval,
          or(
            inArray(runRequests.status, ["answered", "expired"]),
            // A person's cancel of a takeover wakes the tool call; a cancel
            // because the run ended never does.
            and(
              eq(runRequests.status, "cancelled"),
              eq(runRequests.kind, "takeover")
            )
          )
        )
      )
      .orderBy(asc(runRequests.createdAt), asc(runRequests.id));
    for (const row of closed) {
      // biome-ignore lint/performance/noAwaitInLoops: answers are sent in the order they were asked
      const claimed = await db
        .update(runRequests)
        .set({ deliveredAt: nowIso() })
        .where(and(eq(runRequests.id, row.id), isNull(runRequests.deliveredAt)))
        .returning({ id: runRequests.id });
      const result = outcomeOf(row);
      if (claimed.length === 0 || !result) {
        continue;
      }
      try {
        const text = outcomeText(row.kind, result);
        if (confirmsHeldCall(row.kind)) {
          await gateway.confirmTool(
            anthropicSessionId,
            row.toolUseId,
            text === null ? "allow" : "deny",
            text ?? undefined
          );
        } else {
          await gateway.sendCustomToolResult(
            anthropicSessionId,
            row.toolUseId,
            text || "The person gave no answer."
          );
        }
      } catch (error) {
        await db
          .update(runRequests)
          .set({ deliveredAt: null })
          .where(eq(runRequests.id, row.id));
        throw error;
      }
    }
  };

  /** Time the run spent waiting for a person, and whether it still is. */
  const waitingOf = async (run: RunRecord) => {
    const rows = await db
      .select({
        answeredAt: runRequests.answeredAt,
        createdAt: runRequests.createdAt,
        expiresAt: runRequests.expiresAt,
        status: runRequests.status,
      })
      .from(runRequests)
      .where(
        and(
          eq(runRequests.runId, run.id),
          eq(runRequests.workspaceId, run.workspaceId),
          // A mail approval never holds the run, so it is no waiting time.
          notDetachedApproval
        )
      );
    const now = clock.now().getTime();
    let waitedMs = 0;
    for (const row of rows) {
      // An expired request has no answer time: it ended when it ran out.
      const ended = row.answeredAt
        ? Date.parse(row.answeredAt)
        : Math.min(
            now,
            row.status === "pending" ? now : Date.parse(row.expiresAt)
          );
      waitedMs += Math.max(0, ended - Date.parse(row.createdAt));
    }
    return {
      pending: rows.some((row) => row.status === "pending"),
      waitedMs,
    };
  };

  /** The session is still working: stop a run that has worked too long, else read again soon. */
  const carryOn = async (
    run: RunRecord,
    session: SessionRow,
    gateway: ManagedGateway
  ): Promise<ManagedStepResult> => {
    const waiting = await waitingOf(run);
    // Time spent waiting for a person is not the agent's own.
    const age =
      clock.now().getTime() -
      Date.parse(run.startedAt ?? run.createdAt) -
      waiting.waitedMs;
    if (age > RUN_MAX_MS && session.anthropicSessionId) {
      await gateway.interrupt(session.anthropicSessionId);
      await endFailed(run, session, gateway, "The run took too long");
      return DONE;
    }
    return { next: waiting.pending ? WAITING_POLL_MS : POLL_MS };
  };

  /** Whether the session finished the turn, and how. */
  const settle = async (
    run: RunRecord,
    session: SessionRow,
    gateway: ManagedGateway,
    polled: PolledEvents,
    answerable: boolean
  ): Promise<ManagedStepResult> => {
    const outcome = reduceEvents(polled.events, "running");
    const stopped =
      outcome.status === "terminated" ||
      (outcome.status === "idle" && isAbnormalStop(outcome.stopReason));
    if (stopped) {
      const reason =
        outcome.status === "terminated" ? "terminated" : outcome.stopReason;
      await endFailed(
        run,
        session,
        gateway,
        stopMessage(reason, outcome.errors)
      );
      return DONE;
    }
    if (outcome.status === "idle" && outcome.stopReason === "requires_action") {
      if (!answerable) {
        await endFailed(
          run,
          session,
          gateway,
          stopMessage(outcome.stopReason, outcome.errors)
        );
        return DONE;
      }
      return { next: WAITING_POLL_MS };
    }
    if (outcome.status === "idle") {
      const text = await finalReply(db, run);
      const usage = await usageOf(run, session, gateway);
      await runsApi.completeRun(SYSTEM_PRINCIPAL, run.id, {
        status: "done",
        text,
        ...(usage ? { usage } : {}),
      });
      await offerNext(run);
      return DONE;
    }
    return await carryOn(run, session, gateway);
  };

  /** Reads the session once. Returns what the step answers. */
  const poll = async (run: RunRecord): Promise<ManagedStepResult> => {
    const [[session], [managedRun], key] = await Promise.all([
      db
        .select()
        .from(managedSessions)
        .where(eq(managedSessions.sessionId, run.sessionId))
        .limit(1),
      db
        .select()
        .from(managedRuns)
        .where(eq(managedRuns.runId, run.id))
        .limit(1),
      keys.resolve(run.workspaceId),
    ]);
    if (!(key && managedRun)) {
      await failRun(run, NO_KEY_MESSAGE);
      return DONE;
    }
    if (!session?.anthropicSessionId || session.closedAt) {
      await failRun(run, "The Anthropic session is gone");
      await offerNext(run);
      return DONE;
    }
    const gateway = gatewayOf(run.workspaceId, key);
    await deliverAnswers(run, session, gateway);
    const polled = await gateway.pollEvents(
      session.anthropicSessionId,
      cursorOf(session)
    );
    // The requests open before the cursor moves past the idle that names them,
    // so a step that fails here reads the idle again. Opening is idempotent.
    const blocked = reduceEvents(polled.events, "running");
    const opened =
      blocked.status === "idle" && blocked.stopReason === "requires_action"
        ? await openRequests(
            run,
            session,
            gateway,
            polled,
            blocked.requiredEventIds
          )
        : { answerable: true, answered: false };
    await storeProgress(run, session, managedRun, polled);
    const settled = await settle(
      run,
      session,
      gateway,
      polled,
      opened.answerable
    );
    // A call answered now lets the session go on, so it is not waiting for a person.
    return opened.answered && settled.next !== null
      ? { next: Math.min(settled.next, POLL_MS) }
      : settled;
  };

  const countFailure = async (run: RunRecord): Promise<ManagedStepResult> => {
    const [counted] = await db
      .update(managedRuns)
      .set({ failures: sql`${managedRuns.failures} + 1` })
      .where(eq(managedRuns.runId, run.id))
      .returning({ failures: managedRuns.failures });
    const failures = counted?.failures ?? FAILURE_LIMIT;
    if (failures >= FAILURE_LIMIT) {
      return DONE;
    }
    return { next: Math.min(MAX_BACKOFF_MS, BUSY_RETRY_MS * failures) };
  };

  /** One run, running: send its input if that is not done yet, then read its session. */
  const work = async (
    run: RunRecord,
    agent: AgentRecord
  ): Promise<ManagedStepResult> => {
    const [managedRun] = await db
      .select()
      .from(managedRuns)
      .where(eq(managedRuns.runId, run.id))
      .limit(1);
    if (!managedRun?.sentAt) {
      // Launching takes many calls to Anthropic. The lease must outlast them.
      await runsApi.heartbeatRun(SYSTEM_PRINCIPAL, run.id, {
        leaseMs: MANAGED_LEASE_MS,
      });
      if (!(await launch(run, agent))) {
        return DONE;
      }
    }
    return await poll(run);
  };

  /**
   * Ends the run's session for good: it is never reused, its token stops
   * working, and Anthropic is told to stop whatever it is doing. Nothing here
   * throws: it runs on paths that are already failing. Cancels, failed steps
   * and the reaper (through the runtime's `abandon`) end up here.
   */
  const abandon = async (run: RunRecord): Promise<void> => {
    const [session] = await db
      .select()
      .from(managedSessions)
      .where(eq(managedSessions.sessionId, run.sessionId))
      .limit(1);
    // A session that has moved on to another run is not this run's to stop.
    if (!session || session.closedAt || session.currentRunId !== run.id) {
      return;
    }
    let gateway: ManagedGateway | null = null;
    try {
      const key = await keys.resolve(run.workspaceId);
      gateway = key ? gatewayOf(run.workspaceId, key) : null;
    } catch (error) {
      console.error(
        `Reading the key to stop a session failed: ${describeError(error)}`
      );
    }
    // The close checks the session still serves this run, in the same write.
    // Another run may have taken it over since the read above.
    if ((await closeSession(session, gateway, run.id)) && gateway) {
      await stopSession(gateway, session);
    }
  };

  /**
   * The run and its agent once the run is running, or the answer when there is
   * nothing to work on yet: finished, not a managed run, or waiting its turn.
   */
  const prepare = async (
    runId: string
  ): Promise<
    { agent: AgentRecord; run: RunRecord } | { answer: ManagedStepResult }
  > => {
    let run = await loadRun(db, runId);
    const agent = run
      ? await findAgent(db, { id: run.agentId, workspaceId: run.workspaceId })
      : null;
    if (!(run && agent) || agent.runtime !== "managed") {
      return { answer: DONE };
    }
    await db
      .insert(managedRuns)
      .values({
        createdAt: nowIso(),
        runId: run.id,
        workspaceId: run.workspaceId,
      })
      .onConflictDoNothing();
    if (STARTING.includes(run.status)) {
      await claim(run);
      // Reloaded either way: a claim that lost may still find the run running.
      run = await loadRun(db, runId);
      if (run && STARTING.includes(run.status)) {
        return { answer: { next: BUSY_RETRY_MS } };
      }
    }
    return run?.status === "running" || run?.status === "waiting"
      ? { agent, run }
      : { answer: DONE };
  };

  /** What the run's session used, read from scratch. Undefined when there is no session or key, or the read fails. */
  const usageOfSessionOf = async (
    run: RunRecord
  ): Promise<Usage | undefined> => {
    try {
      const [[session], key] = await Promise.all([
        db
          .select()
          .from(managedSessions)
          .where(eq(managedSessions.sessionId, run.sessionId))
          .limit(1),
        keys.resolve(run.workspaceId),
      ]);
      return session && key
        ? await usageOf(run, session, gatewayOf(run.workspaceId, key))
        : undefined;
    } catch (error) {
      console.error(
        `Reading the usage of managed run ${run.id} failed: ${describeError(error)}`
      );
    }
  };

  const step = async (runId: string): Promise<ManagedStepResult> => {
    const ready = await prepare(runId);
    if ("answer" in ready) {
      return ready.answer;
    }
    const { agent, run } = ready;
    try {
      return await work(run, agent);
    } catch (error) {
      if (isServiceError(error)) {
        // The run was cancelled, finished or reaped between two writes.
        const latest = await loadRun(db, runId);
        if (latest?.status !== "running" && latest?.status !== "waiting") {
          return DONE;
        }
      }
      console.error(
        `Managed run ${runId} step failed: ${describeError(error)}`
      );
      const result = await countFailure(run);
      if (result.next === null) {
        // Read before `abandon` closes the session. Best effort: Anthropic may be down.
        const usage = await usageOfSessionOf(run);
        await abandon(run);
        await failRun(
          run,
          `Anthropic could not be reached: ${describeError(error)}`,
          usage
        );
        await offerNext(run);
      }
      return result;
    }
  };

  /**
   * A run was cancelled. If its input reached the session, the session is
   * closed so the stale idle it leaves behind is never taken for the next
   * run's, and Anthropic is told to stop. The session's usage is read first and
   * recorded on the cancelled run. A run that was still waiting (its session
   * may be busy with another run) touches nothing.
   */
  const interrupt = async (runId: string): Promise<void> => {
    const run = await loadRun(db, runId);
    if (!run) {
      return;
    }
    const [sent] = await db
      .select({ sentAt: managedRuns.sentAt })
      .from(managedRuns)
      .where(eq(managedRuns.runId, runId))
      .limit(1);
    if (!sent?.sentAt) {
      return;
    }
    // Read before `abandon` closes the session, then reported as a late report on the cancelled run.
    const usage = await usageOfSessionOf(run);
    await abandon(run);
    if (usage) {
      await failRun(run, "The run was cancelled", usage);
    }
  };

  /**
   * The minute tick: wakes the poller of every managed run that is running or
   * waiting for a person, in case its alarm was lost. A poller that is already
   * armed ignores the nudge.
   */
  const rearm = async (): Promise<{ kicked: string[] }> => {
    const active = await db
      .select({ id: runs.id })
      .from(runs)
      .where(
        and(
          inArray(runs.status, ["running", "waiting"]),
          eq(runs.claimedBy, MANAGED_CLAIMER)
        )
      )
      .limit(100);
    const kicked: string[] = [];
    for (const { id } of active) {
      try {
        // biome-ignore lint/performance/noAwaitInLoops: one nudge per run keeps a slow poller from holding the others
        await poller.kick(id);
        kicked.push(id);
      } catch (error) {
        console.error(`Waking the poller for run ${id} failed:`, error);
      }
    }
    return { kicked };
  };

  /** Deletes the Anthropic uploads of a deleted skill and the rows that remember them. */
  const retireSkill = async (
    workspaceId: string,
    skillId: string
  ): Promise<void> => {
    const key = await keys.resolve(workspaceId);
    await skillsSync.retire(key ? gatewayOf(workspaceId, key) : null, skillId);
  };

  return { abandon, interrupt, rearm, retireSkill, step };
};

export type ManagedService = ReturnType<typeof createManagedService>;
