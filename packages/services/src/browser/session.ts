// The browser service's session API (docs/v4/browser-control.md, "One
// service, one engine, four hosts"): checks, session keys and generation
// fencing, the driver registry, run boundaries, peers and audit. Every MCP
// browser tool lands in `call`.

import type {
  DriverEndReason,
  DriverScope,
  EngineCommand,
  EngineResult,
} from "@repo/browser-engine";
import type { Database } from "@repo/db";
import type { Atomic } from "@repo/db/atomic";
import {
  type BrowserStateRow,
  listBrowserStatesClaimedBy,
  listConversationBrowserStates,
} from "@repo/db/browser";
import { browserIntents, browserStates } from "@repo/db/schema/browser";
import { runRequests } from "@repo/db/schema/requests";
import { runs } from "@repo/db/schema/runs";
import { sessions } from "@repo/db/schema/sessions";
import { LIVE_RUN_STATUSES } from "@repo/db/shared";
import {
  BROWSER_LIMITS,
  type BrowserBackend,
  type BrowserCapabilities,
  type BrowserError,
  type BrowserOutcome,
  type BrowserToolInput,
  type BrowserToolName,
  browserBackendOf,
  browserEnabled,
  browserToolKey,
  browserToolOfKey,
  browserToolSpec,
} from "@repo/protocol/browser";
import type { GateRequest } from "@repo/protocol/browser-gate";
import { and, eq, inArray, isNull, notInArray, or, sql } from "drizzle-orm";
import { ulid } from "ulidx";
import { findAgent } from "../agents.ts";
import { authorize, can, ForbiddenError } from "../authz.ts";
import { notFound, ServiceError } from "../errors.ts";
import type { EventRecord, EventsService } from "../events.ts";
import { peerRootsOf } from "../runs/peer-root.ts";
import { loadRun } from "../runs/queries.ts";
import type { Clock, RunRecord } from "../runs/types.ts";
import { visibleSessions } from "../sessions.ts";
import type { Principal } from "../workspaces.ts";
import type { BrowserStateStore } from "./browser-state.ts";
import type { BrowserCaptures } from "./captures.ts";
import {
  browserRunAllowedHosts,
  browserRunPolicy,
} from "./drivers/browser-run.ts";
import {
  createDriverRegistry,
  type DriverRegistry,
} from "./drivers/registry.ts";
import type { BrowserGate } from "./gate.ts";
import { allowlistOrigins } from "./grants.ts";
import { type BrowserIntents, browserIntentDigest } from "./intents.ts";
import {
  type BrowserMaterialDeps,
  MaterialDenied,
  material,
} from "./material.ts";
import type {
  BrowserConversationKey,
  BrowserHosts,
  BrowserObjectStore,
} from "./ports.ts";
import { type BrowserSettings, browserSettingsOf } from "./settings.ts";

export interface BrowserSessionsDeps extends BrowserMaterialDeps {
  atomic: Atomic;
  captures: BrowserCaptures;
  clock: Pick<Clock, "now">;
  db: Database;
  events: Pick<EventsService, "append" | "insertStatement">;
  /** The pre-call gate: the fallback when no intent waits, late discovery and session loss. */
  gate: Pick<BrowserGate, "evaluate" | "lateOrigin" | "loseSession">;
  hosts: BrowserHosts;
  intents: BrowserIntents;
  objects: BrowserObjectStore;
  states: BrowserStateStore;
}

/** Why a conversation's browser ends at once ("Lifetime"). */
export type BrowserEndCause =
  | "conversation_archived"
  | "agent_archived"
  | "forgotten"
  | "settings_changed"
  | "guardrails_changed"
  | "machine_changed";

/** The capability line a conversation shows, or null when it has no browser. */
export interface BrowserConversationStatus {
  backend: BrowserBackend;
  durability: "durable" | "degraded" | "none";
  expiresAt: string;
  lastCallAt: string;
}

/** A browser call's answer: the tool's result or a stable error, plus the screenshot the agent sees. */
export interface BrowserCallResult<Name extends BrowserToolName> {
  /** `browser_screenshot` only: the PNG, also stored behind the outcome's capture handle. */
  image?: { bytes: Uint8Array; mimeType: "image/png" };
  outcome: BrowserOutcome<Name>;
}

/** A browser takeover's target, as `takeoverDisplaySchema` stores it. */
export interface BrowserTakeoverTarget {
  backend: BrowserBackend;
  conversationId: string;
}

/**
 * Browser takeover (spec "Human handoff"), called by the takeover lease and
 * the takeover service. Browser Run opens Live View. Shared tabs detach.
 */
export interface BrowserTakeovers {
  /** A member claimed the pending request: opens or restores the browser and binds the claim. Throws a conflict when it can't. */
  claim: (target: BrowserTakeoverTarget, userId: string) => Promise<void>;
  /** The member who holds the claim, or null. Hand back is accepted only from them. */
  claimant: (target: BrowserTakeoverTarget) => Promise<string | null>;
  /** Hand back, cancel or expiry: saves, closes the session, rotates the generation, records the login user. Idempotent. */
  handBack: (target: BrowserTakeoverTarget) => Promise<void>;
  /** The Live View link for the claimant only; a ForbiddenError for anyone else. */
  liveView: (
    principal: Principal,
    target: BrowserTakeoverTarget
  ) => Promise<{ expiresAt: string; url: string }>;
}

const lifecycleActions = {
  approval_denied: "denial",
  approval_granted: "grant",
  claim_denied: "denial",
  claimed: "takeover",
  control_lost: "end",
  ended: "end",
  expired: "end",
  forgotten: "end",
  grant_revoked: "revocation",
  handed_back: "revocation",
  idle: "end",
  machine_changed: "end",
  partial: "restore",
  restore_failed: "restore",
  restored: "restore",
  revoked: "revocation",
  run_ended: "end",
  save_failed: "save_failure",
  settings_changed: "end",
  too_large: "save_failure",
} as const;

export interface BrowserLifecycle extends BrowserConversationKey {
  mode: DriverScope["mode"];
  reason: keyof typeof lifecycleActions;
  runId: string | null;
  userId?: string;
}

export interface BrowserSessions {
  auditLifecycle: (entry: BrowserLifecycle) => Promise<void>;
  /** One browser tool call from a run. Answers the tool's result or a stable error code. */
  call: <Name extends BrowserToolName>(
    principal: Principal,
    call: { input: BrowserToolInput<Name>; tool: Name }
  ) => Promise<BrowserCallResult<Name>>;
  /**
   * Ends a conversation's browsers and deletes their saved state at once.
   * Called by the sessions service when a conversation is archived; must not
   * throw into the caller.
   */
  endConversation: (input: {
    cause: BrowserEndCause;
    conversationId: string;
    workspaceId: string;
  }) => Promise<void>;
  /** "Forget browser" on a conversation, by a member who can read it. */
  forget: (principal: Principal, conversationId: string) => Promise<void>;
  /**
   * Registered on both `runs.onEvent` and `events.onAppend`. Records run ends
   * (`run.finished`, `run.failed`, `run.cancelled`, `run.interrupted`), agent
   * archive and machine changes, and notifies the host that owns the live
   * browser. Runs inside the appending request: quick, and never throws.
   */
  onEvent: (event: EventRecord) => Promise<void>;
  /** The capability line for a conversation. */
  status: (
    principal: Principal,
    conversationId: string
  ) => Promise<BrowserConversationStatus | null>;
  /** Browser takeover through Live View. */
  takeovers: BrowserTakeovers;
  /** The tick job: finishes run ends a listener missed. Sweeps run in the state store and captures. */
  tick: () => Promise<void>;
  /**
   * Whether an approval, tab grant or takeover of the conversation is
   * pending. The Browser Run object keeps the session past the idle deadline
   * while it is, for at most 30 minutes after the last call.
   */
  waitsPending: (key: {
    conversationId: string;
    workspaceId: string;
  }) => Promise<boolean>;
}

/** Every run end, as `machines/lease.ts` counts them. */
const RUN_ENDS: ReadonlySet<string> = new Set([
  "run.cancelled",
  "run.failed",
  "run.finished",
  "run.interrupted",
  "run.limit_reached",
  "run.repeat_stopped",
]);

const END_REASONS: Readonly<Record<BrowserEndCause, DriverEndReason>> = {
  agent_archived: "ended",
  conversation_archived: "ended",
  forgotten: "forgotten",
  guardrails_changed: "settings_changed",
  machine_changed: "machine_changed",
  settings_changed: "settings_changed",
};

/** Fixed audit reason codes. Never page material or a driver error. */
type AuditReason =
  | "assignment_changed"
  | "agent_inactive"
  | "approval_pending"
  | "browser_off"
  | "dispatched"
  | "failed"
  | "gate_denied"
  | "late_origin"
  | "no_intent"
  | "open_failed"
  | "peer_run"
  | "run_not_live"
  | "unsupported";

const refusal = (
  code: BrowserError["code"],
  message: string,
  extra: Partial<BrowserError> = {}
): BrowserError => ({ code, message, ok: false, ...extra });

const DENIED_PRINCIPAL = refusal(
  "denied",
  "Only an agent's run can use its browser."
);
const DENIED_RUN = refusal(
  "denied",
  "This run can't use the browser. It is not live or not this agent's."
);
const DENIED_PEER = refusal(
  "denied",
  "A run started by another agent can't use this conversation's browser."
);
const DENIED_AGENT = refusal(
  "denied",
  "This agent's browser is off or the agent is not active."
);
const DENIED_NO_INTENT = refusal(
  "denied",
  "This call needs the gate's approval, and none was found."
);
const APPROVAL_MESSAGE =
  "A person must approve this call first. Wait for the request, then call again.";
const LATE_ORIGIN_MESSAGE =
  "The page tried to open a site that needs a person's approval. Wait for the request, then navigate there again.";
const OUTCOME_UNKNOWN = refusal(
  "outcome_unknown",
  "The browser stopped answering, so it is unknown whether the call ran."
);
const NO_TAKEOVER = "This browser has no takeover.";
const CLAIM_FAILED = "The browser can't be taken over right now.";

/** Thrown inside `call` to answer early. `reason` null means nothing is audited. */
class Refused extends Error {
  readonly error: BrowserError;
  readonly reason: AuditReason | null;
  constructor(error: BrowserError, reason: AuditReason | null) {
    super(error.message);
    this.error = error;
    this.reason = reason;
  }
}

const isError = (value: unknown): value is BrowserError =>
  typeof value === "object" &&
  value !== null &&
  (value as { ok?: unknown }).ok === false;

const isNavigation = (tool: BrowserToolName) =>
  tool === "browser_navigate" || tool === "browser_new_tab";

const originOf = (url: unknown): string | null => {
  if (typeof url !== "string") {
    return null;
  }
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:"
      ? parsed.origin
      : null;
  } catch {
    return null;
  }
};

/** The audited host: a navigate URL's hostname only, never a path or query. */
const auditHost = (tool: BrowserToolName, input: unknown): string | null => {
  if (tool !== "browser_navigate") {
    return null;
  }
  const origin = originOf((input as { url?: unknown }).url);
  return origin ? new URL(origin).hostname : null;
};

const deadlineOf = (tool: BrowserToolName): number =>
  tool === "browser_navigate" ||
  tool === "browser_history" ||
  tool === "browser_new_tab"
    ? BROWSER_LIMITS.maxNavigationMs
    : BROWSER_LIMITS.maxActionMs;

const durabilityOf = (
  backend: BrowserBackend,
  row: BrowserStateRow | null
): BrowserConversationStatus["durability"] => {
  if (backend === "shared_tab" || !row) {
    return "none";
  }
  if (row.durabilityDegradedAt) {
    return "degraded";
  }
  return backend === "machine" || row.currentVersion !== null
    ? "durable"
    : "none";
};

const log = (what: string) => (_error: unknown) => {
  console.error(what);
};

interface Checked {
  agentId: string;
  backend: BrowserBackend;
  config: Record<string, unknown>;
  run: RunRecord;
  settings: BrowserSettings;
}

export const createBrowserSessions = (
  deps: BrowserSessionsDeps
): BrowserSessions & { drivers: DriverRegistry } => {
  const { db, clock, gate, intents, states } = deps;
  const now = () => clock.now().toISOString();
  const drivers = createDriverRegistry((backend) => ({
    atomic: deps.atomic,
    captures: deps.captures,
    clock: deps.clock,
    db: deps.db,
    events: deps.events,
    ...(backend === "browser_run"
      ? { browserRun: deps.hosts.browser_run }
      : {}),
    host: backend === "browser_run" ? undefined : deps.hosts[backend],
    intents: deps.intents,
    objects: deps.objects,
    states: deps.states,
  }));

  const scopeOf = (
    row: BrowserStateRow,
    runId: string,
    allowedOrigins: string[] = []
  ): DriverScope => {
    const onMachine = row.backend === "machine" || row.backend === "shared_tab";
    return {
      agentId: row.agentId,
      allowedOrigins,
      backend: row.backend,
      conversationId: row.conversationId,
      generation: row.generation,
      grantEpoch: row.backend === "shared_tab" ? row.grantEpoch : 0,
      location: row.location,
      machineId: onMachine ? row.machineId : null,
      mode: row.mode,
      profileId: onMachine ? row.profileId : null,
      runId,
      stateId: row.id,
      workspaceId: row.workspaceId,
    };
  };

  const auditLifecycle = async ({
    agentId,
    workspaceId,
    conversationId,
    runId,
    mode,
    reason,
    userId,
  }: BrowserLifecycle) => {
    const action = lifecycleActions[reason];
    const outcome = action === "denial" ? "denied" : "success";
    const failed = action === "save_failure" || reason === "restore_failed";
    await deps.events
      .append({
        actor: userId
          ? { id: userId, kind: "user" }
          : { id: "system", kind: "system" },
        agentId,
        payload: {
          action,
          host: null,
          mode,
          outcome: failed ? "failed" : outcome,
          reason,
        },
        runId: runId || null,
        sessionId: conversationId,
        type: "browser.action",
        workspaceId,
      })
      .catch(log("Auditing a browser lifecycle event failed"));
  };

  const auditDecision = async (event: EventRecord) => {
    const { requestId } = event.payload;
    if (typeof requestId !== "string") {
      return;
    }
    const [row] = await db
      .select()
      .from(runRequests)
      .where(
        and(
          eq(runRequests.workspaceId, event.workspaceId),
          eq(runRequests.id, requestId)
        )
      );
    if (
      !(
        row?.answeredBy &&
        (row.kind === "browser_grant" ||
          (row.toolKey && browserToolOfKey(row.toolKey)))
      )
    ) {
      return;
    }
    const agent = await findAgent(db, {
      id: row.agentId,
      workspaceId: row.workspaceId,
    });
    const answer = JSON.parse(row.answer ?? "{}");
    const allowed =
      answer.granted === true ||
      answer.decision === "allow_once" ||
      answer.decision === "always_allow";
    await auditLifecycle({
      agentId: row.agentId,
      conversationId: row.sessionId,
      mode: browserSettingsOf(row.agentId, agent?.runtimeConfig ?? {}).mode,
      reason: allowed ? "approval_granted" : "approval_denied",
      runId: row.runId,
      userId: row.answeredBy,
      workspaceId: row.workspaceId,
    });
  };

  /**
   * Rule 7: drops a run's claim on one state with a compare-and-set, so the
   * two listeners and the tick release it once. Bumps the run fence and
   * revokes a shared tab's grant epoch, then tells the owner of the browser.
   */
  const releaseClaim = async (row: BrowserStateRow, runId: string) => {
    const [updated] = await db
      .update(browserStates)
      .set({
        claimRunId: null,
        grantEpoch: 0,
        grantedByUserId: null,
        runFence: sql`${browserStates.runFence} + 1`,
        updatedAt: now(),
      })
      .where(
        and(
          eq(browserStates.id, row.id),
          eq(browserStates.generation, row.generation),
          eq(browserStates.claimRunId, runId)
        )
      )
      .returning();
    if (!updated) {
      return;
    }
    if (row.grantEpoch) {
      await auditLifecycle({ ...row, reason: "grant_revoked", runId });
    }
    await auditLifecycle({ ...row, reason: "run_ended", runId });
    await drivers(updated.backend)
      .release(scopeOf(row, runId))
      .catch(log("Releasing a browser failed"));
  };

  /** Ends each row's live browser and deletes its saved state. Throws the first failure after trying them all. */
  const endRows = async (rows: BrowserStateRow[], reason: DriverEndReason) => {
    const results = await Promise.allSettled(
      rows.map(async (row) => {
        try {
          await drivers(row.backend).end(
            scopeOf(row, row.claimRunId ?? ""),
            reason
          );
        } finally {
          await states.forget(row, row.generation);
          await auditLifecycle({ ...row, reason, runId: row.claimRunId });
        }
      })
    );
    const failed = results.find(
      (result): result is PromiseRejectedResult => result.status === "rejected"
    );
    if (failed) {
      throw failed.reason;
    }
  };

  const endConversationNow = async (input: {
    cause: BrowserEndCause;
    conversationId: string;
    workspaceId: string;
  }) => {
    const rows = await listConversationBrowserStates(db, {
      conversationId: input.conversationId,
      now: now(),
      workspaceId: input.workspaceId,
    });
    try {
      if (input.cause === "guardrails_changed") {
        await Promise.all(
          rows
            .filter((row) => row.backend === "browser_run")
            .map(async (row) => {
              const scope = scopeOf(row, row.claimRunId ?? "");
              const host = deps.hosts.browser_run;
              try {
                await host?.save(scope);
              } finally {
                await states.rotate(row);
                await host?.end(scope, "settings_changed");
              }
              await auditLifecycle({
                ...row,
                reason: "settings_changed",
                runId: row.claimRunId,
              });
            })
        );
      } else {
        await endRows(rows, END_REASONS[input.cause]);
      }
    } finally {
      await gate.loseSession({
        conversationId: input.conversationId,
        workspaceId: input.workspaceId,
      });
    }
  };

  /** Rule 5: the live run, its agent and the agent's browser settings. */
  const check = async (
    principal: Principal
  ): Promise<{ principal: Extract<Principal, { kind: "run" }> } & Checked> => {
    if (principal.kind !== "run") {
      throw new Refused(DENIED_PRINCIPAL, null);
    }
    if (
      !can(principal, "browser.action", {
        kind: "browser",
        workspaceId: principal.workspaceId,
      })
    ) {
      throw new Refused(DENIED_PRINCIPAL, null);
    }
    const run = await loadRun(db, principal.runId, principal.workspaceId);
    if (!run || run.agentId !== principal.agentId) {
      throw new Refused(DENIED_RUN, null);
    }
    if (run.status !== "running" && run.status !== "waiting") {
      throw new Refused(DENIED_RUN, "run_not_live");
    }
    // Rule 8: before any attach, list, resume or save.
    if ((await peerRootsOf(db, run)).length > 0) {
      throw new Refused(DENIED_PEER, "peer_run");
    }
    return { ...(await checkedAgent(run)), principal, run };
  };

  const checkedAgent = async (run: RunRecord) => {
    const agent = await findAgent(db, {
      id: run.agentId,
      workspaceId: run.workspaceId,
    });
    if (agent?.status !== "active") {
      throw new Refused(DENIED_AGENT, "agent_inactive");
    }
    const config = agent.runtimeConfig as Record<string, unknown>;
    if (!browserEnabled(config)) {
      throw new Refused(DENIED_AGENT, "browser_off");
    }
    const settings = browserSettingsOf(agent.id, config);
    const assigned =
      agent.runtime === "machine" ? agent.machineId : agent.computerMachineId;
    if (
      settings.location === "machine" &&
      (!assigned || assigned !== settings.machineId)
    ) {
      throw new Refused(
        refusal("denied", "The browser computer assignment has changed."),
        "assignment_changed"
      );
    }
    return {
      agentId: agent.id,
      backend: browserBackendOf(settings.location, settings.mode),
      config,
      settings,
    };
  };

  /** Rule 5: a change of location, mode or machine ends the old browser and drops its state. */
  const endUnpinned = async ({ backend, run, settings }: Checked) => {
    const rows = await listConversationBrowserStates(db, {
      conversationId: run.sessionId,
      now: now(),
      workspaceId: run.workspaceId,
    });
    const machineMoved = (row: BrowserStateRow) =>
      row.backend !== "browser_run" &&
      row.backend !== "vm" &&
      row.machineId !== null &&
      row.machineId !== settings.machineId;
    const stale = rows.filter(
      (row) =>
        row.agentId === run.agentId &&
        (row.backend !== backend ||
          row.location !== settings.location ||
          row.mode !== settings.mode ||
          machineMoved(row))
    );
    if (stale.length === 0) {
      return;
    }
    const moved = stale.filter(machineMoved);
    const changed = stale.filter((row) => !machineMoved(row));
    // The rows are forgotten either way; a host that fails to end is logged.
    await endRows(moved, "machine_changed").catch(
      log("Ending a moved browser failed")
    );
    await endRows(changed, "settings_changed").catch(
      log("Ending an unpinned browser failed")
    );
    await gate.loseSession({
      conversationId: run.sessionId,
      workspaceId: run.workspaceId,
    });
  };

  const capabilities = async (
    checked: Checked
  ): Promise<BrowserCapabilities | BrowserError> => {
    const { backend, run, settings } = checked;
    const row = await states.current({
      agentId: run.agentId,
      backend,
      conversationId: run.sessionId,
      workspaceId: run.workspaceId,
    });
    // No state yet: answer without opening a browser.
    const scope: DriverScope = row
      ? scopeOf(row, run.id)
      : {
          agentId: run.agentId,
          allowedOrigins: [],
          backend,
          conversationId: run.sessionId,
          generation: 0,
          grantEpoch: 0,
          location: settings.location,
          machineId: settings.machineId,
          mode: settings.mode,
          profileId: null,
          runId: run.id,
          stateId: null,
          workspaceId: run.workspaceId,
        };
    const driver = await drivers(backend).capabilities(scope);
    return {
      ...driver,
      durability: durabilityOf(backend, row),
      limits: {
        maxGifMs: BROWSER_LIMITS.maxGifMs,
        maxScreenshotBytes: BROWSER_LIMITS.maxScreenshotBytes,
        maxTabs: backend === "shared_tab" ? 1 : BROWSER_LIMITS.maxTabs,
        maxUploadBytes: BROWSER_LIMITS.maxUploadBytes,
      },
      location: settings.location,
      loginUserId: row?.loginUserId ?? null,
      mode: settings.mode,
      ok: true,
    };
  };

  /** A pending request an intent for this run, tool and input is staged on, if any. */
  const pendingStaged = async (
    run: RunRecord,
    toolKey: string,
    input: unknown,
    grantEpoch: number | null
  ): Promise<string | null> => {
    const staged = await intents.stagedRequests({
      inputDigest: await browserIntentDigest(input, grantEpoch),
      runId: run.id,
      toolKey,
      workspaceId: run.workspaceId,
    });
    if (staged.length === 0) {
      return null;
    }
    const [pending] = await db
      .select({ id: runRequests.id })
      .from(runRequests)
      .where(
        and(
          eq(runRequests.workspaceId, run.workspaceId),
          inArray(runRequests.id, staged),
          eq(runRequests.status, "pending")
        )
      )
      .orderBy(runRequests.createdAt)
      .limit(1);
    return pending?.id ?? null;
  };

  /**
   * Rule 4 before the browser opens: a live intent waits, or the gate mints
   * one. Answers its consume, which runs once the browser is open, so a
   * failed open never spends an approval.
   */
  const requireIntent = async (
    principal: Extract<Principal, { kind: "run" }>,
    { backend, run }: Checked,
    tool: BrowserToolName,
    input: unknown
  ): Promise<((command: EngineCommand) => Promise<string>) | null> => {
    const toolKey = browserToolKey(tool);
    let grantEpoch: number | null = null;
    if (backend === "shared_tab") {
      const row = await states.current({
        agentId: run.agentId,
        backend,
        conversationId: run.sessionId,
        workspaceId: run.workspaceId,
      });
      grantEpoch = row?.grantEpoch ? row.grantEpoch : null;
    }
    const { binding } = await material(deps, run, tool, input);
    const query = {
      grantEpoch,
      input: binding,
      runId: run.id,
      toolKey,
      workspaceId: run.workspaceId,
    };
    // Atomic and single-use: a call that lost the intent to another fails closed.
    const consume = async (command: EngineCommand) => {
      if (backend === "shared_tab" && grantEpoch !== command.scope.grantEpoch) {
        throw new Refused(DENIED_NO_INTENT, "no_intent");
      }
      const current = await material(deps, run, tool, input, true);
      if (JSON.stringify(binding) !== JSON.stringify(current.binding)) {
        throw new Refused(DENIED_NO_INTENT, "no_intent");
      }
      if (current.secret) {
        command.secret = current.secret;
      }
      if (current.upload) {
        command.upload = current.upload;
      }
      const consumed = await intents.consume(query);
      if (!consumed) {
        throw new Refused(DENIED_NO_INTENT, "no_intent");
      }
      return consumed.intentId;
    };
    if (await intents.hasLive(query)) {
      return consume;
    }
    // A retry while a person is asked waits on the same request, so one
    // approval never stages intents for several calls.
    const waiting = await pendingStaged(run, toolKey, binding, grantEpoch);
    if (waiting) {
      throw new Refused(
        refusal("approval_required", APPROVAL_MESSAGE, {
          requestId: waiting,
        }),
        "approval_pending"
      );
    }
    const decision = await gate.evaluate(principal, {
      input: input as GateRequest["input"],
      kind: "tool",
      runId: run.id,
      toolKey,
    });
    if (decision.action === "deny") {
      throw new Refused(
        refusal("denied", decision.reason.slice(0, 500)),
        "gate_denied"
      );
    }
    if (decision.action === "wait") {
      throw new Refused(
        refusal("approval_required", APPROVAL_MESSAGE, {
          requestId: decision.requestId,
        }),
        "approval_pending"
      );
    }
    if (
      !(decision.intentId || browserToolSpec(tool).inputRules) &&
      backend !== "shared_tab"
    ) {
      return null;
    }
    if (!decision.intentId) {
      throw new Refused(DENIED_NO_INTENT, "no_intent");
    }
    return consume;
  };

  /** Puts the run's claim on the state. Another run's leftover claim is ended first. */
  const claim = async (
    row: BrowserStateRow,
    runId: string,
    machineId: string | null
  ) => {
    if (row.claimRunId && row.claimRunId !== runId) {
      const previous = await loadRun(db, row.claimRunId, row.workspaceId);
      if (previous?.status === "running" || previous?.status === "waiting") {
        throw new Refused(DENIED_RUN, "run_not_live");
      }
      await releaseClaim(row, row.claimRunId);
    }
    const [claimed] = await db
      .update(browserStates)
      .set({ claimRunId: runId, machineId })
      .where(
        and(
          eq(browserStates.id, row.id),
          eq(browserStates.generation, row.generation),
          or(
            isNull(browserStates.claimRunId),
            eq(browserStates.claimRunId, runId)
          ),
          inArray(
            browserStates.conversationId,
            db
              .select({ id: runs.sessionId })
              .from(runs)
              .where(
                and(
                  eq(runs.id, runId),
                  inArray(runs.status, ["running", "waiting"])
                )
              )
          )
        )
      )
      .returning();
    if (!claimed) {
      throw new Refused(DENIED_RUN, "run_not_live");
    }
    return claimed;
  };

  /** The engine's answer as the agent sees it: captures stored, late discovery and session loss handled. */
  const finish = async (
    principal: Extract<Principal, { kind: "run" }>,
    checked: Checked,
    row: BrowserStateRow,
    result: EngineResult
  ): Promise<{
    reason: AuditReason;
    result: BrowserCallResult<BrowserToolName>;
  }> => {
    const { run } = checked;
    const current = await states.current(row);
    if (
      current?.generation !== row.generation ||
      current.id !== row.id ||
      current.grantEpoch !== row.grantEpoch ||
      current.claimRunId !== run.id
    ) {
      return { reason: "failed", result: { outcome: OUTCOME_UNKNOWN } };
    }
    if (result.newOrigins.length > 0) {
      await states
        .addOrigins(row.id, result.newOrigins, row.generation)
        .catch(log("Recording visited origins failed"));
      // A late-discovery approval is used up by the navigation that reached it.
      await Promise.all(
        result.newOrigins.map((origin) =>
          intents.consumeOrigin({
            origin,
            runId: run.id,
            workspaceId: run.workspaceId,
          })
        )
      );
    }
    const { outcome } = result;
    if (isError(outcome)) {
      if (
        outcome.code === "approval_required" &&
        outcome.origin &&
        !outcome.requestId
      ) {
        const { requestId } = await gate.lateOrigin(principal, {
          origin: outcome.origin,
          runId: run.id,
        });
        return {
          reason: "late_origin",
          result: {
            outcome: refusal("approval_required", LATE_ORIGIN_MESSAGE, {
              origin: outcome.origin,
              requestId,
            }),
          },
        };
      }
      if (outcome.code === "session_lost") {
        await gate.loseSession({
          conversationId: run.sessionId,
          workspaceId: run.workspaceId,
        });
      }
      return { reason: "dispatched", result: { outcome } };
    }
    if (!result.capture) {
      return {
        reason: "dispatched",
        result: { outcome: outcome as BrowserOutcome<BrowserToolName> },
      };
    }
    const { bytes, kind, mimeType } = result.capture;
    const handle = await deps.captures.store({
      agentId: run.agentId,
      bytes,
      conversationId: run.sessionId,
      kind,
      runId: run.id,
      workspaceId: run.workspaceId,
    });
    const withCapture = {
      ...outcome,
      capture: handle,
    } as BrowserOutcome<BrowserToolName>;
    return {
      reason: "dispatched",
      result:
        kind === "screenshot" && mimeType === "image/png"
          ? { image: { bytes, mimeType }, outcome: withCapture }
          : { outcome: withCapture },
    };
  };

  /**
   * Rule 4 at dispatch: checks the intent for an input-dependent call before
   * the browser opens. Answers the step that consumes it, and the
   * late-discovery approval a commanded navigation uses up, once the browser
   * is open; null when the tool has no input rules.
   */
  const authorizeInput = async (
    principal: Extract<Principal, { kind: "run" }>,
    checked: Checked,
    tool: Exclude<BrowserToolName, "browser_capabilities">,
    input: unknown
  ): Promise<((command: EngineCommand) => Promise<string>) | null> => {
    const spec = browserToolSpec(tool);
    if (
      !spec.inputRules &&
      spec.askDefault === "never" &&
      checked.backend !== "shared_tab"
    ) {
      return null;
    }
    const consume = await requireIntent(principal, checked, tool, input);
    if (!consume) {
      return null;
    }
    const target = isNavigation(tool)
      ? originOf((input as { url?: unknown }).url)
      : null;
    return async (command) => {
      const intentId = await consume(command);
      if (target) {
        await intents.consumeOrigin({
          origin: target,
          runId: checked.run.id,
          workspaceId: checked.run.workspaceId,
        });
      }
      return intentId;
    };
  };

  /**
   * Opens the browser, runs `beforeRun` (which may refuse), then the
   * command. A driver throw becomes `outcome_unknown`.
   */
  const execute = async (
    backend: BrowserBackend,
    scope: DriverScope,
    command: EngineCommand,
    beforeRun: (() => Promise<void>) | null
  ): Promise<EngineResult> => {
    const driver = drivers(backend);
    // A driver's own error text never reaches the agent or the audit.
    const open = await driver
      .open(scope)
      .catch((): BrowserError => OUTCOME_UNKNOWN);
    if (isError(open)) {
      if (
        open.code === "session_lost" &&
        (await states.current(scope))?.generation === scope.generation
      ) {
        await gate.loseSession({
          conversationId: scope.conversationId,
          workspaceId: scope.workspaceId,
        });
      }
      throw new Refused(open, "open_failed");
    }
    const current = await states.current(scope);
    if (
      current?.generation !== scope.generation ||
      current.claimRunId !== scope.runId ||
      current.id !== scope.stateId ||
      current.grantEpoch !== scope.grantEpoch
    ) {
      throw new Refused(DENIED_RUN, "run_not_live");
    }
    await beforeRun?.();
    return await driver
      .execute(scope, command)
      .catch(
        (): EngineResult => ({ newOrigins: [], outcome: OUTCOME_UNKNOWN })
      );
  };

  const dispatch = async (
    principal: Extract<Principal, { kind: "run" }>,
    checked: Checked,
    tool: Exclude<BrowserToolName, "browser_capabilities">,
    input: unknown
  ): Promise<{
    reason: AuditReason;
    result: BrowserCallResult<BrowserToolName>;
  }> => {
    const { agentId, backend, config, run, settings } = checked;
    if (
      backend === "shared_tab" &&
      (tool === "browser_new_tab" || tool === "browser_close_tab")
    ) {
      throw new Refused(
        refusal("unsupported", "A shared tab cannot open or close tabs."),
        "unsupported"
      );
    }
    const consumeIntent = await authorizeInput(principal, checked, tool, input);
    // The gate authorized this top-level navigation.
    const navigationAuthorized = consumeIntent !== null && isNavigation(tool);
    const opened = await states.open({
      agentId,
      backend,
      conversationId: run.sessionId,
      location: settings.location,
      mode: settings.mode,
      workspaceId: run.workspaceId,
    });
    const row = await claim(opened, run.id, settings.machineId);
    const allowedOrigins =
      backend === "shared_tab"
        ? allowlistOrigins(settings.allowedHosts)
        : (browserRunAllowedHosts(agentId, config) ?? []);
    if (settings.allowedHosts.length && !allowedOrigins.length) {
      throw new Refused(DENIED_AGENT, "browser_off");
    }
    const scope = scopeOf(row, run.id, allowedOrigins);
    const command = {
      deadlineMs: clock.now().getTime() + deadlineOf(tool),
      input,
      ...(navigationAuthorized ? { navigationAuthorized: true } : {}),
      operationId: ulid(),
      scope: {
        backend,
        conversationId: run.sessionId,
        generation: scope.generation,
        grantEpoch: scope.grantEpoch,
        runId: run.id,
      },
      tool,
    } as EngineCommand;
    let consumedId: string | undefined;
    const result = await execute(backend, scope, command, async () => {
      const fresh = await check(principal);
      if (JSON.stringify(fresh.settings) !== JSON.stringify(settings)) {
        throw new Refused(DENIED_AGENT, "browser_off");
      }
      consumedId = await consumeIntent?.(command);
    });
    if (tool === "browser_fill_secret" && result.outcome.ok && consumedId) {
      const [approval] = await db
        .select({ user: runRequests.answeredBy })
        .from(browserIntents)
        .innerJoin(runRequests, eq(browserIntents.requestId, runRequests.id))
        .where(
          and(
            eq(browserIntents.id, consumedId),
            eq(browserIntents.workspaceId, run.workspaceId)
          )
        )
        .limit(1);
      await db
        .update(browserStates)
        .set({ loginUserId: approval?.user ?? run.onBehalfOfUserId })
        .where(
          and(
            eq(browserStates.id, row.id),
            eq(browserStates.generation, row.generation),
            eq(browserStates.claimRunId, run.id)
          )
        );
    }
    return finish(principal, checked, row, result);
  };

  const audit = async (
    checked: Pick<Checked, "run"> & { mode: string | null },
    tool: BrowserToolName,
    input: unknown,
    outcome: BrowserOutcome<BrowserToolName>,
    reason: AuditReason
  ) => {
    const { run } = checked;
    // Never titles, text, selectors, values, refs, URLs or driver errors.
    await deps.events
      .append({
        actor: { id: run.agentId, kind: "agent" },
        agentId: run.agentId,
        payload: {
          action: tool,
          host: auditHost(tool, input),
          mode: checked.mode,
          outcome: isError(outcome) ? outcome.code : "success",
          reason,
        },
        runId: run.id,
        type: "browser.action",
        workspaceId: run.workspaceId,
      })
      .catch(log("Auditing a browser call failed"));
  };

  /** A refusal's answer, or a fixed one for any other failure: its text never reaches the agent. */
  const settle = (
    error: unknown
  ): {
    reason: AuditReason | null;
    result: BrowserCallResult<BrowserToolName>;
  } => {
    if (error instanceof Refused) {
      return { reason: error.reason, result: { outcome: error.error } };
    }
    log("A browser call failed")(error);
    return { reason: "failed", result: { outcome: OUTCOME_UNKNOWN } };
  };

  const call: BrowserSessions["call"] = async <Name extends BrowserToolName>(
    principal: Principal,
    { input, tool }: { input: BrowserToolInput<Name>; tool: Name }
  ): Promise<BrowserCallResult<Name>> => {
    let checked: Checked | null = null;
    let answer: {
      reason: AuditReason | null;
      result: BrowserCallResult<BrowserToolName>;
    };
    try {
      const ok = await check(principal);
      checked = ok;
      await endUnpinned(ok);
      if (tool === "browser_capabilities") {
        answer = {
          reason: "dispatched",
          result: { outcome: await capabilities(ok) },
        };
      } else {
        answer = await dispatch(
          ok.principal,
          ok,
          tool as Exclude<BrowserToolName, "browser_capabilities">,
          input
        );
      }
    } catch (error) {
      if (!(error instanceof Refused || checked)) {
        throw error;
      }
      answer = settle(
        error instanceof MaterialDenied
          ? new Refused(refusal("denied", error.message), "gate_denied")
          : error
      );
      if (answer.reason && !checked && principal.kind === "run") {
        // Refused after the run loaded but before the settings did.
        const run = await loadRun(db, principal.runId, principal.workspaceId);
        if (run) {
          await audit(
            { mode: null, run },
            tool,
            input,
            answer.result.outcome,
            answer.reason
          );
        }
        return answer.result as BrowserCallResult<Name>;
      }
    }
    if (checked && answer.reason) {
      await audit(
        { mode: checked.settings.mode, run: checked.run },
        tool,
        input,
        answer.result.outcome,
        answer.reason
      );
    }
    return answer.result as BrowserCallResult<Name>;
  };

  /** The conversation, for a member who can read it. */
  const readable = async (principal: Principal, conversationId: string) => {
    if (principal.kind !== "user") {
      throw new ForbiddenError("sessions.read");
    }
    const { workspaceId } = principal;
    authorize(principal, "sessions.read", { kind: "session", workspaceId });
    const at = now();
    const [row] = await db
      .select({ id: sessions.id })
      .from(sessions)
      .where(
        and(
          eq(sessions.id, conversationId),
          eq(sessions.workspaceId, workspaceId),
          await visibleSessions(db, principal, at)
        )
      );
    if (!row) {
      throw notFound();
    }
    return { workspaceId };
  };

  const endRun = async (runId: string, workspaceId: string) => {
    const rows = await listBrowserStatesClaimedBy(db, { runId, workspaceId });
    await Promise.all(rows.map((row) => releaseClaim(row, runId)));
  };

  const endAgent = async (agentId: string, workspaceId: string) => {
    const rows = await db
      .select()
      .from(browserStates)
      .where(
        and(
          eq(browserStates.agentId, agentId),
          eq(browserStates.workspaceId, workspaceId)
        )
      );
    await endRows(rows, "ended").catch(log("Ending an agent's browser failed"));
    const conversations = [...new Set(rows.map((row) => row.conversationId))];
    await Promise.all(
      conversations.map((conversationId) =>
        gate.loseSession({ conversationId, workspaceId })
      )
    );
  };

  /** The conversation's agent and workspace, from the sessions table. */
  const takeoverKey = async (
    target: BrowserTakeoverTarget
  ): Promise<BrowserConversationKey | null> => {
    const [row] = await db
      .select({ agentId: sessions.agentId, workspaceId: sessions.workspaceId })
      .from(sessions)
      .where(eq(sessions.id, target.conversationId));
    return row
      ? {
          agentId: row.agentId,
          conversationId: target.conversationId,
          workspaceId: row.workspaceId,
        }
      : null;
  };

  const takeoverHost = async (target: BrowserTakeoverTarget) => {
    const host = deps.hosts.browser_run;
    const key = await takeoverKey(target);
    if (target.backend !== "browser_run" || !host || !key) {
      return null;
    }
    return { host, key };
  };

  const pendingTakeover = async (key: BrowserConversationKey) => {
    const [request] = await db
      .select({
        answeredBy: runRequests.answeredBy,
        id: runRequests.id,
        runId: runRequests.runId,
      })
      .from(runRequests)
      .where(
        and(
          eq(runRequests.workspaceId, key.workspaceId),
          eq(runRequests.sessionId, key.conversationId),
          eq(runRequests.agentId, key.agentId),
          eq(runRequests.status, "pending"),
          eq(runRequests.kind, "takeover"),
          sql`json_extract(${runRequests.display}, '$.target.kind') = 'browser'`
        )
      );
    return request;
  };

  const claimSharedTab = async (
    target: BrowserTakeoverTarget,
    userId: string
  ) => {
    const key = await takeoverKey(target);
    const pending = key && (await pendingTakeover(key));
    const row =
      key && (await states.current({ ...key, backend: "shared_tab" }));
    if (
      !(pending && row?.grantEpoch) ||
      row.claimRunId !== pending.runId ||
      row.grantedByUserId !== userId ||
      pending.answeredBy !== userId
    ) {
      throw new ServiceError("conflict", NO_TAKEOVER);
    }
    // The person works directly in Chrome. Hand-back cannot revive this epoch.
    await releaseClaim(row, pending.runId);
    await auditLifecycle({
      ...row,
      reason: "claimed",
      runId: pending.runId,
      userId,
    });
  };

  const takeovers: BrowserTakeovers = {
    claim: async (target, userId) => {
      if (target.backend === "shared_tab") {
        return claimSharedTab(target, userId);
      }
      const found = await takeoverHost(target);
      if (!found) {
        throw new ServiceError("conflict", NO_TAKEOVER);
      }
      const { host, key } = found;
      const pending = await pendingTakeover(key);
      if (!pending) {
        throw new ServiceError("conflict", NO_TAKEOVER);
      }
      const run = await loadRun(db, pending.runId, key.workspaceId);
      if (
        !run ||
        run.agentId !== key.agentId ||
        run.sessionId !== key.conversationId ||
        (await peerRootsOf(db, run)).length
      ) {
        throw new ServiceError("conflict", NO_TAKEOVER);
      }
      const { config, settings } = await checkedAgent(run).catch(() => {
        throw new ServiceError("conflict", NO_TAKEOVER);
      });
      if (settings.location !== "browser_run") {
        throw new ServiceError("conflict", NO_TAKEOVER);
      }
      const opened = await states.open({
        ...key,
        backend: "browser_run",
        location: settings.location,
        mode: settings.mode,
      });
      const row = await claim(opened, run.id, null);
      const scope = scopeOf(
        row,
        row.claimRunId ?? "",
        browserRunAllowedHosts(key.agentId, config) ?? []
      );
      const claimed = await host.claim(
        scope,
        await browserRunPolicy({ db, intents, states }, scope),
        userId
      );
      await auditLifecycle({
        ...row,
        reason: isError(claimed) ? "claim_denied" : "claimed",
        runId: row.claimRunId,
        userId,
      });
      if (isError(claimed)) {
        throw new ServiceError("conflict", CLAIM_FAILED);
      }
      // Cancellation may have raced the browser acquisition.
      if ((await pendingTakeover(key))?.id !== pending.id) {
        await host.handBack(key);
        throw new ServiceError("conflict", NO_TAKEOVER);
      }
    },
    claimant: async (target) => {
      const found = await takeoverHost(target);
      return found ? await found.host.claimant(found.key) : null;
    },
    handBack: async (target) => {
      const found = await takeoverHost(target);
      if (found) {
        // The host marks it and answers at once; its alarm saves, closes, rotates and records the login user.
        const { claimant } = await found.host.handBack(found.key);
        if (claimant) {
          // Hand-back closes every tab and invalidates approvals bound to those documents.
          await gate.loseSession({
            conversationId: found.key.conversationId,
            workspaceId: found.key.workspaceId,
          });
          const row = await states.current({
            ...found.key,
            backend: "browser_run",
          });
          await auditLifecycle({
            ...found.key,
            mode: "private",
            reason: "handed_back",
            runId: row?.claimRunId ?? null,
            userId: claimant,
          });
        }
      }
    },
    liveView: async (principal, target) => {
      if (principal.kind !== "user") {
        throw new ForbiddenError("browser.takeover");
      }
      const found = await takeoverHost(target);
      if (!found) {
        throw new ServiceError("conflict", NO_TAKEOVER);
      }
      const { host, key } = found;
      if (
        principal.workspaceId !== key.workspaceId ||
        (await host.claimant(key)) !== principal.userId
      ) {
        throw new ForbiddenError("browser.takeover");
      }
      const link = await host.liveView(key, principal.userId);
      if ("ok" in link) {
        throw new ServiceError("conflict", CLAIM_FAILED);
      }
      return link;
    },
  };

  return {
    auditLifecycle,
    call,
    drivers,
    endConversation: async (input) => {
      await endConversationNow(input).catch(
        log("Ending a conversation's browser failed")
      );
    },
    forget: async (principal, conversationId) => {
      const { workspaceId } = await readable(principal, conversationId);
      await endConversationNow({
        cause: "forgotten",
        conversationId,
        workspaceId,
      });
    },
    onEvent: async (event) => {
      try {
        if (
          event.type === "request.answered" &&
          (event.payload.kind === "approval" ||
            event.payload.kind === "browser_grant")
        ) {
          await auditDecision(event);
        } else if (RUN_ENDS.has(event.type) && event.runId) {
          await endRun(event.runId, event.workspaceId);
        } else if (
          event.type === "agent.updated" &&
          event.agentId &&
          event.payload.status === "archived"
        ) {
          await endAgent(event.agentId, event.workspaceId);
        }
      } catch (error) {
        log("Browser run boundary failed")(error);
      }
    },
    status: async (principal, conversationId) => {
      const { workspaceId } = await readable(principal, conversationId);
      const rows = await listConversationBrowserStates(db, {
        conversationId,
        now: now(),
        workspaceId,
      });
      const latest = rows.reduce<BrowserStateRow | null>(
        (best, row) => (!best || row.lastCallAt > best.lastCallAt ? row : best),
        null
      );
      return latest
        ? {
            backend: latest.backend,
            durability: durabilityOf(latest.backend, latest),
            expiresAt: latest.expiresAt,
            lastCallAt: latest.lastCallAt,
          }
        : null;
    },
    takeovers,
    tick: async () => {
      const stale = await db
        .select({ state: browserStates })
        .from(browserStates)
        .innerJoin(runs, eq(runs.id, browserStates.claimRunId))
        .where(notInArray(runs.status, [...LIVE_RUN_STATUSES]));
      await Promise.all(
        stale.map(({ state }) =>
          state.claimRunId
            ? releaseClaim(state, state.claimRunId).catch(
                log("Finishing a missed run end failed")
              )
            : Promise.resolve()
        )
      );
    },
    waitsPending: async ({ conversationId, workspaceId }) => {
      const [row] = await db
        .select({ id: runRequests.id })
        .from(runRequests)
        .where(
          and(
            eq(runRequests.workspaceId, workspaceId),
            eq(runRequests.sessionId, conversationId),
            eq(runRequests.status, "pending"),
            or(
              inArray(runRequests.kind, ["approval", "browser_grant"]),
              and(
                eq(runRequests.kind, "takeover"),
                sql`json_extract(${runRequests.display}, '$.target.kind') = 'browser'`
              )
            )
          )
        )
        .limit(1);
      return row !== undefined;
    },
  };
};
