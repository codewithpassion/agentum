// The driver registry: one line per backend. Each driver lives in its own
// file, owned by the task that builds it, so parallel tasks never edit this
// one. The browser service picks a driver by the conversation's backend,
// which `browserBackendOf(location, mode)` derives from the agent's settings.

import type { Driver } from "@repo/browser-engine";
import type { BrowserBackend } from "@repo/protocol/browser";
import { createBrowserRunDriver } from "./browser-run.ts";
import type { DriverContext } from "./context.ts";
import { createMachineDriver } from "./machine.ts";
import { createSharedTabDriver } from "./shared-tab.ts";
import { createVmDriver } from "./vm.ts";

export type DriverFactory = (context: DriverContext) => Driver;

export const DRIVER_FACTORIES: Readonly<Record<BrowserBackend, DriverFactory>> =
  {
    browser_run: createBrowserRunDriver,
    machine: createMachineDriver,
    shared_tab: createSharedTabDriver,
    vm: createVmDriver,
  };

export type DriverRegistry = (backend: BrowserBackend) => Driver;

/** Builds every driver once, each with its own backend's host. */
export const createDriverRegistry = (
  context: (backend: BrowserBackend) => DriverContext
): DriverRegistry => {
  const built = new Map<BrowserBackend, Driver>();
  return (backend) => {
    const existing = built.get(backend);
    if (existing) {
      return existing;
    }
    const driver = DRIVER_FACTORIES[backend](context(backend));
    built.set(backend, driver);
    return driver;
  };
};
