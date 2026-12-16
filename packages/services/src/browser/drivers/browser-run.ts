// The browser_run driver (docs/v4/browser-control.md, "Browser Run driver"):
// the conversation's `BrowserRunConversation` Durable Object behind the
// `BrowserRunHost` port. The driver resolves the destination policy from D1
// and hands it to the host with every call that may open a browser or
// navigate. With no host the backend answers `offline`.

import type { Driver, DriverScope, EngineCommand } from "@repo/browser-engine";
import type { BrowserError } from "@repo/protocol/browser";
import { findAgent } from "../../agents.ts";
import type { BrowserRunPolicy } from "../ports.ts";
import { browserSettingsOf, normalizeAllowedHost } from "../settings.ts";
import type { DriverContext } from "./context.ts";

const offline: BrowserError = {
  code: "offline",
  message: "The Browser Run browser is offline.",
  ok: false,
};

/**
 * The agent's allowlist as Guardrails take it, or null for any public host.
 * An entry that no longer normalises drops out, and a list that loses every
 * entry stays empty, so a bad entry never widens the policy to any host.
 */
export const browserRunAllowedHosts = (
  agentId: string,
  runtimeConfig: Record<string, unknown>
): string[] | null => {
  const stored = browserSettingsOf(agentId, runtimeConfig).allowedHosts;
  if (stored.length === 0) {
    return null;
  }
  const hosts = new Set<string>();
  for (const raw of stored) {
    try {
      hosts.add(normalizeAllowedHost(raw));
    } catch {
      // Refused by the settings service on write; a stale entry allows nothing.
    }
  }
  return [...hosts];
};

const commandedOrigin = (command: EngineCommand): string | null => {
  if (
    !command.navigationAuthorized ||
    (command.tool !== "browser_navigate" && command.tool !== "browser_new_tab")
  ) {
    return null;
  }
  try {
    return new URL(command.input.url ?? "").origin;
  } catch {
    return null;
  }
};

/** The destination policy for one call, read fresh from D1 every time. */
export const browserRunPolicy = async (
  context: Pick<DriverContext, "db" | "intents" | "states">,
  scope: DriverScope,
  command?: EngineCommand
): Promise<BrowserRunPolicy> => {
  const agent = await findAgent(context.db, {
    id: scope.agentId,
    workspaceId: scope.workspaceId,
  });
  const config = (agent?.runtimeConfig ?? {}) as Record<string, unknown>;
  const row = await context.states.current(scope);
  const approved =
    scope.runId && context.intents
      ? await context.intents.approvedOrigins({
          runId: scope.runId,
          workspaceId: scope.workspaceId,
        })
      : [];
  // A navigation the gate allowed is approved for its own origin, so the
  // engine never turns it into a late-discovery request.
  const commanded = command ? commandedOrigin(command) : null;
  return {
    // No agent row: allow nothing rather than any host.
    allowedHosts: agent ? browserRunAllowedHosts(scope.agentId, config) : [],
    approvedOrigins: [
      ...new Set(commanded ? [...approved, commanded] : approved),
    ],
    newDestinations: browserSettingsOf(scope.agentId, config).newDestinations,
    visitedOrigins: row ? await context.states.origins(row) : [],
  };
};

export const createBrowserRunDriver = (context: DriverContext): Driver => {
  const { browserRun: host, states } = context;
  const end: Driver["end"] = async (scope, reason) => {
    try {
      await states.forget(scope, scope.generation);
    } finally {
      await host?.end(scope, reason);
    }
  };
  if (!host) {
    return {
      backend: "browser_run",
      capabilities: () =>
        Promise.resolve({
          enforcement: "enforced",
          operations: [],
          popupsAttached: true,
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
  return {
    backend: "browser_run",
    capabilities: (scope) => host.capabilities(scope),
    end,
    execute: async (scope, command) =>
      host.execute(
        scope,
        await browserRunPolicy(context, scope, command),
        command
      ),
    open: async (scope) =>
      host.open(scope, await browserRunPolicy(context, scope)),
    release: (scope) => host.release(scope),
    save: (scope) => host.save(scope),
  };
};
