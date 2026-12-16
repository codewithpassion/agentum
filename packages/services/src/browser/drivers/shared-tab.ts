// The shared_tab driver: a person's Chrome tab through the extension and the relay. Owned by BC.8, which replaces the body;
// the registration line in `registry.ts` already points here.

import type { Driver } from "@repo/browser-engine";
import type { DriverContext } from "./context.ts";
import { unavailableDriver } from "./unavailable.ts";

export const createSharedTabDriver = (_context: DriverContext): Driver =>
  unavailableDriver("shared_tab", "BC.8");
