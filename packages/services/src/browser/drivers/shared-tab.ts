// The shared_tab driver: a person's Chrome tab through the extension and the
// relay (docs/v4/browser-control.md, "Shared tab on a machine"). A call reaches
// the tab only under the live grant: the state row's grant epoch must equal the
// scope's, on the same machine. The person's tabs are theirs, so the agent
// can't open or close one, and nothing about the tab is saved.

import type { Driver, DriverScope } from "@repo/browser-engine";
import { browserStates } from "@repo/db/schema/browser";
import type { BrowserError, BrowserToolName } from "@repo/protocol/browser";
import { and, eq } from "drizzle-orm";
import { revokeSharedTabGrants } from "../grants.ts";
import { browserRunPolicy } from "./browser-run.ts";
import type { DriverContext } from "./context.ts";

const noGrant: BrowserError = {
  code: "offline",
  message: "No shared Chrome tab is granted to this conversation.",
  ok: false,
};

const unsupported: BrowserError = {
  code: "unsupported",
  message: "A shared tab can't open or close tabs. Use the granted tab.",
  ok: false,
};

const outsideOrigins: BrowserError = {
  code: "denied",
  message: "That page is outside the origins this shared tab allows.",
  ok: false,
};

/** The tools a shared tab never runs: the person's other tabs are not the agent's. */
const TAB_TOOLS: ReadonlySet<BrowserToolName> = new Set([
  "browser_new_tab",
  "browser_close_tab",
]);

/** Whether a URL is on one of the allowed origins. An empty list leaves the machine's own list to decide. */
export const navigationAllowed = (
  allowedOrigins: readonly string[],
  url: unknown
): boolean => {
  if (allowedOrigins.length === 0) {
    return true;
  }
  if (typeof url !== "string") {
    return false;
  }
  try {
    return allowedOrigins.includes(new URL(url).origin);
  } catch {
    return false;
  }
};

export const createSharedTabDriver = ({
  clock,
  db,
  host,
  intents,
  states,
}: Pick<
  DriverContext,
  "clock" | "db" | "host" | "intents" | "states"
>): Driver => {
  /** The scope with the machine's profile ID, or null without a live grant at this epoch. */
  const resolve = async (scope: DriverScope): Promise<DriverScope | null> => {
    if (
      !scope.machineId ||
      scope.backend !== "shared_tab" ||
      scope.mode !== "shared_tab" ||
      scope.grantEpoch <= 0
    ) {
      return null;
    }
    const row = await states.current(scope);
    if (
      !row?.profileId ||
      row.id !== scope.stateId ||
      row.generation !== scope.generation ||
      row.claimRunId !== scope.runId ||
      row.machineId !== scope.machineId ||
      row.grantEpoch !== scope.grantEpoch
    ) {
      return null;
    }
    return { ...scope, profileId: row.profileId };
  };

  /** Ends this conversation's grant at this epoch. The next call asks again. */
  const revoke = (scope: DriverScope) =>
    revokeSharedTabGrants(
      db,
      clock,
      and(
        eq(browserStates.workspaceId, scope.workspaceId),
        eq(browserStates.agentId, scope.agentId),
        eq(browserStates.conversationId, scope.conversationId),
        eq(browserStates.grantEpoch, scope.grantEpoch)
      )
    );

  /**
   * The machine lost the grant without telling the server (a restart, or a
   * stop it could not report). Ending it here lets the gate ask for a new one.
   */
  const revokeIfLost = async (scope: DriverScope, outcome: object) => {
    if ("code" in outcome && outcome.code === "session_lost") {
      await revoke(scope);
    }
  };

  return {
    backend: "shared_tab",
    capabilities: async (scope) => {
      const reported = host ? await host.capabilities(scope) : null;
      const live = reported !== null && (await resolve(scope)) !== null;
      return {
        enforcement: "shared",
        operations: live
          ? reported.operations.filter((tool) => !TAB_TOOLS.has(tool))
          : [],
        // Popups stay unattached: the extension attaches the granted tab only.
        popupsAttached: false,
        recording: reported ? reported.recording : "idle",
        restore: live ? "restored" : "failed",
        takeover: live,
      };
    },
    end: async (scope, reason) => {
      const bound = await resolve(scope);
      await revoke(scope);
      if (bound) {
        await host?.end(bound, reason);
      }
    },
    execute: async (scope, command) => {
      if (TAB_TOOLS.has(command.tool)) {
        return { newOrigins: [], outcome: unsupported };
      }
      if (
        command.tool === "browser_navigate" &&
        !navigationAllowed(scope.allowedOrigins, command.input.url)
      ) {
        return { newOrigins: [], outcome: outsideOrigins };
      }
      const bound = host ? await resolve(scope) : null;
      if (!(bound && host)) {
        return { newOrigins: [], outcome: noGrant };
      }
      if (
        command.tool === "browser_upload" &&
        !(await host.capabilities(bound)).operations.includes(command.tool)
      ) {
        return {
          newOrigins: [],
          outcome: {
            code: "unsupported",
            message: "This shared tab does not support file uploads.",
            ok: false,
          },
        };
      }
      const policy = await browserRunPolicy(
        { db, intents, states },
        bound,
        command
      );
      const result = await host.execute(bound, command, policy);
      await revokeIfLost(scope, result.outcome);
      return result;
    },
    open: async (scope) => {
      const bound = host ? await resolve(scope) : null;
      if (!(bound && host)) {
        return noGrant;
      }
      const opened = await host.open(bound);
      await revokeIfLost(scope, opened);
      return opened;
    },
    release: async (scope) => {
      // The run boundary clears the durable claim first. The original
      // scope still addresses exactly that grant on the machine.
      const bound =
        scope.profileId && scope.grantEpoch ? scope : await resolve(scope);
      await revoke(scope);
      if (bound) {
        await host?.release(bound);
      }
    },
    // The tab is the person's: nothing of it is saved.
    save: () => Promise.resolve({ reason: "unchanged", saved: false }),
  };
};
