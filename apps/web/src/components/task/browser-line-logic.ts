import type { BrowserBackend } from "@repo/db/shared";
import { dayClockTime, type Viewer } from "#/lib/time.ts";

/** What `browser.status` answers for a conversation that has a browser. */
export interface BrowserLineStatus {
  backend: BrowserBackend;
  durability: "durable" | "degraded" | "none";
  expiresAt: string;
}

const BACKEND_LABELS: Record<BrowserBackend, string> = {
  browser_run: "Browser Run",
  machine: "a computer",
  shared_tab: "a shared Chrome tab",
  vm: "the Linux VM",
};

const DURABILITY_LABELS: Record<BrowserLineStatus["durability"], string> = {
  degraded: "the last save failed",
  durable: "logins saved",
  none: "nothing saved",
};

/** The conversation's capability line: where its browser runs, whether it saves, and when it is forgotten. */
export const browserLine = (
  status: BrowserLineStatus,
  viewer: Viewer
): string =>
  `Browser on ${BACKEND_LABELS[status.backend]} · ${DURABILITY_LABELS[status.durability]} · kept until ${dayClockTime(status.expiresAt, viewer)}`;
