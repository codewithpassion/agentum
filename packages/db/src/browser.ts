// Query functions for browser control (docs/v4/browser-control.md): saved
// states, their versions, intents and captures. They take a drizzle instance
// and never make one. Writes that must land together come back as unexecuted
// statements for `atomic`. Every read that serves a state or capture refuses
// one past `expires_at`, because the tick that deletes them runs only in
// production.

import { and, eq, gt, lte, sql } from "drizzle-orm";
import type { Database } from "./database.ts";
import {
  browserCaptures,
  browserIntents,
  browserStates,
  browserStateVersions,
} from "./schema/browser.ts";
import type { BrowserBackend } from "./shared.ts";

export type BrowserStateRow = typeof browserStates.$inferSelect;
export type BrowserStateInsert = typeof browserStates.$inferInsert;
export type BrowserStateVersionRow = typeof browserStateVersions.$inferSelect;
export type BrowserStateVersionInsert =
  typeof browserStateVersions.$inferInsert;
export type BrowserIntentRow = typeof browserIntents.$inferSelect;
export type BrowserIntentInsert = typeof browserIntents.$inferInsert;
export type BrowserCaptureRow = typeof browserCaptures.$inferSelect;
export type BrowserCaptureInsert = typeof browserCaptures.$inferInsert;

/** What names one conversation's browser on one backend. */
export interface BrowserStateKey {
  agentId: string;
  backend: BrowserBackend;
  conversationId: string;
  workspaceId: string;
}

/** The state for a key, or null when there is none or it has expired. */
export const findBrowserState = async (
  db: Database,
  key: BrowserStateKey,
  now: string
): Promise<BrowserStateRow | null> => {
  const [row] = await db
    .select()
    .from(browserStates)
    .where(
      and(
        eq(browserStates.workspaceId, key.workspaceId),
        eq(browserStates.agentId, key.agentId),
        eq(browserStates.conversationId, key.conversationId),
        eq(browserStates.backend, key.backend),
        gt(browserStates.expiresAt, now)
      )
    );
  return row ?? null;
};

/** Every unexpired state of a conversation, one per backend it used. */
export const listConversationBrowserStates = (
  db: Database,
  query: { conversationId: string; now: string; workspaceId: string }
): Promise<BrowserStateRow[]> =>
  db
    .select()
    .from(browserStates)
    .where(
      and(
        eq(browserStates.workspaceId, query.workspaceId),
        eq(browserStates.conversationId, query.conversationId),
        gt(browserStates.expiresAt, query.now)
      )
    );

/** States whose live browser a run holds, for run-end handling. */
export const listBrowserStatesClaimedBy = (
  db: Database,
  query: { runId: string; workspaceId: string }
): Promise<BrowserStateRow[]> =>
  db
    .select()
    .from(browserStates)
    .where(
      and(
        eq(browserStates.workspaceId, query.workspaceId),
        eq(browserStates.claimRunId, query.runId)
      )
    );

/** Expired states, oldest first, for the tick to delete. */
export const listExpiredBrowserStates = (
  db: Database,
  query: { limit: number; now: string }
): Promise<BrowserStateRow[]> =>
  db
    .select()
    .from(browserStates)
    .where(lte(browserStates.expiresAt, query.now))
    .orderBy(browserStates.expiresAt)
    .limit(query.limit);

/** One version of a state, whatever its status. */
export const findBrowserStateVersion = async (
  db: Database,
  query: { stateId: string; version: number; workspaceId: string }
): Promise<BrowserStateVersionRow | null> => {
  const [row] = await db
    .select()
    .from(browserStateVersions)
    .where(
      and(
        eq(browserStateVersions.workspaceId, query.workspaceId),
        eq(browserStateVersions.stateId, query.stateId),
        eq(browserStateVersions.version, query.version)
      )
    );
  return row ?? null;
};

/** The next version number a save of this state takes. */
export const nextBrowserStateVersion = async (
  db: Database,
  stateId: string
): Promise<number> => {
  const [row] = await db
    .select({
      max: sql<number | null>`max(${browserStateVersions.version})`,
    })
    .from(browserStateVersions)
    .where(eq(browserStateVersions.stateId, stateId));
  return (row?.max ?? 0) + 1;
};

/** A live, unexpired intent for exactly this run, tool and input digest, oldest first. */
export const findLiveBrowserIntent = async (
  db: Database,
  query: {
    inputDigest: string;
    now: string;
    runId: string;
    toolKey: string;
    workspaceId: string;
  }
): Promise<BrowserIntentRow | null> => {
  const [row] = await db
    .select()
    .from(browserIntents)
    .where(
      and(
        eq(browserIntents.workspaceId, query.workspaceId),
        eq(browserIntents.runId, query.runId),
        eq(browserIntents.toolKey, query.toolKey),
        eq(browserIntents.inputDigest, query.inputDigest),
        eq(browserIntents.status, "live"),
        gt(browserIntents.expiresAt, query.now)
      )
    )
    .orderBy(browserIntents.createdAt)
    .limit(1);
  return row ?? null;
};

/**
 * Consumes one live intent, for `atomic`. The status guard makes a second
 * consume a no-op, so two dispatches never share one intent: the caller checks
 * the returned rows.
 */
export const consumeBrowserIntentStatement = (
  db: Database,
  query: { id: string; now: string; workspaceId: string }
) =>
  db
    .update(browserIntents)
    .set({ consumedAt: query.now, status: "consumed" })
    .where(
      and(
        eq(browserIntents.id, query.id),
        eq(browserIntents.workspaceId, query.workspaceId),
        eq(browserIntents.status, "live"),
        gt(browserIntents.expiresAt, query.now)
      )
    )
    .returning({ id: browserIntents.id });

/** A capture a member may be served, or null when it is unknown or expired. */
export const findBrowserCapture = async (
  db: Database,
  query: { id: string; now: string; workspaceId: string }
): Promise<BrowserCaptureRow | null> => {
  const [row] = await db
    .select()
    .from(browserCaptures)
    .where(
      and(
        eq(browserCaptures.id, query.id),
        eq(browserCaptures.workspaceId, query.workspaceId),
        gt(browserCaptures.expiresAt, query.now)
      )
    );
  return row ?? null;
};

/** Expired captures, oldest first, for the tick to delete with their objects. */
export const listExpiredBrowserCaptures = (
  db: Database,
  query: { limit: number; now: string }
): Promise<BrowserCaptureRow[]> =>
  db
    .select()
    .from(browserCaptures)
    .where(lte(browserCaptures.expiresAt, query.now))
    .orderBy(browserCaptures.expiresAt)
    .limit(query.limit);
