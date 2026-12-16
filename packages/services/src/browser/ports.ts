// What the browser services need from outside `packages/services`. The app
// builds each port in `apps/web/src/server/compose.ts`; services never read
// `env`.

import type {
  Driver,
  DriverCapabilities,
  DriverEndReason,
  DriverOpened,
  DriverSaveOutcome,
  DriverScope,
  EngineCommand,
  EngineResult,
} from "@repo/browser-engine";
import type { BrowserError } from "@repo/protocol/browser";

/** The `BROWSER_STATE` R2 bucket: saved state blobs under `browser-states/` and captures under `captures/`. */
export interface BrowserObjectStore {
  delete: (keys: readonly string[]) => Promise<void>;
  get: (key: string) => Promise<Uint8Array | null>;
  /** One page of keys under a prefix, for the orphan sweep. */
  list: (
    prefix: string,
    cursor?: string
  ) => Promise<{ cursor?: string; keys: string[] }>;
  put: (key: string, bytes: Uint8Array) => Promise<void>;
}

/**
 * The process that owns a live browser on one backend: the Browser Run
 * Durable Object (BC.5), `VmSession` (BC.6), or the machine over the relay
 * (BC.7, BC.8). A host takes the same calls a driver does; the driver adds the
 * server-side rules around them.
 */
export type BrowserHost = Omit<Driver, "backend">;

/** Names one conversation's Browser Run browser: its Durable Object. */
export interface BrowserConversationKey {
  agentId: string;
  conversationId: string;
  workspaceId: string;
}

/**
 * The destination policy the Browser Run driver resolves on the server and
 * hands the host with every call that may open a browser or navigate.
 */
export interface BrowserRunPolicy {
  /**
   * Hostname patterns of the intersected allowlist (exact or `*.` wildcard,
   * at most 50), or null for any public host. Guardrails are built from them
   * at acquire, so a change ends the live browser.
   */
  allowedHosts: string[] | null;
  /** Late-discovery approvals of this run that are live: top-level destinations the engine may reach once. */
  approvedOrigins: string[];
  /** The new-destination rule: an unvisited top-level origin answers `approval`. */
  newDestinations: boolean;
  /** Origins the conversation has visited (from `origins_enc`). */
  visitedOrigins: string[];
}

/** A Live View link minted for the member who claimed a takeover. A bearer credential while it lives. */
export interface BrowserLiveView {
  expiresAt: string;
  url: string;
}

/**
 * The Browser Run host: the conversation's `BrowserRunConversation` Durable
 * Object (spec "Browser Run driver", "Human handoff"). The driver in
 * `drivers/browser-run.ts` adds the server-side rules and the policy.
 */
export interface BrowserRunHost {
  capabilities: (scope: DriverScope) => Promise<DriverCapabilities>;
  /**
   * A member claimed a browser takeover: opens or restores the browser,
   * binds member and generation, and freezes agent operations (they answer
   * `busy`). Refuses another member's claim with `busy`.
   */
  claim: (
    scope: DriverScope,
    policy: BrowserRunPolicy,
    userId: string
  ) => Promise<{ ok: true } | BrowserError>;
  /** The member who holds the takeover claim, or null. */
  claimant: (key: BrowserConversationKey) => Promise<string | null>;
  /** Destroys the live browser and the object's storage. The driver forgets the saved state. Idempotent. */
  end: (scope: DriverScope, reason: DriverEndReason) => Promise<void>;
  execute: (
    scope: DriverScope,
    policy: BrowserRunPolicy,
    command: EngineCommand
  ) => Promise<EngineResult>;
  /**
   * Hand back, cancel or expiry of a takeover: saves with the origins the
   * member visited, closes the session (ending every Live View viewer),
   * rotates the generation and clears the claim. The next call restores.
   * Idempotent; answers who held the claim.
   */
  handBack: (
    key: BrowserConversationKey
  ) => Promise<{ claimant: string | null }>;
  /** A short-lived Live View link in `full` mode, for the claimant only. */
  liveView: (
    key: BrowserConversationKey,
    userId: string
  ) => Promise<BrowserLiveView | BrowserError>;
  open: (
    scope: DriverScope,
    policy: BrowserRunPolicy
  ) => Promise<DriverOpened | BrowserError>;
  /**
   * The run-end notice (rule 7). Answers at once; the object saves and drops
   * the run's claim in its own invocation. Idempotent.
   */
  release: (scope: DriverScope) => Promise<void>;
  save: (scope: DriverScope) => Promise<DriverSaveOutcome>;
}

/** One host per backend. A backend without a host answers `offline`. */
export interface BrowserHosts {
  browser_run?: BrowserRunHost;
  machine?: BrowserHost;
  shared_tab?: BrowserHost;
  vm?: BrowserHost;
}

/**
 * Where the legacy Browser Run path keeps the session ID of a conversation's
 * browser between calls, now that `browser_sessions` is gone. The app keeps
 * it in the Browser Run conversation Durable Object. BC.5 replaces the legacy
 * path and this port with the driver.
 */
export interface LegacyBrowserSessionStore {
  get: (
    conversationKey: string
  ) => Promise<{ sessionId: string; updatedAt: string } | null>;
  put: (
    conversationKey: string,
    value: { sessionId: string; updatedAt: string }
  ) => Promise<void>;
}

/** The Durable Object name of a conversation's Browser Run browser (spec "Browser Run driver"). */
export const browserRunObjectName = (key: {
  agentId: string;
  conversationId: string;
  workspaceId: string;
}): string =>
  `${key.workspaceId}:${key.agentId}:${key.conversationId}:browser_run`;

/** An object store in memory, for tests and for a composition with no `BROWSER_STATE` bucket. */
export const memoryBrowserObjects = (): BrowserObjectStore => {
  const objects = new Map<string, Uint8Array>();
  return {
    delete: (keys) => {
      for (const key of keys) {
        objects.delete(key);
      }
      return Promise.resolve();
    },
    get: (key) => Promise.resolve(objects.get(key) ?? null),
    list: (prefix) =>
      Promise.resolve({
        keys: [...objects.keys()].filter((key) => key.startsWith(prefix)),
      }),
    put: (key, bytes) => {
      objects.set(key, bytes);
      return Promise.resolve();
    },
  };
};

/** A legacy session store in memory, for tests and for a composition with no Browser Run object. */
export const memoryLegacyBrowserSessions = (): LegacyBrowserSessionStore => {
  const saved = new Map<string, { sessionId: string; updatedAt: string }>();
  return {
    get: (key) => Promise.resolve(saved.get(key) ?? null),
    put: (key, value) => {
      saved.set(key, value);
      return Promise.resolve();
    },
  };
};
