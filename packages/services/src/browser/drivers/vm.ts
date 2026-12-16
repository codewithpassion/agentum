// The vm driver: the agent's Linux VM supervisor. Owned by BC.6, which replaces the body;
// the registration line in `registry.ts` already points here.

import type { Driver } from "@repo/browser-engine";
import type { DriverContext } from "./context.ts";
import { unavailableDriver } from "./unavailable.ts";

export const createVmDriver = (_context: DriverContext): Driver =>
  unavailableDriver("vm", "BC.6");
