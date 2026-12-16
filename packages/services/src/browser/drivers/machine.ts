import type { Driver, DriverScope } from "@repo/browser-engine";
import { agents } from "@repo/db/schema/agents";
import { browserStates } from "@repo/db/schema/browser";
import type { BrowserError } from "@repo/protocol/browser";
import { and, eq, exists, gt, isNull, or, sql } from "drizzle-orm";
import { browserRunPolicy } from "./browser-run.ts";
import type { DriverContext } from "./context.ts";

const offline: BrowserError = {
  code: "offline",
  message: "The machine browser is offline.",
  ok: false,
};
// The first opener pins the opaque id. Concurrent openers observe the
// winner, and a stale opener cannot attach after the agent has moved.
export function createMachineDriver({
  db,
  clock,
  host,
  states,
  intents,
}: Pick<
  DriverContext,
  "db" | "clock" | "host" | "states" | "intents"
>): Driver {
  async function resolve(
    scope: DriverScope,
    opening = false
  ): Promise<DriverScope | null> {
    const { machineId, stateId, generation, workspaceId, agentId } = scope;
    if (!machineId || scope.backend !== "machine" || scope.mode !== "private") {
      return null;
    }
    if (!stateId) {
      return scope.profileId ? scope : null;
    }
    if (opening) {
      const [bound] = await db
        .update(browserStates)
        .set({
          machineId,
          profileId: sql`coalesce(${browserStates.profileId},${scope.profileId ?? crypto.randomUUID()})`,
        })
        .where(
          and(
            eq(browserStates.workspaceId, workspaceId),
            eq(browserStates.agentId, agentId),
            eq(browserStates.id, stateId),
            eq(browserStates.conversationId, scope.conversationId),
            eq(browserStates.backend, "machine"),
            eq(browserStates.generation, generation),
            gt(browserStates.expiresAt, clock.now().toISOString()),
            or(
              isNull(browserStates.machineId),
              eq(browserStates.machineId, machineId)
            ),
            exists(
              db
                .select({ id: agents.id })
                .from(agents)
                .where(
                  and(
                    eq(agents.id, agentId),
                    eq(agents.workspaceId, workspaceId),
                    sql`json_extract(${agents.runtimeConfig},'$.browserMachineId')=${machineId}`
                  )
                )
            )
          )
        )
        .returning({ profileId: browserStates.profileId });
      return bound?.profileId ? { ...scope, profileId: bound.profileId } : null;
    }
    const row = await states.current(scope);
    if (
      !row?.profileId ||
      row.id !== stateId ||
      row.generation !== generation ||
      row.machineId !== machineId
    ) {
      return null;
    }
    return { ...scope, profileId: row.profileId };
  }
  const end: Driver["end"] = async (scope, reason) => {
    // Forget persists the tombstone before deleting the row. A disposable
    // browser without a D1 row must be ended directly.
    if (scope.stateId) {
      await states.forget(scope, scope.generation);
    } else if (scope.profileId) {
      await host?.end(scope, reason);
    }
  };
  if (host) {
    return {
      backend: "machine",
      ...host,
      end,
      async execute(scope, command) {
        const bound = await resolve(scope);
        return bound
          ? host.execute(
              bound,
              command,
              await browserRunPolicy({ db, intents, states }, bound, command)
            )
          : { newOrigins: [], outcome: offline };
      },
      async open(scope) {
        const bound = await resolve(scope, true);
        return bound ? host.open(bound) : offline;
      },
      async release(scope) {
        const bound = await resolve(scope);
        if (bound) {
          await host.release(bound);
        }
      },
    };
  }
  return {
    backend: "machine",
    capabilities: () =>
      Promise.resolve({
        enforcement: "advisory",
        operations: [],
        popupsAttached: false,
        recording: "idle",
        restore: "failed",
        takeover: false,
      }),
    end,
    execute: () => Promise.resolve({ newOrigins: [], outcome: offline }),
    open: () => Promise.resolve(offline),
    release: () => Promise.resolve(),
    save: () => Promise.resolve({ reason: "failed", saved: false }),
  };
}
