// The Browser Run host for one conversation (docs/v4/browser-control.md,
// "Browser Run driver", "Human handoff", "Saved browser state"). Every port is
// injected, so it runs under `bun test`; `browser-run-object.ts` wires it into
// the `BrowserRunConversation` Durable Object.
//
// The object keeps the engine's CDP connection from the first call until it
// closes the session. One alarm multiplexes the 60-second heartbeat (which
// pings over CDP so the outbound WebSocket never idles out), the 30-second
// dirty save, the 2-minute save during a run, the release and the idle close
// at last call plus 10 minutes, held while a wait or a takeover is pending,
// for at most 30 minutes after the last call.
import {
  type CdpEvent,
  type CdpTransport,
  type DestinationKind,
  type DestinationVerdict,
  type DriverCapabilities,
  type DriverEndReason,
  type DriverOpened,
  type DriverSaveOutcome,
  type DriverScope,
  type Engine,
  type EngineCommand,
  type EngineDeps,
  type EngineResult,
  type SavedBrowserState,
  TRANSPORT_CLOSED,
} from "@repo/browser-engine";
import { BROWSER_TOOL_NAMES, type BrowserError } from "@repo/protocol/browser";
import type { BrowserStateStore } from "@repo/services/browser/browser-state";
import type {
  BrowserConversationKey,
  BrowserLiveView,
  BrowserRunHost,
  BrowserRunPolicy,
} from "@repo/services/browser/ports";
import { validateUrl } from "@repo/services/browser/rules";
import { matchesHost } from "../../../container/browser/policy.ts";
import { type CdpSocket, cdpWebSocket } from "./cdp-websocket.ts";

export const KEEP_ALIVE_MS = 20 * 60_000;
export const IDLE_MS = 10 * 60_000;
export const HOLD_CAP_MS = 30 * 60_000;
export const HEARTBEAT_MS = 60_000;
export const DIRTY_MS = 30_000;
export const RUN_SAVE_MS = 2 * 60_000;
export const LIVE_VIEW_MS = 5 * 60_000;
const PING_TIMEOUT_MS = 10_000;
const EXPORT_TIMEOUT_MS = 60_000;
const STORAGE_KEY = "browser-run";

/** The native `BROWSER` binding, with `connectSession` already upgraded to an accepted WebSocket. */
export interface BrowserRunBinding {
  acquire: (options: {
    guardrails?: { allowedDomains: string[] };
    keepAlive: number;
    liveViewUrlExpiresInMs: number;
  }) => Promise<{ sessionId: string }>;
  closeSession: (sessionId: string) => Promise<unknown>;
  connectSession: (sessionId: string) => Promise<CdpSocket>;
  getLiveView: (
    sessionId: string,
    options: { expiresInMs: number; mode: "full" }
  ) => Promise<{ devtoolsFrontendUrl: string }>;
}

/** The part of `ctx.storage` the core uses. */
export interface BrowserRunStorage {
  delete: (key: string) => Promise<unknown>;
  get: <T>(key: string) => Promise<T | undefined>;
  put: (key: string, value: unknown) => Promise<void>;
}

interface WaitKey {
  conversationId: string;
  workspaceId: string;
}

export interface BrowserRunCoreDeps {
  binding: BrowserRunBinding;
  clock: { now: () => number };
  createEngine: (transport: CdpTransport, deps: EngineDeps) => Engine;
  deleteAlarm: () => Promise<void>;
  /** A fresh opaque ID for the engine. */
  id: () => string;
  /** The gate's `loseSession`: voids the conversation's waits and intents (open item 2). */
  loseSession: (key: WaitKey) => Promise<unknown>;
  setAlarm: (at: number) => Promise<void>;
  states: () => BrowserStateStore;
  storage: BrowserRunStorage;
  waitsPending: (key: WaitKey) => Promise<boolean>;
}

/** Only identities and times survive eviction. No URL or origin is stored. */
interface Persisted {
  /** The hostnames the session's Guardrails were built from. */
  allowedHosts: string[] | null;
  claim: { generation: number; userId: string } | null;
  dirty: boolean;
  generation: number;
  /** The hand-back marker: the alarm saves, closes and rotates. */
  handingBack?: boolean;
  key: BrowserConversationKey;
  lastCallAt: number;
  lastCheckpointAt: number;
  /** The release marker: the alarm saves and drops the run's claim. */
  releasing: boolean;
  restore: DriverCapabilities["restore"];
  /** The run that holds the browser, until its release. */
  runId: string | null;
  sessionId: string | null;
  stateId: string | null;
}

interface Live {
  closeSocket: () => void;
  controlled: boolean;
  dropped: boolean;
  engine: Engine;
  sessionId: string;
  tracker: ReturnType<typeof trackStorage>;
}

const TOP_LEVEL = new Set<DestinationKind>([
  "navigation",
  "redirect",
  "popup",
  "new_tab",
  "history",
]);
const TRAILING_DOTS = /\.+$/;
const QUOTA = /\b(?:quota|limits?|429|too many requests|rate[- ]limit)/i;

const error = (code: BrowserError["code"], message: string): BrowserError => ({
  code,
  message,
  ok: false,
});
const lost = error("session_lost", "Browser control was lost.");
const unknown = error("outcome_unknown", "Check the page before retrying.");

/** A Browser Run quota or concurrency limit on acquire. Untested against the live binding's error shape. */
export const isQuotaError = (cause: unknown): boolean =>
  QUOTA.test(cause instanceof Error ? cause.message : String(cause));

const rowMatches = (
  row: { generation: number; id: string },
  scope: DriverScope
) =>
  row.generation === scope.generation &&
  !(scope.stateId && scope.stateId !== row.id);

const sameHosts = (a: string[] | null, b: string[] | null) =>
  a === null || b === null
    ? a === b
    : a.length === b.length && [...a].sort().join() === [...b].sort().join();

/** The origin a gated `navigate` or `new_tab` may reach without the new-destination rule. */
const authorizedOrigin = (command: EngineCommand): string | null => {
  if (
    !command.navigationAuthorized ||
    (command.tool !== "browser_navigate" && command.tool !== "browser_new_tab")
  ) {
    return null;
  }
  const { url } = command.input;
  return url && URL.canParse(url) ? new URL(url).origin : null;
};

/**
 * Wraps the transport to know when cookies or localStorage changed: page
 * sessions get `DOMStorage.enable` before they resume, DOMStorage events and
 * navigations mark the browser dirty, and the engine's own
 * `Storage.getCookies` during export reads the cookie baseline. Both are
 * committed only once the export is saved, so a failed save is retried.
 */
export function trackStorage(inner: CdpTransport) {
  const pages = new Set<string>();
  /** Changes seen, and how many of them the last saved export covered. */
  let changes = 0;
  let savedChanges = 0;
  let cookies: string | null = null;
  let exportCookies: string | null = null;
  inner.on(({ method, params }: CdpEvent) => {
    if (method.startsWith("DOMStorage.") || method === "Page.frameNavigated") {
      changes += 1;
    } else if (
      method === "Target.attachedToTarget" &&
      (params.targetInfo as { type?: string } | undefined)?.type === "page"
    ) {
      pages.add(String(params.sessionId));
    } else if (method === "Target.detachedFromTarget") {
      pages.delete(String(params.sessionId));
    }
  });
  const transport: CdpTransport = {
    on: inner.on,
    async send(method, params, sessionId) {
      if (
        sessionId &&
        method === "Runtime.runIfWaitingForDebugger" &&
        pages.has(sessionId)
      ) {
        await inner
          .send("DOMStorage.enable", {}, sessionId)
          .catch(() => undefined);
      }
      const answer = await inner.send(method, params, sessionId);
      if (method === "Storage.getCookies" && !sessionId) {
        exportCookies = JSON.stringify(answer.cookies ?? []);
      }
      return answer;
    },
  };
  return {
    /** True when localStorage, a navigation or the cookie jar changed since the last export. */
    async changed() {
      if (changes !== savedChanges || cookies === null) {
        return true;
      }
      const answer = await inner.send("Storage.getCookies");
      return JSON.stringify(answer.cookies ?? []) !== cookies;
    },
    get dirty() {
      return changes !== savedChanges;
    },
    /**
     * Call before an export. Answers the commit to call once that export is
     * saved: changes after this point stay dirty.
     */
    exporting() {
      const seen = changes;
      exportCookies = null;
      return () => {
        savedChanges = seen;
        if (exportCookies !== null) {
          cookies = exportCookies;
        }
      };
    },
    transport,
  };
}

const withTimeout = <T>(task: Promise<T>, ms: number): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    task,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("CDP ping timed out")), ms);
    }),
  ]).finally(() => clearTimeout(timer));
};

export type BrowserRunCore = BrowserRunHost & { alarm: () => Promise<void> };

export function createBrowserRunCore(deps: BrowserRunCoreDeps): BrowserRunCore {
  const { binding, clock, storage } = deps;
  let state: Persisted | null | undefined;
  let live: Live | null = null;
  let policy: BrowserRunPolicy | null = null;
  /** Visited origins: the policy's, the saved state's and those the engine reported. */
  const visited = new Set<string>();
  /** Origins the member reached during a takeover, added to the state at hand back. */
  const takeover = new Set<string>();
  /** The origin a gated `navigate` or `new_tab` may reach, for that command only. */
  let authorized: string | null = null;
  let inFlight = 0;
  let attemptAt = 0;
  let chain: Promise<unknown> = Promise.resolve();

  /** Lifecycle work runs one at a time; `execute` only waits for it to settle. */
  const serial = <T>(work: () => Promise<T>): Promise<T> => {
    const run = chain.then(work, work);
    chain = run.catch(() => undefined);
    return run;
  };
  const load = async () => {
    if (state === undefined) {
      state = (await storage.get<Persisted>(STORAGE_KEY)) ?? null;
    }
    return state;
  };
  const persist = async () => {
    if (state) {
      state.dirty = live?.tracker.dirty ?? false;
      await storage.put(STORAGE_KEY, state);
    }
  };
  const waitKey = (s: Persisted): WaitKey => ({
    conversationId: s.key.conversationId,
    workspaceId: s.key.workspaceId,
  });
  const currentRow = async () => {
    if (!state) {
      return null;
    }
    const row = await deps
      .states()
      .current({ ...state.key, backend: "browser_run" });
    return row &&
      row.generation === state.generation &&
      (!state.stateId || state.stateId === row.id)
      ? row
      : null;
  };

  /** The alarm this instance set and that has not run yet. */
  let pendingAlarm: number | null = null;
  const setAlarm = async (at: number) => {
    // Never move a pending alarm later, or frequent calls would starve the heartbeat and saves.
    if (pendingAlarm !== null && pendingAlarm <= at) {
      return;
    }
    pendingAlarm = at;
    await deps.setAlarm(at);
  };
  const deleteAlarm = async () => {
    pendingAlarm = null;
    await deps.deleteAlarm();
  };

  const schedule = async () => {
    const now = clock.now();
    const marked = state?.releasing || state?.handingBack;
    if (!state?.sessionId) {
      await (marked ? setAlarm(now) : deleteAlarm());
      return;
    }
    const busy = live?.tracker.dirty || state.runId !== null;
    const due = [
      now + (busy ? DIRTY_MS : HEARTBEAT_MS),
      state.lastCallAt + IDLE_MS,
      state.lastCallAt + HOLD_CAP_MS,
    ].filter((at) => at > now);
    await setAlarm(marked ? now : Math.min(...due));
  };

  const destination = (
    origin: string,
    kind: DestinationKind
  ): DestinationVerdict => {
    if (!(URL.canParse(origin) && validateUrl(origin).ok)) {
      return "deny";
    }
    const host = new URL(origin).hostname.replace(TRAILING_DOTS, "");
    const hosts = state?.allowedHosts ?? null;
    if (hosts && !matchesHost(host, hosts)) {
      return "deny";
    }
    if (!TOP_LEVEL.has(kind)) {
      return "allow";
    }
    // A takeover suspends the new-destination rule for the member's own hops (SSO).
    if (state?.claim) {
      takeover.add(origin);
      return "allow";
    }
    return !policy?.newDestinations ||
      visited.has(origin) ||
      policy.visitedOrigins.includes(origin) ||
      policy.approvedOrigins.includes(origin) ||
      authorized === origin
      ? "allow"
      : "approval";
  };

  const closeLive = async (sessionId: string | null) => {
    const current = live;
    live = null;
    if (current) {
      current.closeSocket();
      await current.engine.close().catch(() => undefined);
    }
    if (sessionId) {
      // Keep-alive is the backstop if this fails. Never close twice.
      await binding.closeSession(sessionId).catch(() => undefined);
    }
    if (state) {
      state.sessionId = null;
    }
  };

  /** Exports and saves. A failed export or save degrades and keeps the last checkpoint. */
  const checkpoint = async (dismiss = false): Promise<DriverSaveOutcome> => {
    const engine = live?.controlled ? live : null;
    if (!(engine && state)) {
      return { reason: "failed", saved: false };
    }
    if (inFlight > 0) {
      return { reason: "unchanged", saved: false };
    }
    const row = await currentRow().catch(() => null);
    if (!row) {
      return { reason: "failed", saved: false };
    }
    attemptAt = clock.now();
    try {
      if (dismiss) {
        await withTimeout(
          engine.engine.dismissIdleDialogs(),
          EXPORT_TIMEOUT_MS
        ).catch(() => undefined);
      }
      const commit = engine.tracker.exporting();
      const { state: exported } = await withTimeout(
        engine.engine.exportState([...visited, ...takeover]),
        EXPORT_TIMEOUT_MS
      );
      const result = await deps.states().save(row, exported);
      if (result.saved) {
        // Only a stored export clears the dirty signal; a failed save retries.
        commit();
        state.lastCheckpointAt = clock.now();
        await persist();
        return result;
      }
      return {
        reason: result.reason === "fenced" ? "failed" : result.reason,
        saved: false,
      };
    } catch {
      await deps
        .states()
        .degrade(row)
        .catch(() => undefined);
      return { reason: "failed", saved: false };
    }
  };

  /** Hand back, cancel or expiry of a takeover: save with the member's origins, close, rotate, clear the claim. */
  const handOver = async () => {
    if (!state?.claim) {
      if (state?.handingBack) {
        state.handingBack = false;
        await persist();
      }
      return;
    }
    const claimant = state.claim.userId;
    const row = await currentRow().catch(() => null);
    if (live?.controlled) {
      await checkpoint();
    } else if (row) {
      await deps
        .states()
        .degrade(row)
        .catch(() => undefined);
    }
    if (row && takeover.size) {
      await deps
        .states()
        .addOrigins(row.id, [...takeover])
        .catch(() => undefined);
    }
    // Closing the whole session ends every Live View viewer.
    await closeLive(state.sessionId);
    if (row) {
      await deps
        .states()
        .rotate(row, { loginUserId: claimant })
        .catch(() => null);
    }
    takeover.clear();
    state.claim = null;
    state.handingBack = false;
    await persist();
  };

  /** The member who holds the claim; none once hand back is marked. */
  const holder = () =>
    state && !state.handingBack ? (state.claim?.userId ?? null) : null;

  /** The browser is gone or uncontrolled with no export possible: close it, degrade, and void the waits. */
  const lose = async () => {
    if (!state) {
      return;
    }
    const holding =
      state.claim !== null ||
      (await deps.waitsPending(waitKey(state)).catch(() => true));
    if (state.claim) {
      await handOver();
    } else {
      const row = await currentRow().catch(() => null);
      if (row) {
        await deps
          .states()
          .degrade(row)
          .catch(() => undefined);
      }
      await closeLive(state.sessionId);
    }
    if (holding) {
      await deps.loseSession(waitKey(state)).catch(() => undefined);
    }
    state.runId = state.releasing ? null : state.runId;
    state.releasing = false;
    await persist();
  };

  const idleClose = async (holding: boolean) => {
    if (!state) {
      return;
    }
    if (state.claim) {
      await handOver();
    } else {
      await checkpoint(true);
      await closeLive(state.sessionId);
    }
    if (holding) {
      await deps.loseSession(waitKey(state)).catch(() => undefined);
    }
    state.runId = null;
    state.releasing = false;
    await persist();
  };

  const usable = (scope: DriverScope, next: BrowserRunPolicy) =>
    live?.controlled === true &&
    live.engine.controlled() &&
    state?.sessionId === live.sessionId &&
    state.generation === scope.generation &&
    sameHosts(state.allowedHosts, next.allowedHosts);

  const acquire = async (
    next: BrowserRunPolicy
  ): Promise<string | BrowserError> => {
    try {
      const { sessionId } = await binding.acquire({
        keepAlive: KEEP_ALIVE_MS,
        liveViewUrlExpiresInMs: LIVE_VIEW_MS,
        ...(next.allowedHosts
          ? { guardrails: { allowedDomains: next.allowedHosts } }
          : {}),
      });
      return sessionId;
    } catch (cause) {
      return isQuotaError(cause)
        ? error("busy", "Browser Run is at its limit. Try again shortly.")
        : error("offline", "The browser could not start.");
    }
  };

  const launch = async (
    scope: DriverScope,
    next: BrowserRunPolicy
  ): Promise<DriverOpened | BrowserError> => {
    const store = deps.states();
    const key = {
      agentId: scope.agentId,
      conversationId: scope.conversationId,
      workspaceId: scope.workspaceId,
    };
    const row = await store.current({ ...key, backend: "browser_run" });
    if (!(row && rowMatches(row, scope))) {
      return lost;
    }
    const saved = await store.load(row);
    if (saved.kind === "session_lost") {
      return lost;
    }
    const origins = await store.origins(row).catch(() => []);
    const acquired = await acquire(next);
    if (typeof acquired !== "string") {
      return acquired;
    }
    const sessionId = acquired;
    const previous = state;
    state = {
      allowedHosts: next.allowedHosts,
      claim:
        previous?.claim?.generation === scope.generation
          ? previous.claim
          : null,
      dirty: false,
      generation: scope.generation,
      key,
      lastCallAt: clock.now(),
      lastCheckpointAt: clock.now(),
      releasing: false,
      restore: "fresh",
      runId: scope.runId,
      sessionId,
      stateId: row.id,
    };
    visited.clear();
    for (const origin of [...origins, ...next.visitedOrigins]) {
      visited.add(origin);
    }
    takeover.clear();
    // Persist the session before restoring, so an eviction mid-restore still closes it.
    await persist();
    try {
      state.restore = await attach(
        sessionId,
        saved.kind === "state" ? saved.state : null
      );
    } catch {
      await closeLive(sessionId);
      await persist();
      return lost;
    }
    await persist();
    await schedule();
    return { resumed: false };
  };

  /** Connects the engine over the session's WebSocket and restores the saved state into it. */
  const attach = async (
    sessionId: string,
    saved: SavedBrowserState | null
  ): Promise<DriverCapabilities["restore"]> => {
    const { close, transport } = cdpWebSocket(
      await binding.connectSession(sessionId)
    );
    const tracker = trackStorage(transport);
    const engine = deps.createEngine(tracker.transport, {
      clock,
      destination,
      id: deps.id,
      onUncontrolled: () => {
        if (live?.engine === engine) {
          live.controlled = false;
        }
      },
    });
    live = {
      closeSocket: close,
      controlled: true,
      dropped: false,
      engine,
      sessionId,
      tracker,
    };
    const current = live;
    transport.on(({ method }) => {
      if (method === TRANSPORT_CLOSED) {
        current.dropped = true;
        current.controlled = false;
      }
    });
    await engine.start();
    if (!saved) {
      return "fresh";
    }
    const { trimmed } = await engine.restoreState(saved);
    return trimmed || saved.trimmed ? "partial" : "restored";
  };

  const open = async (
    scope: DriverScope,
    next: BrowserRunPolicy,
    claiming: boolean
  ): Promise<DriverOpened | BrowserError> => {
    await load();
    // The alarm finishes a marked hand back first; it is due at once.
    if (state?.handingBack) {
      return error("busy", "The browser is being handed back. Try again.");
    }
    if (state?.claim && state.claim.generation !== scope.generation) {
      state.claim = null;
    }
    if (state?.claim && !claiming) {
      return error("busy", "A member has taken over the browser.");
    }
    policy = next;
    for (const origin of next.visitedOrigins) {
      visited.add(origin);
    }
    if (state && usable(scope, next)) {
      if (!claiming) {
        // Only agent calls move the idle deadline; claim() sets it for a new claim.
        state.runId = scope.runId;
        state.releasing = false;
        state.lastCallAt = clock.now();
      }
      await persist();
      await schedule();
      return { resumed: true };
    }
    await retire();
    return launch(scope, next);
  };

  /** Ends the stored session before a new one opens. */
  const retire = async () => {
    if (!state?.sessionId) {
      return;
    }
    if (live?.controlled && state.sessionId === live.sessionId) {
      // A generation or allowlist change: Guardrails are fixed per session.
      await checkpoint();
      await closeLive(state.sessionId);
    } else {
      // Evicted, redeployed or uncontrolled: never trust the old session.
      await lose();
    }
  };

  const fenced = (scope: DriverScope, command: EngineCommand) =>
    !state ||
    state.generation !== scope.generation ||
    command.scope.backend !== "browser_run" ||
    command.scope.conversationId !== scope.conversationId ||
    command.scope.generation !== scope.generation ||
    command.scope.runId !== scope.runId;

  /** One command, never replayed: a throw or a socket drop answers `outcome_unknown`. */
  const run = async (
    current: Live,
    command: EngineCommand
  ): Promise<EngineResult> => {
    inFlight += 1;
    authorized = authorizedOrigin(command);
    try {
      const result = await current.engine.execute(command);
      return current.dropped && !result.outcome.ok
        ? { newOrigins: result.newOrigins, outcome: unknown }
        : result;
    } catch {
      return { newOrigins: [], outcome: unknown };
    } finally {
      inFlight -= 1;
      authorized = null;
    }
  };

  const execute = async (
    scope: DriverScope,
    next: BrowserRunPolicy,
    command: EngineCommand
  ): Promise<EngineResult> => {
    await chain;
    await load();
    if (fenced(scope, command) || !state) {
      return { newOrigins: [], outcome: lost };
    }
    if (state.claim) {
      return {
        newOrigins: [],
        outcome: error("busy", "A member has taken over the browser."),
      };
    }
    const current = live;
    if (!(current?.controlled && state.sessionId === current.sessionId)) {
      return { newOrigins: [], outcome: lost };
    }
    policy = next;
    state.lastCallAt = clock.now();
    state.runId = scope.runId;
    state.releasing = false;
    await persist();
    const result = await run(current, command);
    for (const origin of result.newOrigins) {
      visited.add(origin);
    }
    if (
      result.outcome.ok &&
      (command.tool === "browser_navigate" ||
        command.tool === "browser_close_tab")
    ) {
      await serial(() => checkpoint());
    }
    await schedule();
    return result;
  };

  /** The heartbeat: the session is ours, controlled, and answers a CDP ping. */
  const alive = async (current: Live) =>
    current.controlled &&
    current.sessionId === state?.sessionId &&
    (await withTimeout(
      current.tracker.transport.send("Browser.getVersion"),
      PING_TIMEOUT_MS
    ).then(
      () => true,
      () => false
    ));

  /** Every 2 minutes during a run, or after 30 seconds when cookies or localStorage changed. */
  const saveDue = async (current: Live, now: number) => {
    const since = Math.max(state?.lastCheckpointAt ?? 0, attemptAt);
    if (state?.runId && now - since >= RUN_SAVE_MS) {
      return true;
    }
    return (
      now - since >= DIRTY_MS &&
      (await current.tracker.changed().catch(() => false))
    );
  };

  /** No session: a release only drops the run's claim. */
  const settleClosed = async () => {
    if (state?.releasing) {
      state.runId = null;
      state.releasing = false;
      await persist();
    }
    await deleteAlarm();
  };

  /** The ping failed or the instance is fresh. A dead socket must not be exported over. */
  const dropControl = async (current: Live | null) => {
    if (current) {
      current.controlled = false;
    }
    await lose();
  };

  const alarm = () => {
    // The platform fired it: a later schedule may set any time again.
    pendingAlarm = null;
    return serial(async () => {
      try {
        await load();
        if (!state) {
          return;
        }
        if (state.handingBack) {
          await handOver();
        }
        if (!state.sessionId) {
          await settleClosed();
          return;
        }
        const current = live;
        if (current && (await alive(current))) {
          await tick(current);
        } else {
          await dropControl(current);
        }
        await schedule();
      } catch {
        // The platform retries a throwing alarm. The next one reschedules.
        await schedule().catch(() => undefined);
      }
    });
  };

  /** One heartbeat on a live, controlled session: release, idle close or a due save. */
  const tick = async (current: Live) => {
    if (!state) {
      return;
    }
    if (state.releasing) {
      await checkpoint();
      state.runId = null;
      state.releasing = false;
    }
    const now = clock.now();
    const holding =
      state.claim !== null ||
      (await deps.waitsPending(waitKey(state)).catch(() => false));
    if (
      now >= state.lastCallAt + HOLD_CAP_MS ||
      (now >= state.lastCallAt + IDLE_MS && !holding)
    ) {
      await idleClose(holding);
      return;
    }
    if (await saveDue(current, now)) {
      await checkpoint();
    }
    await persist();
  };

  return {
    alarm,
    capabilities: async () => {
      await load();
      return {
        enforcement: "enforced",
        // The service answers these `unsupported` until BC.9.
        operations: BROWSER_TOOL_NAMES.filter(
          (name) => name !== "browser_fill_secret" && name !== "browser_upload"
        ),
        popupsAttached: true,
        recording: "idle",
        restore: state?.restore ?? "fresh",
        takeover: true,
      };
    },
    claim: (scope, next, userId) =>
      serial(async () => {
        await load();
        const held = holder();
        if (
          held !== null &&
          state?.claim?.generation === scope.generation &&
          held !== userId
        ) {
          return error("busy", "Another member has taken over the browser.");
        }
        const opened = await open(scope, next, true);
        if (!("resumed" in opened)) {
          return opened;
        }
        if (!state) {
          return lost;
        }
        // A re-claim by the same member (a page reload) keeps the cap running.
        if (state.claim?.userId !== userId) {
          takeover.clear();
          state.lastCallAt = clock.now();
        }
        state.claim = { generation: scope.generation, userId };
        await persist();
        await schedule();
        return { ok: true as const };
      }),
    claimant: async () => {
      await load();
      return holder();
    },
    end: (_scope: DriverScope, _reason: DriverEndReason) =>
      serial(async () => {
        await load();
        await closeLive(state?.sessionId ?? null);
        await storage.delete(STORAGE_KEY);
        await deleteAlarm();
        state = null;
        policy = null;
        visited.clear();
        takeover.clear();
      }),
    execute,
    // Answers at once, like `release`: it may run inside an event listener.
    // The alarm saves, closes and rotates.
    handBack: async () => {
      await load();
      const claimant = holder();
      if (state && claimant !== null) {
        state.handingBack = true;
        await persist();
        await setAlarm(clock.now());
      }
      return { claimant };
    },
    liveView: (_key, userId) =>
      serial(async (): Promise<BrowserLiveView | BrowserError> => {
        await load();
        if (!state || holder() !== userId) {
          return error("denied", "Only the member who took over can view it.");
        }
        if (!(state.sessionId && live?.controlled)) {
          return lost;
        }
        try {
          const view = await binding.getLiveView(state.sessionId, {
            expiresInMs: LIVE_VIEW_MS,
            mode: "full",
          });
          return {
            expiresAt: new Date(clock.now() + LIVE_VIEW_MS).toISOString(),
            url: view.devtoolsFrontendUrl,
          };
        } catch {
          return error("offline", "The Live View link could not be made.");
        }
      }),
    open: (scope, next) => serial(() => open(scope, next, false)),
    release: async (scope) => {
      await load();
      if (
        !state ||
        state.generation !== scope.generation ||
        state.runId !== scope.runId
      ) {
        return;
      }
      state.releasing = true;
      await persist();
      await setAlarm(clock.now());
    },
    save: (scope) =>
      serial(async () => {
        await load();
        if (state?.generation !== scope.generation) {
          return { reason: "failed", saved: false };
        }
        return await checkpoint();
      }),
  };
}
