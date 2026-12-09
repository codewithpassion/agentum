/**
 * The proxy-secret rule of an agent's live run limit (parallel runs, PR.4). A
 * Linux VM has one outbound routing, and a `proxy` secret's header is added
 * for the run that set it last. So a Linux VM agent with a proxy secret runs
 * one task at a time: a limit above 1 is refused, and granting it a proxy
 * secret puts its limit back to 1.
 */
import type { Database } from "@repo/db";
import { agents } from "@repo/db/schema/agents";
import { machines } from "@repo/db/schema/machines";
import { agentSecrets, secrets } from "@repo/db/schema/secrets";
import { FEATURE_PARALLEL_RUNS } from "@repo/protocol/machine";
import { and, eq, gt, inArray } from "drizzle-orm";
import { cloudEnvironmentOf } from "./cloud/environment.ts";
import { ServiceError } from "./errors.ts";

export const PROXY_SECRET_LIMIT_MESSAGE =
  "A Linux VM agent with a proxy secret runs one task at a time, because every run needs its own proxy credentials. Remove the proxy secret or use the isolate environment to run more at once.";

/** Refuses a limit above 1 for a Linux VM agent that has a proxy secret. */
export const assertLiveRunLimit = ({
  environment,
  liveRunLimit,
  proxySecret,
}: {
  environment: string;
  liveRunLimit: number;
  proxySecret: boolean;
}): void => {
  if (liveRunLimit > 1 && environment === "linux-vm" && proxySecret) {
    throw new ServiceError("invalid", PROXY_SECRET_LIMIT_MESSAGE);
  }
};

/** Whether the agent has a `proxy` secret granted. */
export const hasProxySecret = async (
  db: Database,
  workspaceId: string,
  agentId: string
): Promise<boolean> => {
  const [row] = await db
    .select({ id: agentSecrets.secretId })
    .from(agentSecrets)
    .innerJoin(secrets, eq(secrets.id, agentSecrets.secretId))
    .where(
      and(
        eq(agentSecrets.workspaceId, workspaceId),
        eq(agentSecrets.agentId, agentId),
        eq(secrets.mode, "proxy")
      )
    )
    .limit(1);
  return row !== undefined;
};

/** The agents among `agentIds` that are cloud Linux VM agents with a `proxy` secret granted. */
export const proxySecretVmAgents = async (
  db: Database,
  workspaceId: string,
  agentIds: readonly string[]
): Promise<string[]> => {
  if (agentIds.length === 0) {
    return [];
  }
  const rows = await db
    .selectDistinct({ id: agents.id, runtimeConfig: agents.runtimeConfig })
    .from(agents)
    .innerJoin(agentSecrets, eq(agentSecrets.agentId, agents.id))
    .innerJoin(secrets, eq(secrets.id, agentSecrets.secretId))
    .where(
      and(
        eq(agents.workspaceId, workspaceId),
        inArray(agents.id, [...agentIds]),
        eq(agents.runtime, "cloud"),
        eq(secrets.mode, "proxy")
      )
    );
  return rows
    .filter(
      (row) => cloudEnvironmentOf(parseConfig(row.runtimeConfig)) === "linux-vm"
    )
    .map((row) => row.id)
    .sort();
};

const parseConfig = (text: string): Record<string, unknown> => {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
};

/** Sets the limit of `agentIds` that are above 1 back to 1, and returns the ids it changed. */
export const holdAtOne = async (
  db: Database,
  workspaceId: string,
  agentIds: readonly string[]
): Promise<string[]> => {
  if (agentIds.length === 0) {
    return [];
  }
  const rows = await db
    .update(agents)
    .set({ liveRunLimit: 1 })
    .where(
      and(
        eq(agents.workspaceId, workspaceId),
        inArray(agents.id, [...agentIds]),
        gt(agents.liveRunLimit, 1)
      )
    )
    .returning({ id: agents.id });
  return rows.map((row) => row.id).sort();
};

/** Puts the Linux VM agents among `agentIds` that now have a proxy secret back to a limit of 1. Returns the ids it changed. */
export const holdProxySecretAgentsAtOne = async (
  db: Database,
  workspaceId: string,
  agentIds: readonly string[]
): Promise<string[]> =>
  holdAtOne(
    db,
    workspaceId,
    await proxySecretVmAgents(db, workspaceId, agentIds)
  );

export const MACHINE_LIMIT_MESSAGE =
  "This machine's agentum client runs one task at a time. Update the client on that machine to run more at once.";

/**
 * Whether the machine's client said in its last hello that it runs several
 * runs of one agent at once (`parallel-runs` in `machines.capabilities`).
 */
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
