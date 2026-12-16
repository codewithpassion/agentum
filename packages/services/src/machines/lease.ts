import type { Database } from "@repo/db";
import { agents } from "@repo/db/schema/agents";
import { browserStates } from "@repo/db/schema/browser";
import { runRequests } from "@repo/db/schema/requests";
import type { EventType } from "@repo/db/shared";
import type { TakeoverTarget } from "@repo/protocol/requests";
import { and, eq, sql } from "drizzle-orm";
import type { BrowserTakeovers } from "../browser/session.ts";
import { ServiceError } from "../errors.ts";
import type { EventRecord } from "../events.ts";
import type { MachineRelayPort } from "./types.ts";

/** What a takeover holds while a person has control, keyed by its target. */
export interface TakeoverLease {
  release: (target: TakeoverTarget) => Promise<void>;
  take: (target: TakeoverTarget, userId: string) => Promise<void>;
}

/**
 * The lease a takeover request needs. A computer target is the desktop lease,
 * backed by the machine's relay; a browser target is the conversation's
 * browser, claimed and handed back through the browser service.
 * `take` gives the desktop to the person, and refuses with a conflict when the
 * computer has no desktop or is still clearing another person's clipboard.
 * `release` lets go of whichever person holds it, because a takeover also
 * closes by expiry or the run ending. A member's hand-back or cancel of a
 * browser takeover is checked first: requests refuses it from anyone but the
 * holder (see `takeoverHolder`). Releasing a desktop nobody holds does
 * nothing, so a close that is reported twice is harmless.
 */
export const createTakeoverLease = (
  relay: MachineRelayPort,
  browser?: Pick<BrowserTakeovers, "claim" | "handBack">,
  privateLease?: ReturnType<typeof machineBrowserLease>
): TakeoverLease => ({
  release: async (target) => {
    if (target.kind === "browser") {
      if (target.backend === "machine") {
        await privateLease?.(target.conversationId, null);
        return;
      }
      await browser?.handBack({
        backend: target.backend,
        conversationId: target.conversationId,
      });
      return;
    }
    const { control } = await relay.computerStatus(target.machineId);
    if (control !== null && control.holder.kind === "human") {
      await relay.releaseHumanLease(target.machineId, control.holder.userId);
    }
  },
  take: async (target, userId) => {
    if (target.kind === "browser") {
      if (target.backend === "machine") {
        if (!privateLease) {
          throw new ServiceError(
            "conflict",
            "Browser takeover is not available."
          );
        }
        return privateLease(target.conversationId, userId);
      }
      if (!browser) {
        throw new ServiceError(
          "conflict",
          "Browser takeover is not available."
        );
      }
      await browser.claim(
        { backend: target.backend, conversationId: target.conversationId },
        userId
      );
      return;
    }
    const taken = await relay.takeHumanLease(target.machineId, userId);
    if (!taken.ok) {
      throw new ServiceError("conflict", taken.message);
    }
  },
});

/** The events that end a run, whichever way it ends. */
const RUN_ENDS: ReadonlySet<EventType> = new Set([
  "run.cancelled",
  "run.failed",
  "run.finished",
  "run.interrupted",
  "run.limit_reached",
  "run.repeat_stopped",
]);

/**
 * Lets go of the desktop when a run of an agent with a computer ends, so the
 * next run does not wait for the idle timeout. The relay releases only when
 * that run of that agent holds it, so a repeated end event is harmless.
 * Listening to events covers Stop, the reaper, safeguard stops and managed
 * runs without giving the runs service a relay.
 */
export const createDesktopRelease = ({
  db,
  relay,
}: {
  db: Database;
  relay: Pick<MachineRelayPort, "releaseDesktop">;
}) => ({
  onEvent: async (event: EventRecord): Promise<void> => {
    const { agentId, runId } = event;
    if (!RUN_ENDS.has(event.type) || agentId === null || runId === null) {
      return;
    }
    const [agent] = await db
      .select({ machineId: agents.computerMachineId })
      .from(agents)
      .where(
        and(eq(agents.id, agentId), eq(agents.workspaceId, event.workspaceId))
      )
      .limit(1);
    if (!agent?.machineId) {
      return;
    }
    await relay.releaseDesktop(agent.machineId, { agentId, runId });
  },
});

/** Who holds a machine browser's display, or null when nobody does. */
export type MachineBrowserHolder = (
  machineId: string,
  profileId: string
) => Promise<string | null>;

/**
 * The member holding a takeover's lease, for the targets whose hand-back only
 * that member may give: a machine browser. Other targets answer null, so any
 * member may close them as before.
 */
export function takeoverHolder(db: Database, port: MachineBrowserHolder) {
  return async (target: TakeoverTarget): Promise<string | null> => {
    if (target.kind !== "browser" || target.backend !== "machine") {
      return null;
    }
    const [state] = await db
      .select({
        machineId: browserStates.machineId,
        profileId: browserStates.profileId,
      })
      .from(browserStates)
      .where(
        and(
          eq(browserStates.conversationId, target.conversationId),
          eq(browserStates.backend, "machine")
        )
      );
    if (!(state?.machineId && state.profileId)) {
      return null;
    }
    return await port(state.machineId, state.profileId);
  };
}

export type MachineBrowserLease = (
  machineId: string,
  profileId: string,
  userId: string | null,
  expiresAt: number
) => Promise<boolean>;

// Called from the takeover service after it checked request visibility. Only
// a pending request on this conversation's live claim can start a viewer.
export function machineBrowserLease(db: Database, port: MachineBrowserLease) {
  return async (conversationId: string, userId: string | null) => {
    const [state] = await db
      .select()
      .from(browserStates)
      .where(
        and(
          eq(browserStates.conversationId, conversationId),
          eq(browserStates.backend, "machine")
        )
      );
    if (!(state?.machineId && state.profileId)) {
      if (!userId) {
        return;
      }
      throw new ServiceError("conflict", "The browser is no longer open");
    }
    let expiresAt = 0;
    if (userId) {
      const [request] = await db
        .select()
        .from(runRequests)
        .where(
          and(
            eq(runRequests.workspaceId, state.workspaceId),
            eq(runRequests.agentId, state.agentId),
            eq(runRequests.sessionId, conversationId),
            eq(runRequests.runId, state.claimRunId ?? ""),
            eq(runRequests.kind, "takeover"),
            eq(runRequests.status, "pending"),
            sql`json_extract(${runRequests.display}, '$.target.backend')='machine'`,
            sql`json_extract(${runRequests.display}, '$.target.conversationId')=${conversationId}`
          )
        );
      if (!request) {
        throw new ServiceError("conflict", "No pending browser takeover");
      }
      expiresAt = Math.min(
        Date.parse(request.expiresAt),
        Date.parse(state.expiresAt)
      );
    }
    if (
      !(await port(state.machineId, state.profileId, userId, expiresAt)) &&
      userId
    ) {
      throw new ServiceError("conflict", "The browser display is unavailable");
    }
    if (userId) {
      // Fence the agent before the viewer starts. The first open after
      // hand-back carries the new generation, invalidating all old refs.
      const [claimed] = await db
        .update(browserStates)
        .set({
          generation: state.generation + 1,
          loginUserId: userId,
        })
        .where(
          and(
            eq(browserStates.id, state.id),
            eq(browserStates.generation, state.generation),
            eq(browserStates.profileId, state.profileId)
          )
        )
        .returning({ id: browserStates.id });
      if (!claimed) {
        await port(state.machineId, state.profileId, null, 0);
        throw new ServiceError(
          "conflict",
          "The browser changed during takeover"
        );
      }
    }
  };
}
