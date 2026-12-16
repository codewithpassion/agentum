import type {
  DriverCapabilities,
  DriverOpened,
  DriverSaveOutcome,
  DriverScope,
  EngineCommand,
  EngineResult,
  NavigationPolicy,
  SavedBrowserState,
} from "@repo/browser-engine";
import type { BrowserError } from "@repo/protocol/browser";
import type { Claim } from "./policy.ts";
export type BrowserCall = { scope: DriverScope } & (
  | { op: "open" | "release" | "save" | "end" | "capabilities" }
  | { op: "execute"; command: EngineCommand; policy?: NavigationPolicy }
);
export interface Reply {
  opened?: DriverOpened | BrowserError;
  recording?: boolean;
  restore?: DriverCapabilities["restore"];
  result?: EngineResult;
  saved?: DriverSaveOutcome;
}
export type RequestBody =
  | (BrowserCall & {
      claim?: Claim;
      periodic?: boolean;
      resumeOnly?: boolean;
      state?: SavedBrowserState;
      origins?: string[];
    })
  | { op: "sleep" }
  | { op: "chunk"; id: string };
export interface Body extends Reply {
  state?: SavedBrowserState;
}
export const socketPath = "/run/agentum-browser/supervisor.sock";
export const lost: BrowserError = {
  code: "session_lost",
  message: "Browser control was lost.",
  ok: false,
};
export interface Chunk {
  data: string;
  next?: string;
}
