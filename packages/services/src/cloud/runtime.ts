import type { Database } from "@repo/db";
import { agents } from "@repo/db/schema/agents";
import { machines } from "@repo/db/schema/machines";
import { runtimeConfigForRun, taskFolderPath } from "@repo/db/shared";
import { and, eq, ne } from "drizzle-orm";
import { z } from "zod";
import { agentPrompt } from "../agent-prompt.ts";
import type { AgentRecord } from "../agents.ts";
import { buildMcpServers } from "../connectors/mcp-servers.ts";
import { agentGrants } from "../library/access.ts";
import { librarySyncScope } from "../library/sync-paths.ts";
import type { LibraryService } from "../library.ts";
import { libraryMemoryReader } from "../memory/prompt.ts";
import { libraryTeamMemoryReader } from "../memory/team.ts";
import { importRunTokenKey, signRunToken } from "../run-tokens.ts";
import { requireOrdinaryMachineRun } from "../runs/guest-scope.ts";
import { buildLaunchContext } from "../runs/launch-context.ts";
import { withHistory } from "../runs/replay.ts";
import type { AdapterDeps, RunRecord, RuntimeAdapter } from "../runs/types.ts";
import { SYSTEM_PRINCIPAL } from "../workspaces.ts";
import { CLOUD_DEFAULT_MODEL, findCloudModel } from "./models.ts";
import { platformUrlMismatch } from "./port-mismatch.ts";
import type { CloudRunnerPort } from "./types.ts";

const describeError = (error: unknown): string =>
  error instanceof Error ? `${error.name}: ${error.message}` : "unknown error";

const computerCapabilities = z.object({
  desktop: z.boolean().default(false),
});

/** Reads `desktop` from a machine's computer capabilities JSON. Anything else is false. */
const desktopOf = (json: string | null): boolean => {
  if (json === null) {
    return false;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return false;
  }
  const result = computerCapabilities.safeParse(parsed);
  return result.success ? result.data.desktop : false;
};

/**
 * Runs in the cloud runner, one Durable Object per session. Dispatch only
 * wakes the runner with what it needs to start. The runner claims the run
 * when it can start it, outside the request. A claim made inside a request
 * that the browser cancels would strand the run until its lease expired. A
 * failed wake leaves the run queued or offered for the minute sweep. The run
 * token is signed before the claim, which is fine because it is only checked
 * when used. With `library`, the agent's memory notes go into its instructions.
 */
export const createCloudRuntime = ({
  library,
  platformUrl,
  requestOrigin,
  runner,
  runTokenKey,
}: {
  library?: Pick<LibraryService, "read">;
  platformUrl: string;
  /** Dev only: the origin of the request that dispatches, to catch a `platformUrl` on another port. */
  requestOrigin?: string;
  runner: CloudRunnerPort;
  runTokenKey: string;
}): RuntimeAdapter => {
  let importedKey: Promise<CryptoKey> | undefined;
  const hmacKey = () => {
    importedKey ??= importRunTokenKey(runTokenKey);
    return importedKey;
  };

  /** The agent's attached computer, absent when none is attached or it is revoked. */
  const computerFor = async (
    db: Database,
    run: RunRecord
  ): Promise<{ desktop: boolean; machineId: string } | undefined> => {
    const [attached] = await db
      .select({ machineId: agents.computerMachineId })
      .from(agents)
      .where(
        and(eq(agents.id, run.agentId), eq(agents.workspaceId, run.workspaceId))
      )
      .limit(1);
    if (!attached?.machineId) {
      return;
    }
    const [machine] = await db
      .select({
        capabilities: machines.computerCapabilities,
        id: machines.id,
      })
      .from(machines)
      .where(
        and(
          eq(machines.id, attached.machineId),
          eq(machines.workspaceId, run.workspaceId),
          ne(machines.status, "revoked")
        )
      )
      .limit(1);
    if (!machine) {
      return;
    }
    return {
      desktop: desktopOf(machine.capabilities),
      machineId: machine.id,
    };
  };

  const startRunner = async (
    db: Database,
    run: RunRecord,
    agent: AgentRecord,
    deps: AdapterDeps
  ): Promise<void> => {
    requireOrdinaryMachineRun(run);
    const computer = await computerFor(db, run);
    const context = await buildLaunchContext(db, run, agent, {
      readMemoryFile: library
        ? libraryMemoryReader(library, run, agent.slug)
        : undefined,
      readTeamMemoryFile: library
        ? libraryTeamMemoryReader(library, run)
        : undefined,
    });
    const runToken = await signRunToken(await hmacKey(), {
      agentId: run.agentId,
      issuedAt: deps.clock.now().getTime(),
      runId: run.id,
      workspaceId: run.workspaceId,
    });
    const { model } = context;
    await runner.start({
      agent: {
        id: agent.id,
        instructions: [
          agentPrompt(agent, context.handoffNames, {
            artifacts: true,
            memory: context.memory,
            multiPerson: context.multiPerson,
          }),
          context.slack,
        ]
          .filter((part) => part !== "")
          .join("\n\n"),
        model:
          run.dryRun && !findCloudModel(model) ? CLOUD_DEFAULT_MODEL : model,
        name: agent.name,
        runtimeConfig: runtimeConfigForRun(
          agent.runtimeConfig,
          run.subagentLevel
        ),
        slug: agent.slug,
      },
      ...(computer ? { computer } : {}),
      inputFileIds: run.inputFileIds,
      library: {
        roots: librarySyncScope(
          agent.slug,
          await agentGrants(db, run.workspaceId, agent.id)
        ),
        ...(run.dryRun
          ? {}
          : { taskFolder: taskFolderPath(agent.slug, run.id) }),
      },
      mcpServers: buildMcpServers({
        connectors: context.connectors,
        platformUrl,
        runToken,
      }),
      run: {
        agentId: run.agentId,
        dryRun: run.dryRun,
        id: run.id,
        inputText: withHistory(context.history, run.inputText),
        sessionId: run.sessionId,
        workspaceId: run.workspaceId,
      },
      runToken,
      ...(context.teamRoom ? { teamRoom: true as const } : {}),
    });
  };

  return {
    cancel: async (_db, run) => {
      try {
        await runner.cancel(run.id, run.sessionId);
      } catch (error) {
        console.error(
          `Stopping cloud run ${run.id} failed: ${describeError(error)}`
        );
      }
    },
    dispatch: async (db, run, agent, deps) => {
      requireOrdinaryMachineRun(run);
      const mismatch = platformUrlMismatch(platformUrl, requestOrigin);
      if (mismatch) {
        await deps.claimRun(SYSTEM_PRINCIPAL, run.id);
        await deps.completeRun(SYSTEM_PRINCIPAL, run.id, {
          error: mismatch,
          status: "failed",
        });
        return;
      }
      try {
        await startRunner(db, run, agent, deps);
      } catch (error) {
        console.error(
          `Starting cloud run ${run.id} failed, the sweep will retry: ${describeError(error)}`
        );
      }
    },
    kind: "cloud",
    offerNextOnEnd: true,
    resume: async (run, request) => {
      requireOrdinaryMachineRun(run);
      await runner.answered?.(run.id, run.sessionId, request.id);
    },
    steer: async (run, message) => {
      try {
        return (await runner.steer?.(run.id, run.sessionId, message)) ?? false;
      } catch (error) {
        console.error(
          `Steering cloud run ${run.id} failed, the message is queued: ${describeError(error)}`
        );
        return false;
      }
    },
  };
};
