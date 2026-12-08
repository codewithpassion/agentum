/**
 * The proxy-secret rule of an agent's live run limit (parallel runs, PR.4). A
 * Linux VM has one outbound routing, and a `proxy` secret's header is added
 * for the run that set it last. So a Linux VM agent with a proxy secret runs
 * one task at a time: a limit above 1 is refused, and granting it a proxy
 * secret puts its limit back to 1.
 */
import type { Database } from "@repo/db";
import { agents } from "@repo/db/schema/agents";
import { agentSecrets, secrets } from "@repo/db/schema/secrets";
import { and, eq, gt, inArray, sql } from "drizzle-orm";
import { SQLiteColumn } from "drizzle-orm/sqlite-core";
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

/**
 * The live run limit an object carries, when it has one. The agent row and the
 * update patch get the field from the live run limit tasks, so until then it is
 * read when present and absent otherwise.
 */
export const limitIn = (value: object): number | undefined => {
  const limit: unknown = Reflect.get(value, "liveRunLimit");
  return typeof limit === "number" ? limit : undefined;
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

/** `agents.live_run_limit` once the schema has it. Until then every agent runs at 1, and there is nothing to reset. */
const schemaLimitColumn = (): SQLiteColumn | undefined => {
  const column: unknown = Reflect.get(agents, "liveRunLimit");
  return column instanceof SQLiteColumn ? column : undefined;
};

/** Sets the limit of `agentIds` that are above 1 back to 1, and returns the ids it changed. */
export const holdAtOne = async (
  db: Database,
  workspaceId: string,
  agentIds: readonly string[],
  column: SQLiteColumn | undefined = schemaLimitColumn()
): Promise<string[]> => {
  if (column === undefined || agentIds.length === 0) {
    return [];
  }
  const rows = await db.all<{ id: string }>(
    sql`UPDATE ${agents} SET ${sql.identifier(column.name)} = 1 WHERE ${and(
      eq(agents.workspaceId, workspaceId),
      inArray(agents.id, [...agentIds]),
      gt(column, 1)
    )} RETURNING ${sql.identifier(agents.id.name)}`
  );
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
