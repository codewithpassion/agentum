// `agents.browserSettings` (docs/v4/browser-control.md, "Settings"): the only
// way to change an agent's browser location, mode, new-destination rule,
// allowlist, machine opt-in and the on/off switch. Any member who can read the
// agent reads them; the agent's owner or an org admin, on a browser session,
// changes them.

import type { Database } from "@repo/db";
import { agents } from "@repo/db/schema/agents";
import { machines } from "@repo/db/schema/machines";
import { sessions } from "@repo/db/schema/sessions";
import {
  BROWSER_ALLOWED_HOSTS_KEY,
  BROWSER_LOCATION_KEY,
  BROWSER_LOCATIONS,
  BROWSER_MACHINE_ID_KEY,
  BROWSER_MODE_KEY,
  BROWSER_MODES,
  BROWSER_NEW_DESTINATIONS_KEY,
  BROWSER_SETTINGS_DEFAULTS,
  type BrowserLocation,
  type BrowserMode,
  browserEnabled,
  browserRuntimeConfigSchema,
} from "@repo/protocol/browser";
import { and, eq, exists, isNull, ne } from "drizzle-orm";
import { z } from "zod";
import { authorize } from "../authz.ts";
import { cloudEnvironmentOf } from "../cloud/environment.ts";
import { ServiceError } from "../errors.ts";
import type { EventsService } from "../events.ts";
import {
  readableWorkspace,
  requireAgentOwnerOrAdmin,
  requireSession,
} from "../guards.ts";
import type { Principal } from "../workspaces.ts";
import type { BrowserEndCause } from "./session.ts";

/** Guardrails take at most 50 hostname patterns with one wildcard each and no scheme or port. */
export const MAX_BROWSER_ALLOWLIST = 50;

export const browserSettingsInputSchema = z.strictObject({
  agentId: z.string().min(1).max(200),
  /** Hostname patterns; validated against the Guardrails limits by the service. Empty means any public origin. */
  allowedHosts: z
    .array(z.string().min(1).max(253))
    .max(MAX_BROWSER_ALLOWLIST)
    .optional(),
  /** The on/off switch (`runtimeConfig.browser`). */
  enabled: z.boolean().optional(),
  location: z.enum(BROWSER_LOCATIONS).optional(),
  mode: z.enum(BROWSER_MODES).optional(),
  newDestinations: z.boolean().optional(),
});
export type BrowserSettingsInput = z.input<typeof browserSettingsInputSchema>;

/** An agent's browser settings, read from its runtime config with the defaults filled in. */
export interface BrowserSettings {
  agentId: string;
  allowedHosts: string[];
  enabled: boolean;
  location: BrowserLocation;
  /** The machine a machine-browser opt-in was approved for, or null. */
  machineId: string | null;
  mode: BrowserMode;
  newDestinations: boolean;
}

export interface BrowserSettingsService {
  get: (principal: Principal, agentId: string) => Promise<BrowserSettings>;
  /** Validates against the agent's VM, machine and the Guardrails limits, and ends the conversation browsers when location or mode changes. */
  update: (
    principal: Principal,
    input: BrowserSettingsInput
  ) => Promise<BrowserSettings>;
}

/** Ends the browsers of every conversation of one agent. */
export type EndAgentBrowsers = (input: {
  agentId: string;
  cause: BrowserEndCause;
  workspaceId: string;
}) => Promise<void>;

const READ = "agents.read";
const UPDATE = "agents.update";

const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const FORBIDDEN_IN_HOST = /[\s/:@?#%\\[\]]/;
const WILDCARD_PREFIX = "*.";

/**
 * One allowlist entry as Guardrails takes it, lowercased and IDNA-normalised:
 * a hostname, or `*.` and a hostname. No scheme, port, path or second
 * wildcard. Throws `invalid` naming the entry.
 */
export const normalizeAllowedHost = (raw: string): string => {
  const refuse = (why: string): never => {
    throw new ServiceError("invalid", `"${raw}" ${why}`);
  };
  const entry = raw.trim();
  if (FORBIDDEN_IN_HOST.test(entry)) {
    refuse("is not a plain hostname. Leave out the scheme, port and path.");
  }
  const wildcard = entry.startsWith(WILDCARD_PREFIX);
  const rest = wildcard ? entry.slice(WILDCARD_PREFIX.length) : entry;
  if (rest.includes("*")) {
    refuse('may use one wildcard, only as a leading "*."');
  }
  let host = "";
  try {
    host = new URL(`https://${rest}`).hostname;
  } catch {
    refuse("is not a valid hostname.");
  }
  const labels = host.split(".");
  if (
    host.length > 253 - (wildcard ? 2 : 0) ||
    !labels.every((label) => LABEL.test(label))
  ) {
    refuse("is not a valid hostname.");
  }
  return wildcard ? `${WILDCARD_PREFIX}${host}` : host;
};

/** The allowlist normalised, refusing duplicates. */
const normalizeAllowlist = (hosts: readonly string[]): string[] => {
  const seen = new Set<string>();
  for (const raw of hosts) {
    const host = normalizeAllowedHost(raw);
    if (seen.has(host)) {
      throw new ServiceError("invalid", `"${host}" is listed twice.`);
    }
    seen.add(host);
  }
  return [...seen];
};

type Config = Record<string, unknown>;

/** Where the browser runs and the machine opt-in, which a move to another runtime or machine does not keep. */
export const withoutBrowserPlacement = <T extends Config>(
  runtimeConfig: T
): T => {
  const {
    [BROWSER_LOCATION_KEY]: _location,
    [BROWSER_MODE_KEY]: _mode,
    [BROWSER_MACHINE_ID_KEY]: _machine,
    ...rest
  } = runtimeConfig;
  return rest as T;
};

/** The settings a runtime config holds, defaults filled in. Unreadable values read as their defaults. */
export const browserSettingsOf = (
  agentId: string,
  config: Config
): BrowserSettings => {
  const parsed = browserRuntimeConfigSchema.safeParse(config);
  const stored = parsed.success ? parsed.data : {};
  return {
    agentId,
    allowedHosts: stored[BROWSER_ALLOWED_HOSTS_KEY] ?? [],
    enabled: browserEnabled(config),
    location:
      stored[BROWSER_LOCATION_KEY] ??
      BROWSER_SETTINGS_DEFAULTS[BROWSER_LOCATION_KEY],
    machineId: stored[BROWSER_MACHINE_ID_KEY] ?? null,
    mode:
      stored[BROWSER_MODE_KEY] ?? BROWSER_SETTINGS_DEFAULTS[BROWSER_MODE_KEY],
    newDestinations:
      stored[BROWSER_NEW_DESTINATIONS_KEY] ??
      BROWSER_SETTINGS_DEFAULTS[BROWSER_NEW_DESTINATIONS_KEY],
  };
};

interface AgentRow {
  computerMachineId: string | null;
  createdBy: string;
  machineId: string | null;
  ownerUserId: string | null;
  runtime: string;
  runtimeConfig: string;
}

/** The machine the agent's browser would run on: a machine agent's own, or a cloud or managed agent's computer. */
const machineOf = (agent: AgentRow): string | null =>
  agent.runtime === "machine" ? agent.machineId : agent.computerMachineId;

/** `config` with `key` set to `value`, or without it when `value` is undefined. */
const withKey = (config: Config, key: string, value: unknown): Config => {
  const { [key]: _, ...rest } = config;
  return value === undefined ? rest : { ...rest, [key]: value };
};

/** The machine opt-in the input leaves, after checking the location and mode against the agent. */
const checkedMachine = (
  agent: AgentRow,
  config: Config,
  input: z.output<typeof browserSettingsInputSchema>
): string | null => {
  const current = browserSettingsOf("", config);
  const location = input.location ?? current.location;
  const mode = input.mode ?? current.mode;
  if (input.location === "vm") {
    const hasVm =
      agent.runtime === "cloud" && cloudEnvironmentOf(config) === "linux-vm";
    if (!hasVm) {
      throw new ServiceError(
        "invalid",
        "This agent has no Linux VM. Give it the Linux VM environment first."
      );
    }
  }
  let machineId = location === "machine" ? current.machineId : null;
  if (input.location === "machine") {
    machineId = machineOf(agent);
    if (machineId === null) {
      throw new ServiceError(
        "invalid",
        "This agent has no computer. Pair one with it first."
      );
    }
  }
  if (mode === "shared_tab" && location !== "machine") {
    throw new ServiceError(
      "invalid",
      "A shared tab needs the browser on the agent's computer."
    );
  }
  return machineId;
};

/** The runtime config the input asks for, validated against the agent. */
const nextConfig = (
  agent: AgentRow,
  config: Config,
  input: z.output<typeof browserSettingsInputSchema>
): Config => {
  const machineId = checkedMachine(agent, config, input);
  let next = config;
  if (input.enabled !== undefined) {
    next = withKey(next, "browser", input.enabled ? undefined : false);
  }
  if (input.location !== undefined) {
    next = withKey(next, BROWSER_LOCATION_KEY, input.location);
  }
  if (input.mode !== undefined) {
    next = withKey(next, BROWSER_MODE_KEY, input.mode);
  }
  if (input.newDestinations !== undefined) {
    next = withKey(next, BROWSER_NEW_DESTINATIONS_KEY, input.newDestinations);
  }
  if (input.allowedHosts !== undefined) {
    const hosts = normalizeAllowlist(input.allowedHosts);
    next = withKey(
      next,
      BROWSER_ALLOWED_HOSTS_KEY,
      hosts.length === 0 ? undefined : hosts
    );
  }
  return withKey(next, BROWSER_MACHINE_ID_KEY, machineId ?? undefined);
};

/** The settings whose change differs between two configs. */
const changedKeys = (before: BrowserSettings, after: BrowserSettings) =>
  (
    [
      "enabled",
      "location",
      "mode",
      "machineId",
      "newDestinations",
      "allowedHosts",
    ] as const
  ).filter((key) => JSON.stringify(before[key]) !== JSON.stringify(after[key]));

export const createBrowserSettingsService = ({
  db,
  endBrowsers,
  events,
}: {
  db: Database;
  /** Ends every conversation browser of the agent, after a change a live browser cannot follow. */
  endBrowsers: EndAgentBrowsers;
  events: Pick<EventsService, "append">;
}): BrowserSettingsService => {
  const findAgent = async (
    agentId: string,
    workspaceId: string
  ): Promise<AgentRow> => {
    const [row] = await db
      .select({
        computerMachineId: agents.computerMachineId,
        createdBy: agents.createdBy,
        machineId: agents.machineId,
        ownerUserId: agents.ownerUserId,
        runtime: agents.runtime,
        runtimeConfig: agents.runtimeConfig,
      })
      .from(agents)
      .where(and(eq(agents.id, agentId), eq(agents.workspaceId, workspaceId)))
      .limit(1);
    if (!row) {
      throw new ServiceError("not_found", "Agent not found");
    }
    return row;
  };

  return {
    get: async (principal, agentId) => {
      const workspaceId = readableWorkspace(principal, READ);
      authorize(principal, READ, { kind: "agent", workspaceId });
      const agent = await findAgent(agentId, workspaceId);
      return browserSettingsOf(agentId, JSON.parse(agent.runtimeConfig));
    },

    update: async (principal, raw) => {
      const user = requireSession(principal, UPDATE);
      const { workspaceId } = user;
      authorize(user, UPDATE, { kind: "agent", workspaceId });
      const input = browserSettingsInputSchema.parse(raw);
      const agent = await findAgent(input.agentId, workspaceId);
      requireAgentOwnerOrAdmin(user, agent, UPDATE);
      const config: Config = JSON.parse(agent.runtimeConfig);
      const next = nextConfig(agent, config, input);
      const before = browserSettingsOf(input.agentId, config);
      const after = browserSettingsOf(input.agentId, next);
      const changed = changedKeys(before, after);
      if (changed.length === 0) {
        return after;
      }
      // One statement, and only over the config that was read, so a
      // concurrent change is never overwritten.
      const [saved] = await db
        .update(agents)
        .set({ runtimeConfig: JSON.stringify(next) })
        .where(
          and(
            eq(agents.id, input.agentId),
            eq(agents.workspaceId, workspaceId),
            eq(agents.runtimeConfig, agent.runtimeConfig),
            after.machineId
              ? and(
                  eq(
                    agent.runtime === "machine"
                      ? agents.machineId
                      : agents.computerMachineId,
                    after.machineId
                  ),
                  exists(
                    db
                      .select({ id: machines.id })
                      .from(machines)
                      .where(
                        and(
                          eq(machines.id, after.machineId),
                          eq(machines.workspaceId, workspaceId),
                          ne(machines.status, "revoked")
                        )
                      )
                  )
                )
              : undefined
          )
        )
        .returning({ id: agents.id });
      if (!saved) {
        throw new ServiceError("conflict", "The agent changed, try again");
      }
      await events.append({
        actor: { id: user.userId, kind: "user" },
        agentId: input.agentId,
        payload: { browser: changed, changed: ["runtimeConfig"] },
        type: "agent.updated",
        workspaceId,
      });
      // A live browser cannot move or change mode, and Guardrails are fixed
      // per Browser Run session, so these end the conversation browsers.
      const placementChanged = changed.some(
        (key) => key === "location" || key === "mode" || key === "machineId"
      );
      const guardrailsChanged =
        changed.includes("allowedHosts") && after.location === "browser_run";
      if (placementChanged || guardrailsChanged) {
        await endBrowsers({
          agentId: input.agentId,
          cause: placementChanged ? "settings_changed" : "guardrails_changed",
          workspaceId,
        });
      }
      return after;
    },
  };
};

/** `EndAgentBrowsers` over a conversation ender: every conversation of the agent, one by one. */
export const endAgentBrowsers =
  ({
    db,
    endConversation,
  }: {
    db: Database;
    endConversation: (input: {
      cause: BrowserEndCause;
      conversationId: string;
      workspaceId: string;
    }) => Promise<void>;
  }): EndAgentBrowsers =>
  async ({ agentId, cause, workspaceId }) => {
    // An archived conversation's browser ended when it was archived.
    const rows = await db
      .select({ id: sessions.id })
      .from(sessions)
      .where(
        and(
          eq(sessions.agentId, agentId),
          eq(sessions.workspaceId, workspaceId),
          isNull(sessions.archivedAt)
        )
      );
    await Promise.all(
      rows.map((row) =>
        endConversation({ cause, conversationId: row.id, workspaceId })
      )
    );
  };
