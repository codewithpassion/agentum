// The one error a BC.1 stub throws, naming the task that fills it, so a test
// or a log line says where the work lands.
import type { BrowserError } from "@repo/protocol/browser";

export class NotImplementedError extends Error {
  override readonly name = "NotImplementedError";
  readonly task: string;

  constructor(what: string, task: string) {
    super(`${what} is not implemented yet (${task})`);
    this.task = task;
  }
}

/**
 * The agent-facing answer of a browser operation a later task has not built.
 * `task` names that task for the reader of the call site; the agent sees no
 * task ID.
 */
export const unsupported = (_task: string): BrowserError => ({
  code: "unsupported",
  message: "This browser operation is not available yet.",
  ok: false,
});
