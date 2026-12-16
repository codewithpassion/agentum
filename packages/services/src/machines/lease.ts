import type { Database } from "@repo/db";
import { agents } from "@repo/db/schema/agents";
import type { EventType } from "@repo/db/shared";
import type { TakeoverTarget } from "@repo/protocol/requests";
import { and, eq } from "drizzle-orm";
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
 * `release` lets go of whichever person holds it, because a takeover closes by
 * hand-back, cancel, expiry or the run ending, and the person who hands back
 * need not be the one who took control. Releasing a desktop nobody holds does
 * nothing, so a close that is reported twice is harmless. For a browser,
 * `take` claims it for the person (a conflict when another member holds it or
 * the backend has no takeover) and `release` hands it back, which closes the
 * session; hand back is idempotent too.
 */
export const createTakeoverLease = (
  relay: MachineRelayPort,
  browser?: Pick<BrowserTakeovers, "claim" | "handBack">
): TakeoverLease => ({
  release: async (target) => {
    if (target.kind === "browser") {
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
