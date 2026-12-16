// `agents.browserSettings` (docs/v4/browser-control.md, "Settings"): the only
// way to change an agent's browser location, mode, new-destination rule,
// allowlist and machine opt-in. The agent's owner or an org admin, on a
// browser session. BC.1 fixes the input; BC.3 fills the service.

import type { Database } from "@repo/db";
import {
  BROWSER_LOCATIONS,
  BROWSER_MODES,
  type BrowserLocation,
  type BrowserMode,
} from "@repo/protocol/browser";
import { z } from "zod";
import type { Principal } from "../workspaces.ts";
import { NotImplementedError } from "./not-implemented.ts";

/** Guardrails take at most 50 hostname patterns with one wildcard each and no scheme or port. */
export const MAX_BROWSER_ALLOWLIST = 50;

export const browserSettingsInputSchema = z.strictObject({
  agentId: z.string().min(1).max(200),
  /** Hostname patterns; validated against the Guardrails limits by the service. Empty means any public origin. */
  allowedHosts: z
    .array(z.string().min(1).max(253))
    .max(MAX_BROWSER_ALLOWLIST)
    .optional(),
  location: z.enum(BROWSER_LOCATIONS).optional(),
  mode: z.enum(BROWSER_MODES).optional(),
  newDestinations: z.boolean().optional(),
});
export type BrowserSettingsInput = z.infer<typeof browserSettingsInputSchema>;

/** An agent's browser settings, read from its runtime config with the defaults filled in. */
export interface BrowserSettings {
  agentId: string;
  allowedHosts: string[];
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

export const createBrowserSettingsService = (_deps: {
  db: Database;
}): BrowserSettingsService => ({
  get: () =>
    Promise.reject(new NotImplementedError("browser settings get", "BC.3")),
  update: () =>
    Promise.reject(new NotImplementedError("browser settings update", "BC.3")),
});
