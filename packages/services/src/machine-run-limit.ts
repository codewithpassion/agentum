/**
 * The machine rule of an agent's live run limit (PR.10): a machine agent goes
 * above 1 only when its machine's client said in its last hello that it runs
 * several runs of one agent at once (`parallel-runs` in `machines.capabilities`).
 */
import type { Database } from "@repo/db";
import { machines } from "@repo/db/schema/machines";
import { FEATURE_PARALLEL_RUNS } from "@repo/protocol/machine";
import { and, eq } from "drizzle-orm";

export const MACHINE_LIMIT_MESSAGE =
  "This machine's agentum client runs one task at a time. Update the client on that machine to run more at once.";

const parseConfig = (text: string): Record<string, unknown> => {
  try {
    const value: unknown = JSON.parse(text);
    return value !== null && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
};

/** Whether the machine's client runs several runs of one agent at once. */
export const machineRunsParallel = async (
  db: Database,
  workspaceId: string,
  machineId: string
): Promise<boolean> => {
  const [row] = await db
    .select({ capabilities: machines.capabilities })
    .from(machines)
    .where(
      and(eq(machines.id, machineId), eq(machines.workspaceId, workspaceId))
    )
    .limit(1);
  const { features } = parseConfig(row?.capabilities ?? "{}");
  return Array.isArray(features) && features.includes(FEATURE_PARALLEL_RUNS);
};
