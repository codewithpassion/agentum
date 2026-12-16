// What the browser services need from outside `packages/services`. The app
// builds each port in `apps/web/src/server/compose.ts`; services never read
// `env`.

import type { Driver } from "@repo/browser-engine";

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

/** One host per backend. A backend without a host answers `offline`. */
export interface BrowserHosts {
  browser_run?: BrowserHost;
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
