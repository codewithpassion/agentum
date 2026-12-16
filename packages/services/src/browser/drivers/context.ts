// What every driver factory gets. Built once in `createBrowserSessions`, so a
// driver added later needs no new compose parameter.

import type { Database } from "@repo/db";
import type { Atomic } from "@repo/db/atomic";
import type { EventsService } from "../../events.ts";
import type { Clock } from "../../runs/types.ts";
import type { BrowserStateStore } from "../browser-state.ts";
import type { BrowserCaptures } from "../captures.ts";
import type { BrowserIntents } from "../intents.ts";
import type {
  BrowserHost,
  BrowserObjectStore,
  BrowserRunHost,
} from "../ports.ts";

export interface DriverContext {
  atomic: Atomic;
  /** The Browser Run host (BC.5), set only for the `browser_run` driver. */
  browserRun?: BrowserRunHost;
  captures: BrowserCaptures;
  clock: Pick<Clock, "now">;
  db: Database;
  events: Pick<EventsService, "append" | "insertStatement">;
  /** The backend's host, or undefined when the deployment has none (the driver answers `offline`). */
  host: BrowserHost | undefined;
  /** Live late-discovery approvals, for the Browser Run policy. */
  intents?: Pick<BrowserIntents, "approvedOrigins">;
  objects: BrowserObjectStore;
  states: BrowserStateStore;
}
