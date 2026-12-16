import type { TickJob } from "./registry.ts";

export const browserJobs: readonly TickJob[] = [
  {
    name: "browser.run-ends",
    run: ({ services }) => services.browserSessions.tick(),
  },
  {
    name: "browser.states",
    run: ({ services, queueBrowserTombstone }) =>
      services.browserStates.sweep(queueBrowserTombstone),
  },
  {
    name: "browser.captures",
    run: ({ services }) => services.browserCaptures.sweep(),
  },
];
