// Host packages typecheck without the browser globals used by the injected scripts.
import type { Engine, EngineDeps } from "./api.ts";
import type { CdpTransport } from "./transport.ts";

export * from "./api.ts";
export declare function createEngine(
  transport: CdpTransport,
  deps: EngineDeps
): Engine;
