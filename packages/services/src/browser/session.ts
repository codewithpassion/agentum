// The browser service's session API (docs/v4/browser-control.md, "One
// service, one engine, four hosts"): checks, session keys and generation
// fencing, the driver registry, run boundaries, peers and audit. Every MCP
// browser tool lands in `call`. BC.1 fixes the types and wires the registry;
// BC.5 fills the bodies, and until then every call answers `unsupported`.
// The five legacy tools still run through `service.ts` meanwhile.

import type { Database } from "@repo/db";
import type { Atomic } from "@repo/db/atomic";
import type {
  BrowserBackend,
  BrowserOutcome,
  BrowserToolInput,
  BrowserToolName,
} from "@repo/protocol/browser";
import type { EventRecord, EventsService } from "../events.ts";
import type { Clock } from "../runs/types.ts";
import type { Principal } from "../workspaces.ts";
import type { BrowserStateStore } from "./browser-state.ts";
import type { BrowserCaptures } from "./captures.ts";
import {
  createDriverRegistry,
  type DriverRegistry,
} from "./drivers/registry.ts";
import type { BrowserIntents } from "./intents.ts";
import { NotImplementedError, unsupported } from "./not-implemented.ts";
import type { BrowserHosts, BrowserObjectStore } from "./ports.ts";

export interface BrowserSessionsDeps {
  atomic: Atomic;
  captures: BrowserCaptures;
  clock: Pick<Clock, "now">;
  db: Database;
  events: Pick<EventsService, "append" | "insertStatement">;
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
 * the takeover service. Only Browser Run has a takeover here; other backends
 * refuse with a conflict.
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

export interface BrowserSessions {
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

export const createBrowserSessions = (
  deps: BrowserSessionsDeps
): BrowserSessions & { drivers: DriverRegistry } => {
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
    objects: deps.objects,
    states: deps.states,
  }));
  return {
    // BC.5: checks, pinning, the driver call and audit.
    call: <Name extends BrowserToolName>() =>
      Promise.resolve({
        outcome: unsupported("BC.5") as BrowserOutcome<Name>,
      }),
    drivers,
    // BC.5: ends the browsers and forgets their state. A no-op until then, so archiving never fails on it.
    endConversation: () => Promise.resolve(),
    forget: () =>
      Promise.reject(new NotImplementedError("Forget browser", "BC.5")),
    // BC.5: run boundaries (rule 7). A no-op until then, so no run end fails on it.
    onEvent: () => Promise.resolve(),
    // BC.5: the capability line. No conversation has a browser state until then.
    status: () => Promise.resolve(null),
    takeovers: {
      claim: () =>
        Promise.reject(new NotImplementedError("Browser takeover", "BC.5")),
      claimant: () => Promise.resolve(null),
      handBack: () => Promise.resolve(),
      liveView: () =>
        Promise.reject(new NotImplementedError("Browser takeover", "BC.5")),
    },
    // BC.5: compares live claims with durable run status.
    tick: () => Promise.resolve(),
    waitsPending: () => Promise.resolve(false),
  };
};
