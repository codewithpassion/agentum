import type { Database } from "@repo/db";
import type { Atomic } from "@repo/db/atomic";
import { a2aConnections } from "@repo/db/schema/a2a";
import { agents } from "@repo/db/schema/agents";
import { browserStates } from "@repo/db/schema/browser";
import { runRequests } from "@repo/db/schema/requests";
import { runs as runRows } from "@repo/db/schema/runs";
import { sessions } from "@repo/db/schema/sessions";
import { agentToolRules } from "@repo/db/schema/tool-rules";
import {
  type AnswerSurface,
  APPROVAL_TTL_MS,
  type ComputerTakeoverRequestedPayload,
  DECISIONS_MAX,
  DECISIONS_TTL_MS,
  PEER_QUESTION_TTL_MS,
  QUESTION_TTL_MS,
  TAKEOVER_TTL_MS,
  TOOL_RULE_MODES,
} from "@repo/db/shared";
import {
  BROWSER_LOCATION_KEY,
  BROWSER_MODE_KEY,
  BROWSER_SETTINGS_DEFAULTS,
  type BrowserLocation,
  type BrowserMode,
  browserAllowsTakeover,
  browserBackendOf,
  browserToolOfKey,
  browserToolSpec,
} from "@repo/protocol/browser";
import {
  approvalAnswerSchema,
  approvalSummary,
  browserGrantAnswerSchema,
  toolKey as canonicalToolKey,
  decisionSchema,
  decisionsAnswerSchema,
  decisionsDisplaySchema,
  questionAnswerSchema,
  questionDisplaySchema,
  type TakeoverTarget,
  takeoverDisplaySchema,
} from "@repo/protocol/requests";
import {
  and,
  eq,
  getTableColumns,
  gt,
  inArray,
  isNotNull,
  isNull,
  lte,
  sql,
} from "drizzle-orm";
import { ulid } from "ulidx";
import { z } from "zod";
import { type AgentRecord, findAgent } from "./agents.ts";
import { authorize, ForbiddenError } from "./authz.ts";
import { allowlistOrigins } from "./browser/grants.ts";
import type { BrowserIntents } from "./browser/intents.ts";
import { browserSettingsOf } from "./browser/settings.ts";
import { ERROR_REASON, ServiceError } from "./errors.ts";
import { redactToolPayload } from "./events/scrub.ts";
import type { EventInput, EventsService } from "./events.ts";
import { isAgentOwnerOrAdmin, requireAgentOwnerOrAdmin } from "./guards.ts";
import {
  isDetachedApproval,
  isPromoteApproval,
  mailSendError,
  notDetachedApproval,
} from "./mail/approval.ts";
import { askKeysOf } from "./requests/ask-keys.ts";
import {
  DECISIONS_TOOL,
  DECISIONS_TOOL_USE_PREFIX,
  decisionsWakeText,
  isDecisionsRequest,
} from "./requests/decisions.ts";
import {
  approvedDecision,
  canonicalEffect,
  matchesEffectApproval,
} from "./requests/outbound.ts";
import { questionWakeText } from "./requests/question-wake.ts";
import {
  answerInputSchema,
  answerSchemas,
  capInput,
  openInputSchema,
  outcomeOf,
  type RequestRecord,
  type RequestRow,
  requestRecord,
  runtimeAnswers,
  scrubAnswer,
  scrubbedRecord,
  scrubText,
} from "./requests/records.ts";
import {
  broadcastableRequest,
  routedToMember,
} from "./requests/shared-tab-routing.ts";
import { importRunTokenKey } from "./run-tokens.ts";
import { runDefersQuestions, runTakesFollowUp } from "./runs/deferral.ts";
import { currentGuestRun, guestUnavailable } from "./runs/guest-scope.ts";
import { QUESTION_ANSWER_PREFIX } from "./runs/pause-hold.ts";
import { peerRootOf, peerRootsOf } from "./runs/peer-root.ts";
import { loadRun } from "./runs/queries.ts";
import { type Clock, isParked, type RunRecord } from "./runs/types.ts";
import type { RunsService } from "./runs.ts";
import type { SecretsService } from "./secrets.ts";
import { visibleSessions } from "./sessions.ts";
import { buildPeerEnvelope } from "./speaker-envelope.ts";
import { isTeamProposal, proposalOf } from "./teams/proposal.ts";
import { type Principal, SYSTEM_PRINCIPAL } from "./workspaces.ts";

export type { RequestRecord } from "./requests/records.ts";

const id = z.string().min(1).max(200);
export const pendingInputSchema = z.strictObject({ sessionId: id.optional() });
export const rulesListInputSchema = z.strictObject({ agentId: id });
export const ruleKeyInputSchema = rulesListInputSchema.extend({ toolKey: id });
export const ruleSetInputSchema = ruleKeyInputSchema.extend({
  mode: z.enum(TOOL_RULE_MODES),
});
/** The levels a person picks. `custom` is what an agent with its own rules reads as. */
export const askLevelSetInputSchema = rulesListInputSchema.extend({
  level: z.enum(["rarely", "outside", "everything"]),
});
/** As long as a message a peer may send, so an answer is never refused for its length alone. */
const PEER_ANSWER_MAX = 30_000;
const ALWAYS_ALLOW_OWNER_ONLY =
  "Only the agent's owner can always allow this. Allow it once instead.";
const UNKNOWN_PEER_HOST = "unknown host";

export const peerAnswerInputSchema = z.strictObject({
  requestId: id,
  text: z.string().trim().min(1).max(PEER_ANSWER_MAX),
});

const peerHost = (origin: string | null): string => {
  try {
    return origin === null ? UNKNOWN_PEER_HOST : new URL(origin).host;
  } catch {
    return UNKNOWN_PEER_HOST;
  }
};
export const webAnswerInputSchema = z.union([
  approvalAnswerSchema.extend({ requestId: id }),
  questionAnswerSchema.extend({ requestId: id }),
  browserGrantAnswerSchema.omit({ grantEpoch: true }).extend({ requestId: id }),
]);

/** The answers so far to a decision queue. They may cover only some of its questions. */
export const answerDecisionsInputSchema = decisionsAnswerSchema.extend({
  requestId: id,
});
export const dismissDecisionsInputSchema = z.strictObject({ requestId: id });

/** What an agent raises. The service gives each question its id, `q1` to `q8`. */
export const openDecisionsInputSchema = z.strictObject({
  questions: z
    .array(decisionSchema.omit({ id: true }))
    .min(1)
    .max(DECISIONS_MAX),
  runId: id,
});

/** Longest answer a person may type to a question that allows free text. */
const DECISION_TEXT_MAX = 4000;
/** Tries to add an answer when another member's answer lands between our read and write. */
const ANSWER_ATTEMPTS = 3;

/** A decision queue takes partial answers, so it has its own procedure. */
const refuseDecisions = (row: RequestRow) => {
  if (row.kind === "decisions") {
    throw new ServiceError(
      "invalid",
      "A decision queue is answered with answerDecisions"
    );
  }
};

const TTL = {
  approval: APPROVAL_TTL_MS,
  browser_grant: APPROVAL_TTL_MS,
  decisions: DECISIONS_TTL_MS,
  question: QUESTION_TTL_MS,
  takeover: TAKEOVER_TTL_MS,
};
const WAIT_POLL_MS = 500;
const ended = [
  "run.finished",
  "run.failed",
  "run.cancelled",
  "run.interrupted",
];

/** The `computer.takeover_requested` payload of a takeover of a computer, or null for any other request. */
const computerTakeoverOf = (row: {
  display: string;
  id: string;
  kind: string;
}): ComputerTakeoverRequestedPayload | null => {
  if (row.kind !== "takeover") {
    return null;
  }
  const { target, reason } = takeoverDisplaySchema.parse(
    JSON.parse(row.display)
  );
  return target.kind === "computer"
    ? { machineId: target.machineId, reason, requestId: row.id }
    : null;
};

/** The browser an agent's settings select, for a takeover of its browser. */
const browserBackendOfAgent = (agent: AgentRecord) => {
  const config = agent.runtimeConfig as Record<string, unknown>;
  return browserBackendOf(
    (config[BROWSER_LOCATION_KEY] as BrowserLocation | undefined) ??
      BROWSER_SETTINGS_DEFAULTS[BROWSER_LOCATION_KEY],
    (config[BROWSER_MODE_KEY] as BrowserMode | undefined) ??
      BROWSER_SETTINGS_DEFAULTS[BROWSER_MODE_KEY]
  );
};

/**
 * A persistent rule on a browser tool is written only by a member on a
 * browser session (browser-control "Approvals and requests" rule 7): never an
 * OAuth client, API key or desk key acting for them.
 */
const requireBrowserRuleSession = (principal: Principal, toolKey: string) => {
  if (
    browserToolOfKey(toolKey) &&
    !(principal.kind === "user" && principal.via === "session")
  ) {
    throw new ForbiddenError("requests.browser_rule");
  }
};

const FILL_SECRET_ALWAYS =
  "Filling a secret can't be always allowed. Allow it once instead.";

/** `fill_secret` is asked about every time (rule 6): no standing allow. */
const refuseStandingAllow = (toolKey: string | null, mode: string) => {
  const tool = toolKey ? browserToolOfKey(toolKey) : null;
  if (tool && mode === "allow" && !browserToolSpec(tool).alwaysAllowable) {
    throw new ServiceError("invalid", FILL_SECRET_ALWAYS);
  }
};

export const createRequestsService = ({
  atomic,
  browserIntents,
  clock,
  db,
  events,
  runs,
  secrets,
  guestPresence,
  runTokenKey,
  takeoverHolder,
}: {
  /** Turns the intents the browser gate staged for a request live once a person allows it. */
  browserIntents?: Pick<BrowserIntents, "activate" | "void">;
  runTokenKey?: string;
  guestPresence?: (scope: {
    artifactId: string;
    workspaceId: string;
  }) => Promise<boolean>;
  atomic: Atomic;
  clock: Clock;
  db: Database;
  events: EventsService;
  runs: RunsService;
  secrets: Pick<SecretsService, "maskerFor">;
  /** The member holding a takeover's lease, or null when only any member may close it. */
  takeoverHolder?: (target: TakeoverTarget) => Promise<string | null>;
}) => {
  // Hand-back and cancel of a held browser takeover come only from its holder.
  const refuseOtherHolder = async (userId: string, row: RequestRow) => {
    if (row.kind !== "takeover") {
      return;
    }
    const { target } = takeoverDisplaySchema.parse(JSON.parse(row.display));
    const holder =
      target.kind === "browser" &&
      target.backend === "machine" &&
      row.answeredBy
        ? row.answeredBy
        : ((await takeoverHolder?.(target)) ?? null);
    if (holder !== null && holder !== userId) {
      throw new ForbiddenError("takeover.hand_back");
    }
  };
  const requireRun = async (principal: Principal, runId: string) => {
    const run = await loadRun(
      db,
      runId,
      principal.kind === "system" ? undefined : principal.workspaceId
    );
    if (!run) {
      throw new ServiceError("not_found", "Run not found");
    }
    authorize(principal, "requests.read", {
      id: run.id,
      kind: "run",
      workspaceId: run.workspaceId,
    });
    if (run.scopeArtifactId) {
      await runs.authorizeScopedRun(principal, run.id);
    }
    return run;
  };
  const writer = (principal: Principal, run: RunRecord) => {
    authorize(principal, "requests.write", {
      id: run.id,
      kind: "run",
      workspaceId: run.workspaceId,
    });
    if (
      !(
        principal.kind === "system" ||
        (principal.kind === "run" &&
          principal.runId === run.id &&
          principal.agentId === run.agentId &&
          ["running", "waiting"].includes(run.status)) ||
        (principal.kind === "machine" && principal.machineId === run.claimedBy)
      )
    ) {
      throw new ForbiddenError("requests.write");
    }
  };
  const visible = async (principal: Principal, sessionId: string) => {
    if (principal.kind !== "user") {
      throw new ForbiddenError("requests.answer");
    }
    const [session] = await db
      .select({ id: sessions.id })
      .from(sessions)
      .where(
        and(
          eq(sessions.id, sessionId),
          await visibleSessions(db, principal, clock.now().toISOString())
        )
      );
    if (!session) {
      throw new ServiceError("not_found", "Request not found");
    }
  };
  const requireRequest = async (principal: Principal, requestId: string) => {
    const [row] = await db
      .select()
      .from(runRequests)
      .where(
        and(
          eq(runRequests.id, requestId),
          principal.kind === "user"
            ? routedToMember(principal.userId)
            : undefined,
          principal.kind === "system"
            ? undefined
            : eq(runRequests.workspaceId, principal.workspaceId)
        )
      );
    if (!row) {
      throw new ServiceError("not_found", "Request not found");
    }
    const run = await requireRun(principal, row.runId);
    if (principal.kind === "user") {
      await visible(principal, run.sessionId);
    } else {
      writer(principal, run);
    }
    return { row, run };
  };
  const announce = (
    row: RequestRow,
    type: EventInput["type"],
    payload: Record<string, unknown> = {},
    userId?: string,
    peerConnectionId?: string
  ) =>
    events.append({
      actor: announcer(row, userId, peerConnectionId),
      agentId: row.agentId,
      payload: { requestId: row.id, ...payload },
      runId: row.runId,
      sessionId: row.sessionId,
      type,
      workspaceId: row.workspaceId,
    });
  const announcer = (
    row: RequestRow,
    userId?: string,
    peerConnectionId?: string
  ): { id: string; kind: "agent" | "peer" | "user" } => {
    if (peerConnectionId) {
      return { id: peerConnectionId, kind: "peer" };
    }
    return userId
      ? { id: userId, kind: "user" }
      : { id: row.agentId, kind: "agent" };
  };
  const ruleAgent = async (principal: Principal, agentId: string) => {
    if (principal.kind !== "user") {
      throw new ForbiddenError("requests.rules");
    }
    authorize(principal, "requests.rules", {
      id: agentId,
      kind: "agent",
      workspaceId: principal.workspaceId,
    });
    const agent = await findAgent(db, {
      id: agentId,
      workspaceId: principal.workspaceId,
    });
    if (!agent) {
      throw new ServiceError("not_found", "Agent not found");
    }
    return { agent, user: principal };
  };
  const listRules = async (
    principal: Principal,
    raw: z.input<typeof rulesListInputSchema>
  ) => {
    const input = rulesListInputSchema.parse(raw);
    const { agent } = await ruleAgent(principal, input.agentId);
    return await db
      .select()
      .from(agentToolRules)
      .where(
        and(
          eq(agentToolRules.agentId, agent.id),
          eq(agentToolRules.workspaceId, agent.workspaceId)
        )
      )
      .orderBy(agentToolRules.toolKey);
  };
  const askLevel = async (
    principal: Principal,
    raw: z.input<typeof rulesListInputSchema>
  ) => {
    const input = rulesListInputSchema.parse(raw);
    const { agent } = await ruleAgent(principal, input.agentId);
    const [row] = await db
      .select({ level: agents.askLevel })
      .from(agents)
      .where(
        and(eq(agents.id, agent.id), eq(agents.workspaceId, agent.workspaceId))
      )
      .limit(1);
    return row?.level ?? "custom";
  };
  /** Rules stay as they are: they override the new level the way they did the old one. */
  const setAskLevel = async (
    principal: Principal,
    raw: z.input<typeof askLevelSetInputSchema>
  ) => {
    const input = askLevelSetInputSchema.parse(raw);
    const { agent, user } = await ruleAgent(principal, input.agentId);
    requireAgentOwnerOrAdmin(user, agent, "requests.set_ask_level");
    await atomic([
      db
        .update(agents)
        .set({ askLevel: input.level })
        .where(
          and(
            eq(agents.id, agent.id),
            eq(agents.workspaceId, agent.workspaceId)
          )
        ),
    ]);
    await events.append({
      actor: { id: user.userId, kind: "user" },
      agentId: agent.id,
      payload: input,
      type: "tool_rule.changed",
      workspaceId: agent.workspaceId,
    });
  };
  /** Unchecked: callers must check who may change rules first. */
  const putRule = async (
    principal: Principal,
    raw: z.input<typeof ruleSetInputSchema>
  ) => {
    const input = ruleSetInputSchema.parse(raw);
    requireBrowserRuleSession(principal, input.toolKey);
    refuseStandingAllow(input.toolKey, input.mode);
    const { agent, user } = await ruleAgent(principal, input.agentId);
    const row = {
      ...input,
      id: ulid(),
      updatedAt: clock.now().toISOString(),
      updatedBy: user.userId,
      workspaceId: agent.workspaceId,
    };
    await atomic([
      db
        .insert(agentToolRules)
        .values(row)
        .onConflictDoUpdate({
          set: {
            mode: row.mode,
            updatedAt: row.updatedAt,
            updatedBy: row.updatedBy,
          },
          target: [agentToolRules.agentId, agentToolRules.toolKey],
        }),
    ]);
    await events.append({
      actor: { id: user.userId, kind: "user" },
      agentId: agent.id,
      payload: input,
      type: "tool_rule.changed",
      workspaceId: agent.workspaceId,
    });
  };
  const setRule = async (
    principal: Principal,
    raw: z.input<typeof ruleSetInputSchema>
  ) => {
    const input = ruleSetInputSchema.parse(raw);
    const { agent, user } = await ruleAgent(principal, input.agentId);
    requireAgentOwnerOrAdmin(user, agent, "requests.set_rule");
    await putRule(principal, input);
  };
  /** Allow once and deny are for any member, but a standing rule is the owner's call. */
  const requireAlwaysAllowRight = async (
    principal: Principal,
    agentId: string
  ) => {
    const { agent, user } = await ruleAgent(principal, agentId);
    if (!isAgentOwnerOrAdmin(user, agent)) {
      throw new ServiceError(
        "invalid",
        ALWAYS_ALLOW_OWNER_ONLY,
        ERROR_REASON.alwaysAllowOwnerOnly
      );
    }
  };
  /**
   * For callers that run after `answer` closed a request. `answer` has already
   * refused anyone but the owner or an admin, so this checks nothing; the mail
   * release has no admin flag to check with.
   */
  const recordAlwaysAllow = (
    principal: Principal,
    input: { agentId: string; toolKey: string }
  ) => putRule(principal, { ...input, mode: "allow" });
  const removeRule = async (
    principal: Principal,
    raw: z.input<typeof ruleKeyInputSchema>
  ) => {
    const input = ruleKeyInputSchema.parse(raw);
    requireBrowserRuleSession(principal, input.toolKey);
    const { agent, user } = await ruleAgent(principal, input.agentId);
    requireAgentOwnerOrAdmin(user, agent, "requests.remove_rule");
    await db
      .delete(agentToolRules)
      .where(
        and(
          eq(agentToolRules.agentId, agent.id),
          eq(agentToolRules.toolKey, input.toolKey),
          eq(agentToolRules.workspaceId, agent.workspaceId)
        )
      );
    await events.append({
      actor: { id: user.userId, kind: "user" },
      agentId: agent.id,
      payload: { ...input, mode: null },
      type: "tool_rule.changed",
      workspaceId: agent.workspaceId,
    });
  };
  const guestsPresent = async (run: RunRecord) => {
    const [session] = await db
      .select()
      .from(sessions)
      .where(
        and(
          eq(sessions.id, run.sessionId),
          eq(sessions.workspaceId, run.workspaceId)
        )
      )
      .limit(1);
    if (session?.origin !== "artifact" || !session.externalKey) {
      return false;
    }
    const [sourceVisible] = await db
      .select({ id: sessions.id })
      .from(sessions)
      .where(
        and(
          eq(sessions.id, run.sessionId),
          await visibleSessions(
            db,
            {
              agentId: run.agentId,
              kind: "run",
              runId: run.id,
              workspaceId: run.workspaceId,
            },
            clock.now().toISOString()
          )
        )
      )
      .limit(1);
    if (!sourceVisible) {
      throw new ForbiddenError("requests.sourceUnavailable");
    }
    return (
      !guestPresence ||
      (await guestPresence({
        artifactId: session.externalKey,
        workspaceId: run.workspaceId,
      }))
    );
  };
  /**
   * A run a peer started, one it handed work to, or a wake carrying its answer
   * asks for every tool while that peer's connection has `tool_policy = ask`.
   * The whole chain counts: one link that asks, or has ended, makes the run ask.
   * A peer's text is outside input, so a connection that is gone or ended asks
   * too: only an active connection set to `agent_rules` opens the agent's own
   * rules.
   */
  const peerAsksEveryTool = async (run: RunRecord): Promise<boolean> => {
    const connectionIds = await peerRootsOf(db, run);
    if (connectionIds.length === 0) {
      return false;
    }
    const trusting = await db
      .select({ id: a2aConnections.id })
      .from(a2aConnections)
      .where(
        and(
          inArray(a2aConnections.id, connectionIds),
          eq(a2aConnections.workspaceId, run.workspaceId),
          eq(a2aConnections.status, "active"),
          eq(a2aConnections.toolPolicy, "agent_rules")
        )
      );
    return (
      new Set(trusting.map((row) => row.id)).size < new Set(connectionIds).size
    );
  };
  const needsApproval = async (
    principal: Principal,
    input: { runId: string; toolKey: string }
  ) => {
    const run = await requireRun(principal, input.runId);
    if (principal.kind === "user") {
      await visible(principal, run.sessionId);
    } else {
      writer(principal, run);
    }
    if (run.scopeArtifactId) {
      return true;
    }
    if (await guestsPresent(run)) {
      return true;
    }
    if (await peerAsksEveryTool(run)) {
      return true;
    }
    // The ask keys include the platform tools a switch covers (SWITCH_COVERS).
    return (
      await askKeysOf(db, { id: run.agentId, workspaceId: run.workspaceId })
    ).includes(input.toolKey);
  };
  const markRunningIfSettled = async (runId: string) => {
    const [pending] = await db
      .select({ id: runRequests.id })
      .from(runRequests)
      .where(
        and(
          eq(runRequests.runId, runId),
          eq(runRequests.status, "pending"),
          notDetachedApproval
        )
      )
      .limit(1);
    if (!pending) {
      await runs.markRunning(SYSTEM_PRINCIPAL, runId);
    }
  };
  const approvalToolKey = async (
    run: RunRecord,
    input: z.infer<typeof openInputSchema>
  ) => {
    if (input.kind !== "approval") {
      return "";
    }
    if (input.toolKey) {
      return input.toolKey;
    }
    const agent = await findAgent(db, {
      id: run.agentId,
      workspaceId: run.workspaceId,
    });
    return canonicalToolKey({
      name: input.toolName,
      runtime: agent?.runtime ?? "machine",
    });
  };
  /**
   * What a takeover hands over. A named target must exist; without one, the
   * computer when the agent has one, else its browser when that allows
   * takeover. A browser target is the run's conversation.
   */
  const takeoverTarget = async (
    run: RunRecord,
    asked: "computer" | "browser" | undefined
  ): Promise<TakeoverTarget> => {
    const agent = await findAgent(db, {
      id: run.agentId,
      workspaceId: run.workspaceId,
    });
    const computerMachineId = agent?.computerMachineId ?? null;
    const browser =
      agent !== null &&
      browserAllowsTakeover(agent.runtimeConfig as Record<string, unknown>);
    if (asked !== "browser" && computerMachineId) {
      return { kind: "computer", machineId: computerMachineId };
    }
    if (asked !== "computer" && agent && browser) {
      return {
        backend: browserBackendOfAgent(agent),
        conversationId: run.sessionId,
        kind: "browser",
      };
    }
    throw new ServiceError(
      "conflict",
      asked === "browser"
        ? "Agent's browser can't be taken over"
        : "Agent has no computer"
    );
  };
  const effectBinding = async (
    run: RunRecord,
    toolKey: string,
    input: unknown
  ) => {
    if (!runTokenKey) {
      return;
    }
    const bytes = new Uint8Array(
      await crypto.subtle.sign(
        "HMAC",
        await importRunTokenKey(runTokenKey),
        new TextEncoder().encode(
          `outbound-receipt:${canonicalEffect([run.id, toolKey, input])}`
        )
      )
    );
    return [...bytes]
      .map((byte) => byte.toString(16).padStart(2, "0"))
      .join("");
  };
  /**
   * The display of a request the browser gate opened: a tab grant, or an
   * approval with the gate's own summary. Null for any other request.
   */
  const browserDisplay = async (
    run: RunRecord,
    input: z.infer<typeof openInputSchema>,
    masker: Awaited<ReturnType<typeof secrets.maskerFor>>,
    toolKey: string
  ): Promise<RequestRecord["display"] | null> => {
    if (input.kind === "browser_grant") {
      const agent = await findAgent(db, {
        id: run.agentId,
        workspaceId: run.workspaceId,
      });
      return {
        allowedOrigins: allowlistOrigins(
          browserSettingsOf(run.agentId, agent?.runtimeConfig ?? {})
            .allowedHosts
        ),
        conversationId: run.sessionId,
        machineId: input.machineId,
        pairingCode: pairingCode(),
        reason: scrubText(masker, input.reason),
      };
    }
    if (input.kind !== "approval" || input.summary === undefined) {
      return null;
    }
    // The browser gate wrote this summary from the full input it digested.
    // The row keeps no raw input (browser-control "Approvals and requests"
    // rule 1). The summary may name an origin: the request row is the one
    // place outside an encrypted blob that may, so a person can see where the
    // agent wants to go (open item 8).
    return {
      input: {},
      ...((await peerRootsOf(db, run)).length > 0 ? { peerRun: true } : {}),
      summary: scrubText(masker, input.summary),
      toolKey,
      toolName: input.toolName,
    };
  };
  const takeoverDisplay = async (
    run: RunRecord,
    input: Extract<z.infer<typeof openInputSchema>, { kind: "takeover" }>,
    masker: Awaited<ReturnType<typeof secrets.maskerFor>>
  ) => {
    // A message from outside has no business asking a person to take over a computer.
    if ((await peerRootsOf(db, run)).length > 0) {
      throw new ServiceError(
        "conflict",
        "A takeover can't be requested in work that started with a message from a peer"
      );
    }
    return {
      reason: scrubText(masker, input.reason),
      target: await takeoverTarget(run, input.target),
    };
  };
  const prepareOpen = async (
    run: RunRecord,
    input: z.infer<typeof openInputSchema>
  ): Promise<RequestRecord["display"]> => {
    if (run.scopeArtifactId && input.kind === "takeover") {
      throw guestUnavailable();
    }
    const masker = await secrets.maskerFor(run.workspaceId, run.agentId);
    const toolKey = await approvalToolKey(run, input);
    if (input.kind === "takeover") {
      return await takeoverDisplay(run, input, masker);
    }
    const browser = await browserDisplay(run, input, masker, toolKey);
    if (browser) {
      return browser;
    }
    if (input.kind === "approval") {
      const clean = redactToolPayload(
        masker?.maskDeep(input.input) ?? input.input
      );
      const binding = await effectBinding(run, toolKey, input.input);
      const peerRun = (await peerRootsOf(db, run)).length > 0;
      return {
        ...(binding ? { effectBinding: binding } : {}),
        input: capInput(clean),
        ...(peerRun ? { peerRun: true } : {}),
        summary: approvalSummary(input.toolName, clean),
        toolKey,
        toolName: input.toolName,
      };
    }
    if (input.kind !== "question") {
      throw new ServiceError("invalid", "Unknown request kind");
    }
    return {
      questions: input.questions.map((question) => ({
        ...question,
        ...(question.choices && {
          choices: question.choices.map((choice) => scrubText(masker, choice)),
        }),
        ...(question.header !== undefined && {
          header: scrubText(masker, question.header),
        }),
        question: scrubText(masker, question.question),
      })),
    };
  };
  const insertPending = (row: RequestRow, run: RunRecord) => {
    if (run.scopeArtifactId) {
      const keys = Object.keys(
        getTableColumns(runRequests)
      ) as (keyof RequestRow)[];
      return db
        .insert(runRequests)
        .select(sql`select ${sql.join(
          keys.map((key) => sql`${row[key]}`),
          sql`, `
        )}
        where exists (select 1 from ${runRows} where ${runRows.id} = ${run.id} and ${currentGuestRun(clock.now().toISOString())})`)
        .onConflictDoNothing({
          target: [runRequests.runId, runRequests.toolUseId],
        })
        .returning();
    }
    if (row.kind !== "takeover") {
      return db
        .insert(runRequests)
        .values(row)
        .onConflictDoNothing({
          target: [runRequests.runId, runRequests.toolUseId],
        })
        .returning();
    }
    // Test exclusivity in the insert statement so concurrent runtimes cannot
    // both open a takeover. One is pending per computer, whichever agent asks:
    // several agents may share a computer, and a person takes one screen. A
    // browser target is one per conversation, whichever backend.
    const keys = Object.keys(
      getTableColumns(runRequests)
    ) as (keyof RequestRow)[];
    return db
      .insert(runRequests)
      .select(sql`select ${sql.join(
        keys.map((key) => sql`${row[key]}`),
        sql`, `
      )}
      where not exists (select 1 from ${runRequests} where ${runRequests.workspaceId} = ${row.workspaceId} and ${runRequests.kind} = 'takeover' and ${runRequests.status} = 'pending' and json_extract(${runRequests.display}, '$.target.kind') = json_extract(${row.display}, '$.target.kind') and coalesce(json_extract(${runRequests.display}, '$.target.machineId'), json_extract(${runRequests.display}, '$.target.conversationId')) = coalesce(json_extract(${row.display}, '$.target.machineId'), json_extract(${row.display}, '$.target.conversationId')))`)
      .onConflictDoNothing({
        target: [runRequests.runId, runRequests.toolUseId],
      })
      .returning();
  };
  const pendingConflict = (run: RunRecord) =>
    run.scopeArtifactId
      ? guestUnavailable()
      : new ServiceError(
          "conflict",
          "A person is already being asked to take over this computer. Wait for that to finish."
        );

  /** A question from a run a peer set going lapses sooner than a member's, so a peer cannot hold the agent for a day. */
  const ttlOf = async (
    run: RunRecord,
    kind: keyof typeof TTL
  ): Promise<number> =>
    kind === "question" && (await peerRootOf(db, run)) !== null
      ? PEER_QUESTION_TTL_MS
      : TTL[kind];

  const askedAgentOf = (run: RunRecord, options: { agentId?: string }) =>
    options.agentId ?? run.agentId;

  const announceOpened = async (
    row: RequestRow,
    display: RequestRecord["display"]
  ) => {
    const [broadcast] = await db
      .select({ id: runRequests.id })
      .from(runRequests)
      .where(and(eq(runRequests.id, row.id), broadcastableRequest));
    await announce(row, "request.opened", {
      ...(broadcast ? { display: eventDisplay(row.kind, display) } : {}),
      expiresAt: row.expiresAt,
      kind: row.kind,
      toolKey: row.toolKey,
      toolName: row.toolName,
      toolUseId: row.toolUseId,
    });
    const takeoverRequested = computerTakeoverOf(row);
    if (takeoverRequested) {
      await announce(row, "computer.takeover_requested", {
        ...takeoverRequested,
      });
    }
  };
  const open = async (
    principal: Principal,
    raw: z.input<typeof openInputSchema>,
    // `agentId` asks the request of another agent than the run's own, so a
    // lead's proposal reaches the member's owner (TM.4).
    options: { agentId?: string; ttlMs?: number } = {}
  ) => {
    const input = openInputSchema.parse(raw);
    const run = await requireRun(principal, input.runId);
    writer(principal, run);
    const key = and(
      eq(runRequests.runId, run.id),
      eq(runRequests.toolUseId, input.toolUseId)
    );
    const [existing] = await db.select().from(runRequests).where(key);
    if (existing) {
      return requestRecord(existing);
    }
    if (!["running", "waiting"].includes(run.status)) {
      throw new ServiceError("conflict", "Run is not running");
    }
    const display = await prepareOpen(run, input);
    const toolKey = "toolKey" in display ? display.toolKey : null;
    const now = clock.now();
    const [row] = await insertPending(
      {
        agentId: askedAgentOf(run, options),
        answer: null,
        answeredAt: null,
        answeredBy: null,
        answeredVia: null,
        createdAt: now.toISOString(),
        deliveredAt: null,
        display: JSON.stringify(display),
        expiresAt: new Date(
          now.getTime() + (options.ttlMs ?? (await ttlOf(run, input.kind)))
        ).toISOString(),
        id: ulid(),
        kind: input.kind,
        // The runtime's own question texts, unmasked on purpose: answers come
        // back keyed by them, so a masked key would leave the agent with no
        // answer. `display` is the masked copy. Every write that settles the
        // request sets this to null (SE.5).
        questionKeys:
          input.kind === "question"
            ? JSON.stringify(input.questions.map(({ question }) => question))
            : null,
        runId: run.id,
        sessionId: run.sessionId,
        slackMessage: null,
        status: "pending",
        toolKey: input.kind === "approval" ? toolKey : null,
        toolName:
          input.kind === "takeover" ? "request_human_takeover" : input.toolName,
        toolUseId: input.toolUseId,
        workspaceId: run.workspaceId,
      },
      run
    );
    if (!row) {
      const [winner] = await db.select().from(runRequests).where(key);
      if (!winner) {
        throw pendingConflict(run);
      }
      return requestRecord(winner);
    }
    await announceOpened(row, display);
    await notifyGrant(row);
    await waitForRuntime(row);
    return requestRecord(row);
  };
  const waitForRuntime = async (row: RequestRow) => {
    // Mail and promote approvals outlive the run; the tool returns immediately.
    if (isDetachedApproval(row)) {
      return;
    }
    await runs.markWaiting(SYSTEM_PRINCIPAL, row.runId);
    // An append listener may already have answered; reconcile its state.
    await markRunningIfSettled(row.runId);
  };
  const mayResume = async (row: RequestRow) => {
    const run = await loadRun(db, row.runId, row.workspaceId);
    if (!run?.scopeArtifactId) {
      return true;
    }
    try {
      await runs.authorizeScopedRun(SYSTEM_PRINCIPAL, run.id);
      return true;
    } catch (error) {
      if (error instanceof ForbiddenError) {
        return false;
      }
      throw error;
    }
  };
  /**
   * Whether the daemon may end its turn on this run's question: the answer
   * then comes as a follow-up run, so the machine's lane is free meanwhile. Only
   * a plain run on a machine. Work a peer set going, a hand-off child, a
   * subagent and a guest's run keep waiting, since something is waiting on each.
   */
  const defersQuestion = async (
    principal: Principal,
    runId: string
  ): Promise<boolean> => {
    const run = await requireRun(principal, runId);
    writer(principal, run);
    return (
      principal.kind === "machine" &&
      run.claimedBy === principal.machineId &&
      (await runDefersQuestions(db, run))
    );
  };
  /**
   * Starts the run that carries answers back to an agent whose run has ended: a
   * follow-up in the same session, with the run's actor, delegation and place
   * in the tree. `key` makes the start once-only, and the pause hold lets it
   * through, since the cap never kills a task. A refused start is logged and
   * the answers stay on their requests, so it never fails a person's answer.
   */
  const startFollowUp = async (run: RunRecord, key: string, text: string) => {
    const [session] = await db
      .select({ origin: sessions.origin })
      .from(sessions)
      .where(eq(sessions.id, run.sessionId))
      .limit(1);
    if (!session) {
      console.error(
        "The session of a run with answers waiting is gone",
        run.id
      );
      return;
    }
    try {
      await runs.startRun(
        SYSTEM_PRINCIPAL,
        {
          agentId: run.agentId,
          input: { text },
          reply: run.reply,
          requestId: `${QUESTION_ANSWER_PREFIX}${key}`,
          session: {
            origin: session.origin as Parameters<
              RunsService["startRun"]
            >[1]["session"]["origin"],
          },
        },
        { continuationOf: run, sessionId: run.sessionId }
      );
    } catch (error) {
      console.error("Starting the follow-up of a run failed", run.id, error);
    }
  };
  /**
   * A parked run's questions have all closed: it ends, and a follow-up run in
   * the same session carries the answers. The run's end is decided by one
   * conditional write, so a second caller, such as a second answer or the
   * listener that fires when the run parks, starts nothing.
   */
  const continueParked = async (run: RunRecord) => {
    const [pending] = await db
      .select({ id: runRequests.id })
      .from(runRequests)
      .where(
        and(
          eq(runRequests.runId, run.id),
          eq(runRequests.status, "pending"),
          notDetachedApproval
        )
      )
      .limit(1);
    if (pending) {
      return;
    }
    const settled = await runs.settleParkedRun(SYSTEM_PRINCIPAL, run.id);
    if (!settled) {
      return;
    }
    const asked = await db
      .select()
      .from(runRequests)
      .where(
        and(
          eq(runRequests.runId, settled.id),
          eq(runRequests.workspaceId, settled.workspaceId),
          eq(runRequests.kind, "question")
        )
      )
      .orderBy(runRequests.createdAt, runRequests.id);
    // The answers are what the person typed. The follow-up's input is stored and
    // shown as an event, so the agent's granted secret values are masked in it.
    const masker = await secrets.maskerFor(
      settled.workspaceId,
      settled.agentId
    );
    await startFollowUp(
      settled,
      settled.id,
      questionWakeText(asked, (line) => masker?.mask(line) ?? line)
    );
  };
  runs.onParked(continueParked);
  /**
   * A closed decision queue goes back to its agent as a follow-up run, so the
   * agent is never parked on it. A dismissed queue says nothing: the agent may
   * raise its questions again when it needs the answers.
   */
  const wakeAfterDecisions = async (row: RequestRow) => {
    if (row.status !== "answered" && row.status !== "expired") {
      return;
    }
    const run = await loadRun(db, row.runId, row.workspaceId);
    // A cancelled run's work is over, so its answers start nothing.
    if (!run || run.status === "cancelled") {
      return;
    }
    const masker = await secrets.maskerFor(row.workspaceId, row.agentId);
    await startFollowUp(
      run,
      row.id,
      decisionsWakeText(row, (line) => masker?.mask(line) ?? line)
    );
  };
  const resume = async (row: RequestRow) => {
    if (isDecisionsRequest(row)) {
      await wakeAfterDecisions(row);
      return;
    }
    if (isDetachedApproval(row)) {
      return;
    }
    if (!(await mayResume(row))) {
      return;
    }
    const run = await loadRun(db, row.runId, row.workspaceId);
    if (run && isParked(run)) {
      await continueParked(run);
      return;
    }
    await markRunningIfSettled(row.runId);
    // Each closed request needs delivery even while another keeps the run waiting.
    await runs.resumeRequest(SYSTEM_PRINCIPAL, row.runId, requestRecord(row));
  };
  /**
   * An agent raises several decisions as one card. It returns at once and the
   * run is never held: the request is detached (see `isDecisionsRequest`), and
   * its answers come back as a follow-up run when it closes. The same questions
   * raised again by the same run while the card is open give the card back, so a retried call
   * adds no second one; once it is dismissed or closed, they raise a new card.
   */
  const openDecisions = async (
    principal: Principal,
    raw: z.input<typeof openDecisionsInputSchema>
  ): Promise<RequestRecord> => {
    const input = openDecisionsInputSchema.parse(raw);
    const run = await requireRun(principal, input.runId);
    writer(principal, run);
    if (!["running", "waiting"].includes(run.status)) {
      throw new ServiceError("conflict", "Run is not running");
    }
    if (!(await runTakesFollowUp(db, run))) {
      throw new ServiceError(
        "conflict",
        "This run can't raise decisions, because nothing could carry the answers back to it. Ask in the conversation instead."
      );
    }
    const masker = await secrets.maskerFor(run.workspaceId, run.agentId);
    const display = decisionsDisplaySchema.parse({
      questions: input.questions.map((question, index) => ({
        ...question,
        id: `q${index + 1}`,
        options: question.options.map((option) => scrubText(masker, option)),
        text: scrubText(masker, question.text),
      })),
    });
    const [raised] = await db
      .select()
      .from(runRequests)
      .where(
        and(
          eq(runRequests.runId, run.id),
          eq(runRequests.kind, "decisions"),
          eq(runRequests.status, "pending"),
          gt(runRequests.expiresAt, clock.now().toISOString()),
          eq(runRequests.display, JSON.stringify(display))
        )
      )
      .limit(1);
    if (raised) {
      return requestRecord(raised);
    }
    const now = clock.now();
    const [row] = await insertPending(
      {
        agentId: run.agentId,
        answer: null,
        answeredAt: null,
        answeredBy: null,
        answeredVia: null,
        createdAt: now.toISOString(),
        deliveredAt: null,
        display: JSON.stringify(display),
        expiresAt: new Date(
          now.getTime() + (await ttlOf(run, "decisions"))
        ).toISOString(),
        id: ulid(),
        kind: "decisions",
        questionKeys: null,
        runId: run.id,
        sessionId: run.sessionId,
        slackMessage: null,
        status: "pending",
        toolKey: null,
        toolName: DECISIONS_TOOL,
        toolUseId: `${DECISIONS_TOOL_USE_PREFIX}${ulid()}`,
        workspaceId: run.workspaceId,
      },
      run
    );
    if (!row) {
      throw new ServiceError("conflict", "The decisions could not be raised");
    }
    await announce(row, "request.opened", {
      display: eventDisplay(row.kind, display),
      expiresAt: row.expiresAt,
      kind: row.kind,
      toolKey: row.toolKey,
      toolName: row.toolName,
      toolUseId: row.toolUseId,
    });
    return requestRecord(row);
  };
  /** The same two checks `answer` makes in its write, so a member who lost sight of the session in the meantime changes nothing. */
  const answerableBy = async (
    principal: Extract<Principal, { kind: "user" }>
  ) =>
    and(
      inArray(
        runRequests.runId,
        db
          .select({ id: runRows.id })
          .from(runRows)
          .where(currentGuestRun(clock.now().toISOString()))
      ),
      inArray(
        runRequests.sessionId,
        db
          .select({ id: sessions.id })
          .from(sessions)
          .where(
            await visibleSessions(db, principal, clock.now().toISOString())
          )
      ),
      routedToMember(principal.userId)
    );
  /** A decision queue a member may still change: pending, not past its time, and of the kind. */
  const openQueueOf = (row: RequestRow) => {
    if (row.kind !== "decisions") {
      throw new ServiceError("invalid", "This request is not a decision queue");
    }
    if (
      row.status !== "pending" ||
      row.expiresAt <= clock.now().toISOString()
    ) {
      throw new ServiceError("conflict", "These decisions are already closed");
    }
    return decisionsDisplaySchema.parse(JSON.parse(row.display));
  };
  /** The answers a person sent, each an option of its question or, where the question allows it, typed text. */
  const checkedDecisions = (
    display: z.infer<typeof decisionsDisplaySchema>,
    sent: z.infer<typeof decisionsAnswerSchema>["decisions"]
  ): Record<string, string> => {
    const entries = Object.entries(sent);
    if (entries.length === 0) {
      throw new ServiceError("invalid", "Answer at least one question");
    }
    return Object.fromEntries(
      entries.map(([questionId, value]) => {
        const question = display.questions.find(
          ({ id: qid }) => qid === questionId
        );
        if (!question) {
          throw new ServiceError("invalid", `No question ${questionId}`);
        }
        const text = value.trim();
        const typed = question.freeText && !question.options.includes(text);
        if (!(question.options.includes(text) || typed)) {
          throw new ServiceError(
            "invalid",
            `${text} is not an option for question ${questionId}`
          );
        }
        if (text.length === 0 || text.length > DECISION_TEXT_MAX) {
          throw new ServiceError(
            "invalid",
            `An answer is one to ${DECISION_TEXT_MAX} characters`
          );
        }
        return [questionId, text];
      })
    );
  };
  /**
   * One write of a person's answers onto the queue's answers so far (a later
   * answer to a question replaces the earlier one). It closes the request when
   * every question has an answer. It is conditional on the answers it read, so
   * it returns null when another write got there first.
   */
  const writeDecisions = async (
    principal: Extract<Principal, { kind: "user" }>,
    row: RequestRow,
    display: z.infer<typeof decisionsDisplaySchema>,
    sent: Record<string, string>,
    via: AnswerSurface
  ) => {
    const given = row.answer
      ? decisionsAnswerSchema.parse(JSON.parse(row.answer)).decisions
      : {};
    const all = { ...given, ...sent };
    const complete = display.questions.every(({ id: qid }) => qid in all);
    const [saved] = await db
      .update(runRequests)
      .set({
        answer: JSON.stringify({ decisions: all }),
        answeredBy: principal.userId,
        answeredVia: via,
        ...(complete
          ? { answeredAt: clock.now().toISOString(), status: "answered" }
          : {}),
      })
      .where(
        and(
          eq(runRequests.id, row.id),
          eq(runRequests.status, "pending"),
          row.answer === null
            ? isNull(runRequests.answer)
            : eq(runRequests.answer, row.answer),
          await answerableBy(principal)
        )
      )
      .returning();
    return saved ? { all, complete, saved } : null;
  };
  /**
   * A person answers some of a queue's questions and leaves the others. The
   * request closes with the last answer, and then the agent's follow-up
   * starts. Two members answering at once both land, and only one write
   * closes the request. `via` is the surface the person answered on.
   */
  const answerDecisions = async (
    principal: Principal,
    raw: z.input<typeof answerDecisionsInputSchema>,
    via: AnswerSurface = "web"
  ): Promise<RequestRecord> => {
    const input = answerDecisionsInputSchema.parse(raw);
    const { row: first } = await requireRequest(principal, input.requestId);
    if (principal.kind !== "user") {
      throw new ForbiddenError("requests.answer");
    }
    const display = openQueueOf(first);
    const sent = checkedDecisions(display, input.decisions);
    let row = first;
    for (let attempt = 1; attempt <= ANSWER_ATTEMPTS; attempt += 1) {
      // biome-ignore lint/performance/noAwaitInLoops: a retry follows the write it lost to
      const written = await writeDecisions(principal, row, display, sent, via);
      if (written) {
        const masker = await secrets.maskerFor(
          written.saved.workspaceId,
          written.saved.agentId
        );
        if (written.complete) {
          await announce(
            written.saved,
            "request.answered",
            {
              ...scrubAnswer({ decisions: written.all }, masker),
              answeredBy: principal.userId,
              kind: written.saved.kind,
              via,
            },
            principal.userId
          );
          await resume(written.saved);
        }
        return scrubbedRecord(written.saved, masker);
      }
      // Lost to another answer or to a close: read what is there now.
      const [latest] = await db
        .select()
        .from(runRequests)
        .where(eq(runRequests.id, row.id));
      if (!latest) {
        throw new ServiceError("not_found", "Request not found");
      }
      openQueueOf(latest);
      row = latest;
    }
    throw new ServiceError(
      "conflict",
      "Someone else answered at the same time. Try again."
    );
  };
  /**
   * Dismissing hides the card: the request is cancelled, the answers given so
   * far stay on its row, and the agent hears nothing. It may raise the
   * questions again when it needs them, which opens a new card.
   */
  const dismissDecisions = async (
    principal: Principal,
    raw: z.input<typeof dismissDecisionsInputSchema>
  ): Promise<RequestRecord> => {
    const input = dismissDecisionsInputSchema.parse(raw);
    const { row } = await requireRequest(principal, input.requestId);
    if (principal.kind !== "user") {
      throw new ForbiddenError("requests.answer");
    }
    openQueueOf(row);
    const [closed] = await db
      .update(runRequests)
      .set({ status: "cancelled" })
      .where(
        and(
          eq(runRequests.id, row.id),
          eq(runRequests.status, "pending"),
          await answerableBy(principal)
        )
      )
      .returning();
    if (!closed) {
      throw new ServiceError("conflict", "These decisions are already closed");
    }
    await announce(closed, "request.cancelled", {}, principal.userId);
    return scrubbedRecord(
      closed,
      await secrets.maskerFor(closed.workspaceId, closed.agentId)
    );
  };
  /**
   * A lead's proposal is decided by the member's owner or an admin, not by
   * any member who can see the card: the answer applies a change to the member.
   */
  const requireProposalApprover = async (
    principal: Extract<Principal, { kind: "user" }>,
    row: RequestRow
  ) => {
    const proposal = proposalOf(JSON.parse(row.display));
    const agent = proposal
      ? await findAgent(db, {
          id: proposal.agentId,
          workspaceId: row.workspaceId,
        })
      : null;
    if (!agent) {
      throw new ServiceError("not_found", "Agent not found");
    }
    requireAgentOwnerOrAdmin(principal, agent, "teams.approve_change");
  };
  const checkProposalAnswer = async (
    principal: Extract<Principal, { kind: "user" }>,
    row: RequestRow,
    parsed: z.infer<(typeof answerSchemas)[RequestRow["kind"]]>
  ) => {
    if (!isTeamProposal(row)) {
      return;
    }
    await requireProposalApprover(principal, row);
    if ("decision" in parsed && parsed.decision === "always_allow") {
      throw new ServiceError(
        "invalid",
        "Always allow can't be set for a proposed change. Allow it once instead."
      );
    }
  };
  /** Checks a member's decision may stand before it is stored. */
  const checkDecision = async (
    principal: Extract<Principal, { kind: "user" }>,
    row: RequestRow,
    parsed: z.infer<(typeof answerSchemas)[RequestRow["kind"]]>
  ) => {
    await checkProposalAnswer(principal, row, parsed);
    if ("decision" in parsed && parsed.decision === "always_allow") {
      await checkAlwaysAllow(principal, row);
    }
  };
  /** Who may turn an answer into a standing allow rule, and on what. */
  const checkAlwaysAllow = async (principal: Principal, row: RequestRow) => {
    refuseStandingAllow(row.toolKey, "allow");
    if (row.toolKey) {
      requireBrowserRuleSession(principal, row.toolKey);
    }
    await requireAlwaysAllowRight(principal, row.agentId);
    const run = await loadRun(db, row.runId, row.workspaceId);
    if (run && (await peerRootsOf(db, run)).length > 0) {
      throw new ServiceError(
        "invalid",
        "Always allow can't be set from work that started with a message from a peer. Allow it once instead."
      );
    }
  };
  /**
   * A member allows a tab grant in Needs you. That names who grants, and the
   * row stays pending: the grant completes only when the person also presses
   * Grant in Chrome and the machine reports the tab (`completeBrowserGrant`).
   * The first member to allow it is the granter.
   */
  const consentToGrant = async (
    principal: Extract<Principal, { kind: "user" }>,
    row: RequestRow,
    via: AnswerSurface
  ) => {
    const [held] = await db
      .update(runRequests)
      .set({
        answer: JSON.stringify({ granted: true }),
        answeredBy: principal.userId,
        answeredVia: via,
      })
      .where(
        and(
          eq(runRequests.id, row.id),
          eq(runRequests.kind, "browser_grant"),
          eq(runRequests.status, "pending"),
          isNull(runRequests.answeredBy),
          await answerableBy(principal)
        )
      )
      .returning();
    if (!held) {
      throw new ServiceError("conflict", "Already answered");
    }
    await notifyGrant(held);
    return { ...scrubbedRecord(held, null), sendError: null };
  };
  const grantListeners: ((record: RequestRecord) => Promise<void>)[] = [];
  /** Tells the listeners a tab grant opened, was allowed or was closed, so the machine shows or withdraws the offer. */
  const notifyGrant = async (row: RequestRow) => {
    if (row.kind !== "browser_grant") {
      return;
    }
    for (const listener of grantListeners) {
      try {
        // biome-ignore lint/performance/noAwaitInLoops: one listener in practice, each must finish before the reply
        await listener(requestRecord(row));
      } catch (error) {
        // The machine may be away. The request stands, and it expires on its own.
        console.error("Pushing a tab grant to the machine failed", error);
      }
    }
  };
  /** Whether a member's answer to a tab grant allows it. A member never sends the epoch. */
  const grantAllowed = (raw: unknown): boolean => {
    const grant = browserGrantAnswerSchema.parse(raw);
    if (grant.grantEpoch !== undefined) {
      throw new ServiceError(
        "invalid",
        "Only the machine reports a grant epoch, when the person presses Grant in Chrome."
      );
    }
    return grant.granted;
  };
  /**
   * The machine reports that the person pressed Grant and the extension
   * attached the tab. Closes the request with the epoch and, in the same
   * write, records the epoch and the granting member on the conversation's
   * shared-tab state, so approvals reach only that member from now on.
   * Answers null when the request is not a consented, pending tab grant.
   */
  const completeBrowserGrant = async (input: {
    generation: number;
    grantEpoch: number;
    profileId: string;
    requestId: string;
    stateId: string;
    workspaceId: string;
  }): Promise<RequestRecord | null> => {
    const answered = JSON.stringify({
      grantEpoch: input.grantEpoch,
      granted: true,
    });
    const pending = sql`exists (select 1 from ${runRequests} where ${runRequests.id} = ${input.requestId} and ${runRequests.workspaceId} = ${input.workspaceId} and ${runRequests.kind} = 'browser_grant' and ${runRequests.status} = 'pending' and ${runRequests.answeredBy} is not null
      and ${runRequests.expiresAt} > ${clock.now().toISOString()}
      and ${runRequests.runId} in (select ${runRows.id} from ${runRows} where ${runRows.status} in ('running','waiting'))
      and not exists (select 1 from run_requests handoff where handoff.session_id = ${runRequests.sessionId} and handoff.status = 'pending' and handoff.kind = 'takeover' and json_extract(handoff.display, '$.target.backend') = 'shared_tab'))`;
    let closed: RequestRow | undefined;
    // The state takes the epoch first; the request closes only if it did, so
    // a grant is never answered without the state that fences its calls.
    await atomic(
      [
        db
          .update(browserStates)
          .set({
            claimRunId: sql`(select ${runRequests.runId} from ${runRequests} where ${runRequests.id} = ${input.requestId})`,
            grantEpoch: input.grantEpoch,
            grantedByUserId: sql`(select ${runRequests.answeredBy} from ${runRequests} where ${runRequests.id} = ${input.requestId})`,
            updatedAt: clock.now().toISOString(),
          })
          .where(
            and(
              eq(browserStates.id, input.stateId),
              eq(browserStates.workspaceId, input.workspaceId),
              eq(browserStates.profileId, input.profileId),
              eq(browserStates.generation, input.generation),
              eq(browserStates.grantEpoch, 0),
              pending
            )
          ),
        db
          .update(runRequests)
          .set({
            answer: answered,
            answeredAt: clock.now().toISOString(),
            status: "answered",
          })
          .where(
            and(
              eq(runRequests.id, input.requestId),
              eq(runRequests.workspaceId, input.workspaceId),
              eq(runRequests.kind, "browser_grant"),
              eq(runRequests.status, "pending"),
              isNotNull(runRequests.answeredBy),
              sql`exists (select 1 from ${browserStates} where ${browserStates.id} = ${input.stateId} and ${browserStates.grantEpoch} = ${input.grantEpoch} and ${browserStates.claimRunId} = ${runRequests.runId})`
            )
          )
          .returning(),
      ],
      (results) => {
        closed = (results[1] as RequestRow[] | undefined)?.[0];
      }
    );
    if (!closed) {
      return null;
    }
    await browserIntents?.activate({
      grantEpoch: input.grantEpoch,
      requestId: closed.id,
      workspaceId: closed.workspaceId,
    });
    await announce(
      closed,
      "request.answered",
      {
        answeredBy: closed.answeredBy,
        granted: true,
        kind: closed.kind,
        via: closed.answeredVia,
      },
      closed.answeredBy ?? undefined
    );
    await resume(closed);
    return requestRecord(closed);
  };
  type BrowserClaimant = (
    target: Extract<TakeoverTarget, { kind: "browser" }>
  ) => Promise<string | null>;
  const checkBrowserClaim = async (
    row: RequestRow,
    userId: string,
    browserClaimant?: BrowserClaimant
  ) => {
    if (row.kind === "takeover") {
      const { target } = takeoverDisplaySchema.parse(JSON.parse(row.display));
      if (
        target.kind === "browser" &&
        (row.answeredBy !== userId ||
          (await browserClaimant?.(target)) !== userId)
      ) {
        throw new ForbiddenError("takeover.handBack");
      }
    }
  };
  const answer = async (
    principal: Principal,
    raw: z.input<typeof answerInputSchema>,
    browserClaimant?: BrowserClaimant
  ) => {
    const input = answerInputSchema.parse(raw);
    const { row } = await requireRequest(principal, input.requestId);
    if (principal.kind !== "user") {
      throw new ForbiddenError("requests.answer");
    }
    await checkBrowserClaim(row, principal.userId, browserClaimant);
    // A key must not turn its own proposed app's promote card into consent,
    // including through the desk API acting for the same user.
    if (isPromoteApproval(row) && principal.via !== "session") {
      throw new ForbiddenError("artifacts.decide_grant");
    }
    refuseDecisions(row);
    await refuseOtherHolder(principal.userId, row);
    const parsed = answerSchemas[row.kind].parse(input.answer);
    if (row.kind === "browser_grant" && grantAllowed(input.answer)) {
      return await consentToGrant(principal, row, input.via);
    }
    await checkDecision(principal, row, parsed);
    const masker = await secrets.maskerFor(row.workspaceId, row.agentId);
    // The row keeps what the person typed, which the runtime hands to the
    // model. Only the event and the clients' records are scrubbed.
    const stored = "answers" in parsed ? runtimeAnswers(row, parsed) : parsed;
    const clean = scrubAnswer(parsed, masker);
    const [closed] = await db
      .update(runRequests)
      .set({
        answer: JSON.stringify(stored),
        answeredAt: clock.now().toISOString(),
        answeredBy: principal.userId,
        answeredVia: input.via,
        questionKeys: null,
        status: "answered",
      })
      .where(
        and(
          eq(runRequests.id, row.id),
          eq(runRequests.status, "pending"),
          inArray(
            runRequests.runId,
            db
              .select({ id: runRows.id })
              .from(runRows)
              .where(currentGuestRun(clock.now().toISOString()))
          ),
          inArray(
            runRequests.sessionId,
            db
              .select({ id: sessions.id })
              .from(sessions)
              .where(
                await visibleSessions(db, principal, clock.now().toISOString())
              )
          ),
          routedToMember(principal.userId)
        )
      )
      .returning();
    if (!closed) {
      throw new ServiceError("conflict", "Already answered");
    }
    if (browserIntents && allowsCall(parsed)) {
      // A crash before this leaves the staged intents void: the call fails closed.
      await browserIntents.activate({
        requestId: closed.id,
        workspaceId: closed.workspaceId,
      });
    }
    if (
      "decision" in parsed &&
      parsed.decision === "always_allow" &&
      row.toolKey
    ) {
      await recordAlwaysAllow(principal, {
        agentId: row.agentId,
        toolKey: row.toolKey,
      });
    }
    await announce(
      closed,
      "request.answered",
      {
        ...clean,
        answeredBy: principal.userId,
        kind: closed.kind,
        via: input.via,
      },
      principal.userId
    );
    await notifyGrant(closed);
    await resume(closed);
    // The mail release ran inside `announce`, so a failure is stored by now.
    return {
      ...scrubbedRecord(closed, masker),
      sendError: await mailSendError(db, closed),
    };
  };
  /**
   * A peer answers a question its own run asked: the next message on the task
   * it started. Only a `question`, and only on a run this connection started,
   * so a peer can never answer an approval or reach another connection's run.
   * Its text answers every question the run asked.
   */
  const answerAsPeer = async (
    principal: Principal,
    raw: { requestId: string; text: string }
  ) => {
    if (principal.kind !== "peer") {
      throw new ForbiddenError("requests.answer");
    }
    const input = peerAnswerInputSchema.parse(raw);
    authorize(principal, "a2a.answer", {
      id: input.requestId,
      kind: "request",
      workspaceId: principal.workspaceId,
    });
    const [row] = await db
      .select()
      .from(runRequests)
      .where(
        and(
          eq(runRequests.id, input.requestId),
          eq(runRequests.workspaceId, principal.workspaceId),
          eq(runRequests.kind, "question")
        )
      );
    const run = row ? await loadRun(db, row.runId, row.workspaceId) : null;
    if (
      !(row && run) ||
      run.actor.kind !== "peer" ||
      run.actor.id !== principal.connectionId ||
      run.agentId !== principal.agentId ||
      // A run a peer started has no parent. A wake carries that peer's actor but sits under a run of ours, and no task links to it.
      run.parentRunId !== null
    ) {
      throw new ServiceError("not_found", "Request not found");
    }
    const questions = questionDisplaySchema.parse(JSON.parse(row.display));
    const answerOf = (text: string) => ({
      answers: Object.fromEntries(
        questions.questions.map(({ question }) => [question, text])
      ),
    });
    const parsed = answerOf(input.text);
    // The runtime hands the stored answer to the model as a tool result. The
    // peer's text goes through the envelope, so it never reads as a member's.
    const [connection] = await db
      .select({
        peerLabel: a2aConnections.peerLabel,
        peerOrigin: a2aConnections.peerOrigin,
      })
      .from(a2aConnections)
      .where(eq(a2aConnections.id, principal.connectionId))
      .limit(1);
    const enveloped = answerOf(
      buildPeerEnvelope(
        {
          agentName: connection?.peerLabel ?? "",
          connectionId: principal.connectionId,
          host: peerHost(connection?.peerOrigin ?? null),
        },
        input.text
      )
    );
    const masker = await secrets.maskerFor(row.workspaceId, row.agentId);
    const [closed] = await db
      .update(runRequests)
      .set({
        answer: JSON.stringify(runtimeAnswers(row, enveloped)),
        answeredAt: clock.now().toISOString(),
        answeredBy: principal.connectionId,
        answeredVia: "a2a",
        questionKeys: null,
        status: "answered",
      })
      .where(
        and(
          eq(runRequests.id, row.id),
          eq(runRequests.status, "pending"),
          inArray(
            runRequests.runId,
            db
              .select({ id: runRows.id })
              .from(runRows)
              .where(currentGuestRun(clock.now().toISOString()))
          )
        )
      )
      .returning();
    if (!closed) {
      throw new ServiceError("conflict", "Already answered");
    }
    await announce(
      closed,
      "request.answered",
      {
        ...scrubAnswer(parsed, masker),
        answeredBy: principal.connectionId,
        kind: closed.kind,
        via: "a2a",
      },
      undefined,
      principal.connectionId
    );
    await resume(closed);
  };
  const cancel = async (principal: Principal, requestId: string) => {
    const { row } = await requireRequest(principal, requestId);
    if (principal.kind !== "user") {
      throw new ForbiddenError("requests.answer");
    }
    await refuseOtherHolder(principal.userId, row);
    const [closed] = await db
      .update(runRequests)
      .set({ questionKeys: null, status: "cancelled" })
      .where(
        and(
          eq(runRequests.id, row.id),
          eq(runRequests.status, "pending"),
          inArray(
            runRequests.runId,
            db
              .select({ id: runRows.id })
              .from(runRows)
              .where(currentGuestRun(clock.now().toISOString()))
          ),
          inArray(
            runRequests.sessionId,
            db
              .select({ id: sessions.id })
              .from(sessions)
              .where(
                await visibleSessions(db, principal, clock.now().toISOString())
              )
          ),
          routedToMember(principal.userId)
        )
      )
      .returning();
    if (!closed) {
      throw new ServiceError("conflict", "Already answered");
    }
    await announce(closed, "request.cancelled", {}, principal.userId);
    // A tab grant nobody will finish is withdrawn from the extension's popup.
    await notifyGrant(closed);
    await resume(closed);
  };
  /**
   * A wait whose browser control or session was lost (open item 2): its
   * requests close as cancelled, the waiting runtime wakes and denies the
   * call, and the intents staged for them are voided so a late answer allows
   * nothing. The protocol has no `session_lost` outcome, so cancelled it is.
   */
  const cancelForBrowserLoss = async (input: {
    requestIds: readonly string[];
    workspaceId: string;
  }) => {
    if (input.requestIds.length === 0) {
      return 0;
    }
    await browserIntents?.void({
      requestIds: input.requestIds,
      workspaceId: input.workspaceId,
    });
    const closed = await db
      .update(runRequests)
      .set({ questionKeys: null, status: "cancelled" })
      .where(
        and(
          eq(runRequests.workspaceId, input.workspaceId),
          inArray(runRequests.id, [...input.requestIds]),
          eq(runRequests.status, "pending")
        )
      )
      .returning();
    for (const row of closed) {
      // biome-ignore lint/performance/noAwaitInLoops: ordered cancellation events
      await announce(row, "request.cancelled", { reason: "session_lost" });
      await notifyGrant(row);
      await resume(row);
    }
    return closed.length;
  };
  const outcome = async (principal: Principal, requestId: string) =>
    outcomeOf((await requireRequest(principal, requestId)).row);
  const waitForOutcome = async (
    principal: Principal,
    requestId: string,
    { waitMs }: { waitMs: number }
  ) => {
    const deadline =
      clock.now().getTime() + Math.min(Math.max(waitMs, 0), 25_000);
    for (;;) {
      // biome-ignore lint/performance/noAwaitInLoops: sequential long polling
      const result = await outcome(principal, requestId);
      const remaining = deadline - clock.now().getTime();
      if (result || remaining <= 0) {
        return result;
      }
      await clock.sleep(Math.min(WAIT_POLL_MS, remaining));
    }
  };
  /** A peer's question that went unanswered ends its run, so the model cannot just ask again. */
  const endsRunWhenUnanswered = async (row: RequestRow): Promise<boolean> => {
    if (row.kind !== "question") {
      return false;
    }
    const run = await loadRun(db, row.runId, row.workspaceId);
    return run !== null && (await peerRootOf(db, run)) !== null;
  };
  const cancelUnanswered = async (row: RequestRow) => {
    try {
      await runs.cancelRun(SYSTEM_PRINCIPAL, row.runId);
    } catch (error) {
      // A conflict is a run that ended on its own in the meantime. Anything
      // else is logged, so one run that will not cancel does not stop the
      // sweep over the other expired requests.
      if (!(error instanceof ServiceError && error.code === "conflict")) {
        console.error(
          "Run not cancelled after its question expired",
          row.runId,
          error
        );
      }
    }
  };
  const expireDue = async (principal: Principal) => {
    if (principal.kind !== "system") {
      throw new ForbiddenError("requests.expire");
    }
    const closed = await db
      .update(runRequests)
      .set({ questionKeys: null, status: "expired" })
      .where(
        and(
          eq(runRequests.status, "pending"),
          lte(runRequests.expiresAt, clock.now().toISOString())
        )
      )
      .returning();
    for (const row of closed) {
      // biome-ignore lint/performance/noAwaitInLoops: notify before waking each runtime
      await announce(row, "request.expired", { kind: row.kind });
      if (await endsRunWhenUnanswered(row)) {
        await cancelUnanswered(row);
      } else {
        await resume(row);
      }
    }
  };
  // Terminal runs have already stopped their runtime; cancellation never wakes it.
  const cancelForRun = async (run: RunRecord) => {
    const closed = await db
      .update(runRequests)
      .set({ questionKeys: null, status: "cancelled" })
      .where(
        and(
          eq(runRequests.runId, run.id),
          eq(runRequests.workspaceId, run.workspaceId),
          notDetachedApproval,
          eq(runRequests.status, "pending")
        )
      )
      .returning();
    for (const row of closed) {
      // biome-ignore lint/performance/noAwaitInLoops: ordered cancellation events
      await announce(row, "request.cancelled");
      await notifyGrant(row);
    }
  };
  /** A decision queue outlives a run that finished, but not one that was cancelled: nothing may start work from it again. */
  const cancelDecisionsForRun = async (run: RunRecord) => {
    const closed = await db
      .update(runRequests)
      .set({ status: "cancelled" })
      .where(
        and(
          eq(runRequests.runId, run.id),
          eq(runRequests.workspaceId, run.workspaceId),
          eq(runRequests.kind, "decisions"),
          eq(runRequests.status, "pending")
        )
      )
      .returning();
    for (const row of closed) {
      // biome-ignore lint/performance/noAwaitInLoops: ordered cancellation events
      await announce(row, "request.cancelled");
    }
  };
  runs.onEvent(async (event) => {
    if (ended.includes(event.type) && event.runId) {
      const run = await loadRun(db, event.runId, event.workspaceId);
      if (run) {
        await cancelForRun(run);
        if (run.status === "cancelled") {
          await cancelDecisionsForRun(run);
        }
      }
    }
  });
  const listPending = async (
    principal: Principal,
    raw: z.input<typeof pendingInputSchema> = {}
  ) => {
    const input = pendingInputSchema.parse(raw);
    if (principal.kind !== "user") {
      throw new ForbiddenError("requests.pending");
    }
    authorize(principal, "requests.read", {
      kind: "request",
      workspaceId: principal.workspaceId,
    });
    const visibleIds = db
      .select({ id: sessions.id })
      .from(sessions)
      .where(await visibleSessions(db, principal, clock.now().toISOString()));
    const rows = await db
      .select()
      .from(runRequests)
      .where(
        and(
          eq(runRequests.workspaceId, principal.workspaceId),
          eq(runRequests.status, "pending"),
          inArray(runRequests.sessionId, visibleIds),
          routedToMember(principal.userId),
          input.sessionId
            ? eq(runRequests.sessionId, input.sessionId)
            : undefined
        )
      )
      .orderBy(runRequests.createdAt, runRequests.id);
    // Only a decision queue holds an answer while it is pending, the ones given so far.
    return await Promise.all(
      rows.map(async (row) =>
        scrubbedRecord(
          row,
          row.answer
            ? await secrets.maskerFor(row.workspaceId, row.agentId)
            : null
        )
      )
    );
  };
  const consumeApprovedEffect = async (
    run: RunRecord,
    toolKey: string,
    binding: string
  ) => {
    const candidates = await db
      .select()
      .from(runRequests)
      .where(
        and(
          eq(runRequests.runId, run.id),
          eq(runRequests.workspaceId, run.workspaceId),
          eq(runRequests.toolKey, toolKey),
          eq(runRequests.status, "answered")
        )
      );
    for (const row of candidates) {
      if (!matchesEffectApproval(row, binding)) {
        continue;
      }
      // biome-ignore lint/performance/noAwaitInLoops: only one approved receipt may be consumed.
      const taken = await db
        .update(runRequests)
        .set({ toolUseId: `consumed:${row.id}` })
        .where(
          and(
            eq(runRequests.id, row.id),
            eq(runRequests.toolUseId, row.toolUseId),
            eq(runRequests.status, "answered")
          )
        )
        .returning({ id: runRequests.id });
      if (taken.length) {
        return true;
      }
    }
    return false;
  };
  const requireOutbound = async (
    principal: Principal,
    toolKey: string,
    input: unknown
  ) => {
    if (principal.kind !== "run") {
      throw new ForbiddenError("requests.outboundRun");
    }
    const run = await requireRun(principal, principal.runId);
    writer(principal, run);
    if (outboundUnavailable(run)) {
      throw guestUnavailable();
    }
    if (!(await guestsPresent(run))) {
      return;
    }
    const binding = await effectBinding(run, toolKey, input);
    if (!binding) {
      throw new ForbiddenError("requests.outboundUnavailable");
    }
    if (await consumeApprovedEffect(run, toolKey, binding)) {
      return;
    }
    const digest = binding;
    const toolUseId = `outbound:${digest}`;
    const request = await open(principal, {
      input: {
        effect: z
          .record(z.string(), z.json())
          .parse(JSON.parse(JSON.stringify(input))),
      },
      kind: "approval",
      runId: run.id,
      toolKey,
      toolName: toolKey,
      toolUseId,
    });
    const receiptBinding = await effectBinding(run, toolKey, { effect: input });
    if (!validEffectReceipt(request.display, receiptBinding)) {
      throw new ForbiddenError("requests.outboundReceipt");
    }
    if (!approvedDecision(request.outcome)) {
      throw new ServiceError(
        "conflict",
        "Outbound effect requires a member approval in Needs you"
      );
    }
    const consumed = await db
      .update(runRequests)
      .set({ toolUseId: `consumed:${request.id}` })
      .where(
        and(
          eq(runRequests.id, request.id),
          eq(runRequests.runId, run.id),
          eq(runRequests.workspaceId, run.workspaceId),
          eq(runRequests.toolUseId, toolUseId),
          eq(runRequests.status, "answered")
        )
      )
      .returning({ id: runRequests.id });
    if (!consumed.length) {
      throw new ForbiddenError("requests.outboundConsumed");
    }
  };

  return {
    answer,
    answerAsPeer,
    answerDecisions,
    askLevel,
    cancel,
    cancelForBrowserLoss,
    cancelForRun,
    completeBrowserGrant,
    defersQuestion,
    dismissDecisions,
    expireDue,
    listPending,
    listRules,
    needsApproval,
    /** Called when a tab grant opens and when a member allows it, to push the offer to the machine. */
    onBrowserGrant: (listener: (record: RequestRecord) => Promise<void>) => {
      grantListeners.push(listener);
    },
    open,
    openDecisions,
    outcome,
    recordAlwaysAllow,
    removeRule,
    requireOutbound,
    requiresGuestApproval: async (principal: Principal, runId: string) => {
      const run = await requireRun(principal, runId);
      writer(principal, run);
      return Boolean(await guestsPresent(run));
    },
    setAskLevel,
    setRule,
    waitForOutcome,
  };
};

export type RequestsService = ReturnType<typeof createRequestsService>;

const outboundUnavailable = (run: RunRecord) =>
  Boolean(run.scopeArtifactId) || !["running", "waiting"].includes(run.status);

const validEffectReceipt = (
  display: RequestRecord["display"],
  binding?: string
) => "effectBinding" in display && display.effectBinding === binding;

/** Whether an answer lets the call it was asked about run. */
/**
 * Whether an answer approves the call its staged intents wait on. A tab grant
 * does not: its intents bind to the epoch the extension reports when the
 * grant completes, so that step activates them (`activate` with `grantEpoch`).
 */
const allowsCall = (answer: unknown): boolean =>
  typeof answer === "object" &&
  answer !== null &&
  "decision" in answer &&
  (answer.decision === "allow_once" || answer.decision === "always_allow");

/**
 * The display a `request.opened` event carries. A summary the browser gate
 * wrote may name an origin, and a tab grant's reason and pairing code are for
 * the request row only (open item 8), so the event leaves them out.
 */
const eventDisplay = (
  kind: string,
  display: RequestRecord["display"]
): RequestRecord["display"] => {
  if (kind === "browser_grant") {
    const {
      allowedOrigins: _origins,
      pairingCode: _code,
      reason: _reason,
      ...rest
    } = display as Record<string, unknown>;
    return rest as RequestRecord["display"];
  }
  if (typeof display === "object" && display !== null && "summary" in display) {
    const { summary: _summary, ...rest } = display;
    return rest as RequestRecord["display"];
  }
  return display;
};

const PAIRING_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

/** The code a person matches in Needs you and in the extension popup. */
const pairingCode = (): string =>
  [...crypto.getRandomValues(new Uint8Array(6))]
    .map((byte) => PAIRING_ALPHABET[byte % PAIRING_ALPHABET.length])
    .join("");
