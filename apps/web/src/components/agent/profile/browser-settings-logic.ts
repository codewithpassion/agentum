// Where the agent's browser runs, as the profile shows it. Pure: no React, no calls.

import {
  BROWSER_LOCATION_KEY,
  BROWSER_LOCATIONS,
  BROWSER_MODE_KEY,
  BROWSER_MODES,
  BROWSER_SETTINGS_DEFAULTS,
  type BrowserLocation,
  type BrowserMode,
} from "@repo/protocol/browser";
import { cloudEnvironmentOf } from "@repo/services/cloud/environment";

export const BROWSER_LOCATION_LABELS: Record<BrowserLocation, string> = {
  browser_run: "Browser Run",
  machine: "This agent's computer",
  vm: "Linux VM",
};

export const BROWSER_MODE_LABELS: Record<BrowserMode, string> = {
  private: "Its own browser",
  shared_tab: "A tab you share from Chrome",
};

const isLocation = (value: unknown): value is BrowserLocation =>
  BROWSER_LOCATIONS.some((location) => location === value);
const isMode = (value: unknown): value is BrowserMode =>
  BROWSER_MODES.some((mode) => mode === value);

/** The stored location and mode, or the defaults for a missing or unreadable value. */
export const browserPlacementOf = (
  runtimeConfig: Record<string, unknown>
): { location: BrowserLocation; mode: BrowserMode } => {
  const location = runtimeConfig[BROWSER_LOCATION_KEY];
  const mode = runtimeConfig[BROWSER_MODE_KEY];
  return {
    location: isLocation(location)
      ? location
      : BROWSER_SETTINGS_DEFAULTS[BROWSER_LOCATION_KEY],
    mode: isMode(mode) ? mode : BROWSER_SETTINGS_DEFAULTS[BROWSER_MODE_KEY],
  };
};

/**
 * The locations the agent can pick: Browser Run always, the Linux VM for a
 * cloud agent that has one, the computer for a machine agent or an agent with
 * a paired computer. The stored location stays listed even when it is no
 * longer available, so the picker never shows a value it does not have.
 */
export const browserLocationChoices = (agent: {
  computerMachineId: string | null;
  runtime: string;
  runtimeConfig: Record<string, unknown>;
}): BrowserLocation[] => {
  const hasVm =
    agent.runtime === "cloud" &&
    cloudEnvironmentOf(agent.runtimeConfig) === "linux-vm";
  const hasMachine =
    agent.runtime === "machine" || agent.computerMachineId !== null;
  const current = browserPlacementOf(agent.runtimeConfig).location;
  return BROWSER_LOCATIONS.filter(
    (location) =>
      location === "browser_run" ||
      location === current ||
      (location === "vm" && hasVm) ||
      (location === "machine" && hasMachine)
  );
};

/** The settings to send for a new location: a shared tab only lives on the computer, so leaving it goes back to private. */
export const locationPatch = (
  location: BrowserLocation,
  mode: BrowserMode
): { location: BrowserLocation; mode?: BrowserMode } =>
  location === "machine" || mode === "private"
    ? { location }
    : { location, mode: "private" };
