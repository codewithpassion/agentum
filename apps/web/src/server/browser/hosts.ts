// The hosts that own a live browser, one per backend. Each task adds its own
// line here and its own host file beside this one:
//   browser_run  BC.5  browser-run-host.ts, over BrowserRunConversation
//   vm           BC.6  vm-host.ts, over VmSession
//   machine      BC.7  machine-host.ts, over the machine relay
//   shared_tab   BC.8  shared-tab-host.ts, over the machine relay
// A backend with no host answers `offline`.
import type { BrowserHosts } from "@repo/services/browser/ports";
import { browserRunHost } from "./browser-run-host.ts";
import { machineHost } from "./machine-host.ts";
import { sharedTabHost } from "./shared-tab-host.ts";
import { vmHost } from "./vm-host.ts";

export const browserHostsOf = (env: Env): BrowserHosts => ({
  browser_run: env.BROWSER_RUN_CONVERSATION
    ? browserRunHost(env.BROWSER_RUN_CONVERSATION)
    : undefined,
  machine: env.MACHINE_RELAY ? machineHost(env) : undefined,
  shared_tab: env.MACHINE_RELAY ? sharedTabHost(env) : undefined,
  vm: env.LINUX_VM ? vmHost(env) : undefined,
});
