import type { Database } from "@repo/db";
import { agents } from "@repo/db/schema/agents";
import type { EventType } from "@repo/db/shared";
import { and, eq } from "drizzle-orm";
import { ServiceError } from "../errors.ts";
import type { EventRecord } from "../events.ts";
import type { MachineRelayPort } from "./types.ts";

/**
 * The desktop lease a takeover request needs, backed by the machine's relay.
 * `take` gives the desktop to the person, and refuses with a conflict when the
 * computer has no desktop or is still clearing another person's clipboard.
 * `release` lets go of whichever person holds it, because a takeover closes by
 * hand-back, cancel, expiry or the run ending, and the person who hands back
 * need not be the one who took control. Releasing a desktop nobody holds does
 * nothing, so a close that is reported twice is harmless.
 */
export const createTakeoverLease = (relay: MachineRelayPort) => ({
  release: async (machineId: string): Promise<void> => {
    const { control } = await relay.computerStatus(machineId);
    if (control !== null && control.holder.kind === "human") {
      await relay.releaseHumanLease(machineId, control.holder.userId);
    }
  },
  take: async (machineId: string, userId: string): Promise<void> => {
    const taken = await relay.takeHumanLease(machineId, userId);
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
