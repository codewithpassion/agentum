// The pre-call gate (docs/v4/browser-control.md, "Approvals and requests").
// `needs-approval` on machine runs, `pi-run-gate` on cloud runs and
// `openRequest` on managed runs all call `evaluate`. The server opens every
// request itself and answers allow or wait; it mints an intent when it allows
// a call that needed a person or an input rule, and stages one that turns
// live when a person approves the request it waits on.
//
// Every tool key goes through here. A key that is no browser tool and no
// takeover asks the agent's rules (`needsApproval`) and nothing else.

import type { Database } from "@repo/db";
import { findBrowserState } from "@repo/db/browser";
import { browserStates } from "@repo/db/schema/browser";
import { runRequests } from "@repo/db/schema/requests";
import {
  BROWSER_LIMITS,
  BROWSER_LOCATION_KEY,
  BROWSER_MACHINE_ID_KEY,
  BROWSER_MODE_KEY,
  BROWSER_NEW_DESTINATIONS_KEY,
  BROWSER_SETTINGS_DEFAULTS,
  type BrowserBackend,
  type BrowserLocation,
  type BrowserMode,
  type BrowserToolName,
  browserBackendOf,
  browserEnabled,
  browserInputSchemas,
  browserToolKey,
  browserToolOfKey,
  browserToolSpec,
  TAKEOVER_TARGET_KINDS,
} from "@repo/protocol/browser";
import {
  type GateDecision,
  type GateRequest,
  gateInputFits,
  gateRequestSchema,
} from "@repo/protocol/browser-gate";
import { PLATFORM_KEY } from "@repo/protocol/server-keys";
import { and, eq, gt, inArray, sql } from "drizzle-orm";
import { ulid } from "ulidx";
import { z } from "zod";
import { findAgent } from "../agents.ts";
import { ServiceError } from "../errors.ts";
import type { RequestsService } from "../requests.ts";
import { loadRun } from "../runs/queries.ts";
import type { Clock, RunRecord } from "../runs/types.ts";
import type { SecretsService } from "../secrets.ts";
import type { Principal } from "../workspaces.ts";
import type { BrowserStateStore } from "./browser-state.ts";
import {
  type BrowserIntents,
  browserInputDigest,
  browserIntentDigest,
  LATE_ORIGIN_TOOL_KEY,
  type MintIntentInput,
} from "./intents.ts";

export interface BrowserGateDeps {
  clock: Pick<Clock, "now">;
  db: Database;
  intents: BrowserIntents;
  requests: Pick<
    RequestsService,
    "cancelForBrowserLoss" | "needsApproval" | "open"
  >;
  /** The env secrets a run may use, for the `fill_secret` grant and scope check. */
  secrets?: Pick<SecretsService, "placeholdersFor">;
  /**
   * The saved-state store, for the origins a conversation's browser has
   * visited. Until BC.4 fills it, it throws; a throw counts as "not visited",
   * so the new-destination rule asks.
   */
  states?: Pick<BrowserStateStore, "origins">;
}

/** The two keys `request_human_takeover` reaches the gate under: a custom tool, or the platform MCP tool. */
const TAKEOVER_KEYS: ReadonlySet<string> = new Set([
  "request_human_takeover",
  `${PLATFORM_KEY}/request_human_takeover`,
]);

const takeoverInputSchema = z.object({
  reason: z.string().optional(),
  target: z.enum(TAKEOVER_TARGET_KINDS).optional(),
});

const NO_REASON = "The agent asked for a takeover without a reason.";

/**
 * A call whose input can never pass, refused with a reason the agent reads.
 * `evaluate` turns it into a `deny` so no runtime fails or wedges on it.
 */
class GateDenied extends Error {}

/** The agent's browser settings, defaults filled in. */
const browserSettingsOf = (runtimeConfig: Record<string, unknown>) => {
  const location =
    (runtimeConfig[BROWSER_LOCATION_KEY] as BrowserLocation | undefined) ??
    BROWSER_SETTINGS_DEFAULTS[BROWSER_LOCATION_KEY];
  const mode =
    (runtimeConfig[BROWSER_MODE_KEY] as BrowserMode | undefined) ??
    BROWSER_SETTINGS_DEFAULTS[BROWSER_MODE_KEY];
  return {
    backend: browserBackendOf(location, mode),
    enabled: browserEnabled(runtimeConfig),
    machineId:
      typeof runtimeConfig[BROWSER_MACHINE_ID_KEY] === "string"
        ? (runtimeConfig[BROWSER_MACHINE_ID_KEY] as string)
        : null,
    newDestinations:
      runtimeConfig[BROWSER_NEW_DESTINATIONS_KEY] === true ||
      (runtimeConfig[BROWSER_NEW_DESTINATIONS_KEY] === undefined &&
        BROWSER_SETTINGS_DEFAULTS[BROWSER_NEW_DESTINATIONS_KEY]),
  };
};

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

/** Where a call would take the top-level page, when its input says so. */
const destinationOf = (
  tool: BrowserToolName,
  input: Record<string, unknown>
): string | null =>
  tool === "browser_navigate" || tool === "browser_new_tab"
    ? originOf(input.url)
    : null;

interface InputRuleHit {
  effect: MintIntentInput["effect"];
  summary: string;
}

const textOf = (value: unknown): string =>
  typeof value === "string" ? value : "";

export const createBrowserGate = (deps: BrowserGateDeps) => {
  const { db, intents, requests } = deps;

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

  /** The request a call already opened under this tool use, if any. */
  const existingRequest = async (run: RunRecord, toolUseId: string) => {
    const [row] = await db
      .select({ id: runRequests.id, kind: runRequests.kind })
      .from(runRequests)
      .where(
        and(
          eq(runRequests.runId, run.id),
          eq(runRequests.workspaceId, run.workspaceId),
          eq(runRequests.toolUseId, toolUseId)
        )
      )
      .limit(1);
    return row ?? null;
  };

  const waitOn = (
    id: string,
    kind: "approval" | "browser_grant" | "takeover"
  ): GateDecision => ({ action: "wait", requestId: id, requestKind: kind });

  const takeover = async (
    principal: Principal,
    run: RunRecord,
    request: GateRequest,
    toolUseId: string
  ): Promise<GateDecision> => {
    const parsed = takeoverInputSchema.safeParse(request.input ?? {});
    const reason = parsed.success ? parsed.data.reason?.trim() : undefined;
    const opened = await requests.open(principal, {
      kind: "takeover",
      reason: reason || NO_REASON,
      runId: run.id,
      ...(parsed.success && parsed.data.target
        ? { target: parsed.data.target }
        : {}),
      toolUseId,
    });
    return waitOn(opened.id, "takeover");
  };

  const visited = async (
    run: RunRecord,
    backend: BrowserBackend,
    origin: string
  ): Promise<boolean> => {
    if (!deps.states) {
      return false;
    }
    try {
      const row = await findBrowserState(
        db,
        {
          agentId: run.agentId,
          backend,
          conversationId: run.sessionId,
          workspaceId: run.workspaceId,
        },
        deps.clock.now().toISOString()
      );
      return row !== null && (await deps.states.origins(row)).includes(origin);
    } catch {
      return false;
    }
  };

  /** The `fill_secret` grant and scope check at the gate; dispatch checks again. */
  const requireFillableSecret = async (run: RunRecord, name: string) => {
    const granted = deps.secrets
      ? await deps.secrets.placeholdersFor(run.workspaceId, run.agentId, run.id)
      : [];
    if (
      !granted.some((secret) => secret.name === name && secret.hosts.length)
    ) {
      throw new GateDenied(
        "That secret is not granted to this agent for this run, or has no allowed hosts, so it can't be filled in."
      );
    }
  };

  /** Rule 3: the rules that depend on the call's input. */
  const inputRule = async (
    run: RunRecord,
    tool: BrowserToolName,
    input: Record<string, unknown>,
    settings: ReturnType<typeof browserSettingsOf>
  ): Promise<InputRuleHit | null> => {
    if (tool === "browser_fill_secret") {
      const name = textOf(input.secret);
      await requireFillableSecret(run, name);
      return {
        effect: { kind: "fill_secret" },
        summary: `Fill the secret ${name} into a page field`,
      };
    }
    if (tool === "browser_dialog" && input.action === "accept") {
      return {
        effect: { kind: "dialog_accept" },
        summary: "Accept a dialog on the page",
      };
    }
    const origin = destinationOf(tool, input);
    if (
      origin &&
      settings.newDestinations &&
      !(await visited(run, settings.backend, origin))
    ) {
      return {
        effect: { kind: "navigate", origin },
        summary: `Open ${origin} in the browser, a site this conversation has not visited`,
      };
    }
    return null;
  };

  /** Shared mode: the conversation's live grant epoch, 0 when none. */
  const grantEpochOf = async (run: RunRecord): Promise<number> => {
    const [row] = await db
      .select({ grantEpoch: browserStates.grantEpoch })
      .from(browserStates)
      .where(
        and(
          eq(browserStates.workspaceId, run.workspaceId),
          eq(browserStates.agentId, run.agentId),
          eq(browserStates.conversationId, run.sessionId),
          eq(browserStates.backend, "shared_tab"),
          eq(browserStates.claimRunId, run.id),
          gt(browserStates.expiresAt, deps.clock.now().toISOString())
        )
      )
      .limit(1);
    return row?.grantEpoch ?? 0;
  };

  /**
   * A pending request staged for the same run, tool and digest, which this
   * call can wait on too. A managed run confirms each tool use by its own ID,
   * so it combines only with its own request.
   */
  const combinable = async (
    run: RunRecord,
    toolKey: string,
    inputDigest: string,
    toolUseId: string,
    managed: boolean
  ) => {
    const staged = await intents.stagedRequests({
      inputDigest,
      runId: run.id,
      toolKey,
      workspaceId: run.workspaceId,
    });
    if (staged.length === 0) {
      return null;
    }
    const pending = await db
      .select({
        id: runRequests.id,
        kind: runRequests.kind,
        toolUseId: runRequests.toolUseId,
      })
      .from(runRequests)
      .where(
        and(
          eq(runRequests.workspaceId, run.workspaceId),
          inArray(runRequests.id, staged),
          eq(runRequests.status, "pending")
        )
      )
      .orderBy(runRequests.createdAt);
    return (
      pending.find((row) => !managed || row.toolUseId === toolUseId) ?? null
    );
  };

  /** The agent's settings and the call's parsed input, or null when the gate has nothing to decide. */
  const browserCallOf = async (
    run: RunRecord,
    request: GateRequest,
    tool: BrowserToolName
  ) => {
    const agent = await findAgent(db, {
      id: run.agentId,
      workspaceId: run.workspaceId,
    });
    if (!agent) {
      throw new ServiceError("not_found", "Agent not found");
    }
    const settings = browserSettingsOf(
      agent.runtimeConfig as Record<string, unknown>
    );
    const parsed =
      request.input === undefined
        ? undefined
        : browserInputSchemas[tool].safeParse(request.input);
    // A browser that is off answers `denied` at dispatch, and an input the
    // tool refuses is refused there too: no person is asked about either.
    if (!settings.enabled || (parsed && !parsed.success)) {
      return null;
    }
    return {
      input: parsed?.data as Record<string, unknown> | undefined,
      managed: agent.runtime === "managed",
      settings,
    };
  };

  /** Opens the request a browser call waits on: a tab grant in shared mode, else an approval. */
  const openBrowserRequest = async (
    principal: Principal,
    run: RunRecord,
    call: {
      grant: boolean;
      summary: string;
      tool: BrowserToolName;
      toolKey: string;
      toolUseId: string;
    },
    machineId: string | null
  ) =>
    call.grant
      ? await requests.open(principal, {
          kind: "browser_grant",
          machineId: machineId ?? "",
          reason: `The agent wants to use a shared Chrome tab: ${call.summary}.`,
          runId: run.id,
          toolName: call.tool,
          toolUseId: call.toolUseId,
        })
      : await requests.open(principal, {
          input: {},
          kind: "approval",
          runId: run.id,
          summary: call.summary,
          toolKey: call.toolKey,
          toolName: call.tool,
          toolUseId: call.toolUseId,
        });

  /** Which rules a browser call meets, and the intent it would carry. */
  const browserRules = async (
    principal: Principal,
    run: RunRecord,
    request: GateRequest,
    tool: BrowserToolName,
    call: NonNullable<Awaited<ReturnType<typeof browserCallOf>>>
  ) => {
    const spec = browserToolSpec(tool);
    const { input, settings } = call;
    const toolAsks = await requests.needsApproval(principal, {
      runId: run.id,
      toolKey: request.toolKey,
    });
    // An old client sends no input: an input rule can't be checked, so a
    // person is asked and no intent is staged. Dispatch then finds none and
    // answers `approval_required` (rule 4: it fails closed).
    const missingInput = spec.inputRules && input === undefined;
    const hit =
      spec.inputRules && input
        ? await inputRule(run, tool, input, settings)
        : null;
    const grantEpoch =
      settings.backend === "shared_tab" ? await grantEpochOf(run) : null;
    const effect = hit ? hit.effect : { kind: tool };
    return {
      hit,
      intentBase: {
        conversationId: run.sessionId,
        documentId: null,
        effect,
        // Approvals bind to the live grant epoch through the digest (open
        // item 8). With no grant yet, the grant's answer binds them.
        grantEpoch: grantEpoch ? grantEpoch : null,
        input: input ?? null,
        kind: "call" as const,
        runId: run.id,
        tabId: typeof input?.tabId === "string" ? input.tabId : null,
        toolKey: request.toolKey,
        workspaceId: run.workspaceId,
      },
      missingInput,
      needsGrant: grantEpoch === 0,
      spec,
      toolAsks,
    };
  };

  /** Consumes the live late-discovery approval for a navigation's origin, if one waits. */
  const usesLateApproval = async (run: RunRecord, hit: InputRuleHit) =>
    hit.effect.kind === "navigate" &&
    hit.effect.origin !== undefined &&
    (await intents.consumeOrigin({
      origin: hit.effect.origin,
      runId: run.id,
      workspaceId: run.workspaceId,
    })) !== null;

  /**
   * The pending late-discovery request a navigation to its origin waits on
   * too, when no other rule asks: its approval lets the call through (rule
   * 5). A managed run confirms each tool use by its own request, so it can't.
   */
  const pendingLateRequest = async (
    run: RunRecord,
    managed: boolean,
    rules: Awaited<ReturnType<typeof browserRules>>
  ) => {
    const { hit, missingInput, needsGrant, toolAsks } = rules;
    if (
      hit?.effect.kind !== "navigate" ||
      hit.effect.origin === undefined ||
      toolAsks ||
      needsGrant ||
      missingInput ||
      managed
    ) {
      return null;
    }
    return await combinable(
      run,
      LATE_ORIGIN_TOOL_KEY,
      await browserInputDigest(hit.effect.origin),
      "",
      false
    );
  };

  /** A browser call a person must answer: an earlier wait it can share, or a new request. */
  const browserWait = async (
    principal: Principal,
    run: RunRecord,
    request: GateRequest,
    tool: BrowserToolName,
    call: NonNullable<Awaited<ReturnType<typeof browserCallOf>>>,
    rules: Awaited<ReturnType<typeof browserRules>>
  ): Promise<GateDecision> => {
    const { hit, intentBase, missingInput, needsGrant, spec } = rules;
    const toolUseId = request.toolUseId ?? `gate:${ulid()}`;
    const already = await existingRequest(run, toolUseId);
    if (already) {
      return waitOn(already.id, already.kind as "approval" | "browser_grant");
    }
    const late = await pendingLateRequest(run, call.managed, rules);
    if (late) {
      return waitOn(late.id, "approval");
    }
    const shared = missingInput
      ? null
      : await combinable(
          run,
          request.toolKey,
          await browserIntentDigest(intentBase.input, intentBase.grantEpoch),
          toolUseId,
          call.managed
        );
    if (shared) {
      // Several waits for one run, tool and digest share the request, and
      // each gets its own intent: two identical calls need two intents.
      if (shared.toolUseId !== toolUseId) {
        await intents.stage({ ...intentBase, requestId: shared.id });
      }
      return waitOn(shared.id, shared.kind as "approval" | "browser_grant");
    }
    let summary = hit ? hit.summary : spec.title;
    if (missingInput) {
      summary = `${spec.title} (the runtime sent no input, so this call can't run even if allowed)`;
    }
    const opened = await openBrowserRequest(
      principal,
      run,
      { grant: needsGrant, summary, tool, toolKey: request.toolKey, toolUseId },
      call.settings.machineId
    );
    if (!missingInput) {
      await intents.stage({ ...intentBase, requestId: opened.id });
    }
    return waitOn(opened.id, needsGrant ? "browser_grant" : "approval");
  };

  const browserCall = async (
    principal: Principal,
    run: RunRecord,
    request: GateRequest,
    tool: BrowserToolName
  ): Promise<GateDecision> => {
    const call = await browserCallOf(run, request, tool);
    if (!call) {
      return { action: "allow" };
    }
    if (
      call.settings.backend === "shared_tab" &&
      (tool === "browser_new_tab" ||
        tool === "browser_close_tab" ||
        tool === "browser_capabilities")
    ) {
      // Dispatch answers unsupported or reports capabilities without touching a tab.
      return { action: "allow" };
    }
    const rules = await browserRules(principal, run, request, tool, call);
    const { hit, missingInput, needsGrant, spec, toolAsks } = rules;
    const otherRule = toolAsks || needsGrant || missingInput;
    // Rule 5: a person who approved the page's jump to this origin approved
    // the next navigation there. It is consumed here, once, and the call gets
    // its own intent; a lost race asks again.
    if (!otherRule && hit && (await usesLateApproval(run, hit))) {
      const { intentId } = await intents.mint({
        ...rules.intentBase,
        requestId: null,
      });
      return { action: "allow", intentId };
    }
    if (otherRule || hit) {
      return await browserWait(principal, run, request, tool, call, rules);
    }
    if (!spec.inputRules && call.settings.backend !== "shared_tab") {
      return { action: "allow" };
    }
    const { intentId } = await intents.mint({
      ...rules.intentBase,
      requestId: null,
    });
    return { action: "allow", intentId };
  };

  const evaluate = async (
    principal: Principal,
    raw: GateRequest
  ): Promise<GateDecision> => {
    const request = gateRequestSchema.parse(raw);
    const run = await requireRun(principal, request.runId);
    try {
      return await decide(principal, run, request);
    } catch (error) {
      if (error instanceof GateDenied) {
        return { action: "deny", reason: error.message };
      }
      throw error;
    }
  };

  const decide = async (
    principal: Principal,
    run: RunRecord,
    request: GateRequest
  ): Promise<GateDecision> => {
    const needsInput =
      TAKEOVER_KEYS.has(request.toolKey) ||
      browserToolOfKey(request.toolKey) !== null;
    if (
      needsInput &&
      request.input !== undefined &&
      !gateInputFits(request.input)
    ) {
      throw new GateDenied(
        `The call's input is over ${BROWSER_LIMITS.maxGateInputBytes} bytes, so it can't be checked. Send a smaller input.`
      );
    }
    if (TAKEOVER_KEYS.has(request.toolKey)) {
      if (!request.toolUseId) {
        throw new ServiceError("invalid", "A takeover needs its toolUseId");
      }
      return await takeover(principal, run, request, request.toolUseId);
    }
    const tool = browserToolOfKey(request.toolKey);
    if (tool) {
      return await browserCall(principal, run, request, tool);
    }
    if (
      !(await requests.needsApproval(principal, {
        runId: run.id,
        toolKey: request.toolKey,
      }))
    ) {
      return { action: "allow" };
    }
    if (!request.toolUseId) {
      throw new ServiceError("invalid", "An approval needs its toolUseId");
    }
    const opened = await requests.open(principal, {
      input: request.input ?? {},
      kind: "approval",
      runId: run.id,
      toolKey: request.toolKey,
      toolName: request.toolKey,
      toolUseId: request.toolUseId,
    });
    return waitOn(opened.id, "approval");
  };

  /**
   * Whether a person must be asked, with no side effect: the answer an
   * unflagged client gets (open item 6). It opens nothing, so the old client
   * opening its own request leaves no orphan. A browser call with input
   * rules always asks, because an old client sends no input.
   */
  const required = async (
    principal: Principal,
    raw: GateRequest
  ): Promise<boolean> => {
    const request = gateRequestSchema.parse(raw);
    const tool = browserToolOfKey(request.toolKey);
    if (tool && browserToolSpec(tool).inputRules) {
      return true;
    }
    return await requests.needsApproval(principal, {
      runId: request.runId,
      toolKey: request.toolKey,
    });
  };

  /**
   * Late discovery (rule 5): a click, key press or script started a
   * top-level navigation to an origin the gate could not predict. Answers the
   * request a person approves; it is bound to run and origin only and is
   * consumed by the next top-level navigation there. While it is pending, the
   * same run and origin get the same request.
   */
  const lateOrigin = async (
    principal: Principal,
    input: { origin: string; runId: string }
  ): Promise<{ requestId: string }> => {
    const run = await requireRun(principal, input.runId);
    const inputDigest = await browserInputDigest(input.origin);
    const shared = await combinable(
      run,
      LATE_ORIGIN_TOOL_KEY,
      inputDigest,
      "",
      false
    );
    if (shared) {
      return { requestId: shared.id };
    }
    const opened = await requests.open(principal, {
      input: {},
      kind: "approval",
      runId: run.id,
      summary: `Open ${input.origin} in the browser, where the page tried to go`,
      toolKey: browserToolKey("browser_navigate"),
      toolName: "browser_navigate",
      toolUseId: `late_origin:${ulid()}`,
    });
    await intents.stage({
      conversationId: run.sessionId,
      documentId: null,
      effect: { kind: "navigate", origin: input.origin },
      // Bound to run and origin only, so `consumeOrigin` finds it.
      grantEpoch: null,
      input: input.origin,
      kind: "late_origin",
      requestId: opened.id,
      runId: run.id,
      tabId: null,
      toolKey: LATE_ORIGIN_TOOL_KEY,
      workspaceId: run.workspaceId,
    });
    return { requestId: opened.id };
  };

  /**
   * A conversation's browser lost control or its session (open item 2):
   * every wait on it resolves, cancelled, and every intent of the
   * conversation is void, because its tabs and documents are gone.
   */
  const loseSession = async (input: {
    conversationId: string;
    workspaceId: string;
  }): Promise<number> => {
    const staged = await intents.waitingRequests(input);
    const takeovers = await db
      .select({ id: runRequests.id })
      .from(runRequests)
      .where(
        and(
          eq(runRequests.workspaceId, input.workspaceId),
          eq(runRequests.sessionId, input.conversationId),
          eq(runRequests.kind, "takeover"),
          eq(runRequests.status, "pending"),
          sql`json_extract(${runRequests.display}, '$.target.kind') = 'browser'`
        )
      );
    const browserTakeovers = takeovers.map(({ id }) => id);
    await intents.void({
      conversationId: input.conversationId,
      workspaceId: input.workspaceId,
    });
    return await requests.cancelForBrowserLoss({
      requestIds: [...new Set([...staged, ...browserTakeovers])],
      workspaceId: input.workspaceId,
    });
  };

  return { evaluate, lateOrigin, loseSession, required };
};
export type BrowserGate = ReturnType<typeof createBrowserGate>;
