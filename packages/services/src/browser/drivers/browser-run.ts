// The browser_run driver: the Browser Run conversation Durable Object. Owned by BC.5, which replaces the body;
// the registration line in `registry.ts` already points here.

import type { Driver } from "@repo/browser-engine";
import type { DriverContext } from "./context.ts";
import { unavailableDriver } from "./unavailable.ts";

export const createBrowserRunDriver = (_context: DriverContext): Driver =>
  unavailableDriver("browser_run", "BC.5");
