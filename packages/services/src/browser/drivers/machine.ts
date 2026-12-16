// The machine driver: private Chromium on the agent's machine over the relay. Owned by BC.7, which replaces the body;
// the registration line in `registry.ts` already points here.

import type { Driver } from "@repo/browser-engine";
import type { DriverContext } from "./context.ts";
import { unavailableDriver } from "./unavailable.ts";

export const createMachineDriver = (_context: DriverContext): Driver =>
  unavailableDriver("machine", "BC.7");
