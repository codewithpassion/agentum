// Asks a person before a ruled tool runs, and lets the agent ask a question.
// Kept free of `cloudflare:workers` so bun can test it; `pi-run.ts` supplies the
// requests service and the browser gate, and installs the extension.
//
// Every call asks the server's gate (docs/v4/browser-control.md, "Approvals
// and requests"), which decides and opens any approval, tab grant or takeover
// itself. The hook only waits on the request the gate names.
//
// The gate is a `beforeTool` hook of Pi's tool task, not a wrapper around each
// tool. A tool task runs the hook before it records its intent, so a task cut
// short while the hook waits starts over from the hook after an eviction, with
// no replay policy involved: the hook finds its request again by the tool call
// id and waits again, or goes on at once when the request is closed. Once the
// hook lets the call through, the tool runs under its own replay policy, so a
// call that finished is never run twice and an unsafe one is never rerun. A
// wrapper could not do this: it would need the tool's replay policy for the
// run and a safe one for the wait, and a tool has only one. A hook also covers
// the MCP tools installed later, which a wrap by name cannot.
//
// A dry run answers before any of that: a call that is not read-only is blocked
// with a "Skipped in dry run" text and recorded as a `run.dry_run_skipped`
// event, so the gate is never asked and no request is ever made, and nobody is asked.
//
// A wait ends in one of three ways: `answered(requestId)` (the RPC from the
// platform after an answer, an expiry or a cancel), `checkOpen()` (the lease
// beat, in case the RPC was missed or went to an object that has since been
// evicted), or the call's abort. Each wake reads the request again, so a wake
// that is spurious or early costs one read.
import { awaitWithContext, type Context } from "@earendil-works/chord/context";
import { Type } from "@earendil-works/pi-ai";
import {
  defineExtension,
  type HookApi,
  hook,
  type ToolHookCall,
  type ToolRegistration,
  ToolTask,
} from "@earendil-works/pi-durable";
import {
  browserToolOfKey,
  TAKEOVER_TARGET_KINDS,
} from "@repo/protocol/browser";
import type {
  GateDecision,
  GateRequest,
  GateRequestKind,
} from "@repo/protocol/browser-gate";
import type { Masker } from "@repo/protocol/masker";
import {
  ASK_USER_TOOL,
  outcomeText,
  type Question,
  questionSchema,
  REQUEST_TAKEOVER_TOOL,
  type RequestOutcome,
  toolKey,
} from "@repo/protocol/requests";
import { isServiceError } from "@repo/services/errors";
import { z } from "zod";
import {
  ASK_USER_DRY_RUN_TEXT,
  isReadOnlyCall,
  skippedText,
  summaryOf,
  TAKEOVER_DRY_RUN_TEXT,
} from "./pi-run-dry-run.ts";
import type { ToolOrigin } from "./pi-run-mcp.ts";

/** The extension's name in the registry. */
export const GATE_EXTENSION = "hm-request-gate";

/** How long a denial is trusted for a key that is not a browser key. An answer, or the lease beat, clears it at once. */
export const RULE_CACHE_MS = 30_000;

const takeoverArgsSchema = z.object({
  reason: z.string().min(1),
  target: z.enum(TAKEOVER_TARGET_KINDS).optional(),
});

const ASK_USER_SECTION = "ask-user";
const ASK_USER_PROMPT =
  "Use the ask_user tool when you cannot go on without a person's answer, such as a choice only they can make; it can wait for hours, so try everything else first and ask one clear question.";

/** A question a run opens for a person. `toolUseId` is Pi's tool call id, so opening twice finds the first. */
export interface OpenRequest {
  kind: "question";
  questions: Question[];
  runId: string;
  toolName: string;
  toolUseId: string;
}

/** The requests service and the browser gate as the run itself uses them. `pi-run.ts` binds the system principal. */
export interface GateRequests {
  /**
   * The server's pre-call gate: allows the call, or opens the approval, tab
   * grant or takeover the call needs and names it. Opening again for the same
   * tool call finds the first request.
   */
  evaluate: (request: GateRequest) => Promise<GateDecision>;
  /** Opens the question, or returns the one already open for the tool call. */
  open: (
    input: OpenRequest
  ) => Promise<{ id: string; outcome: RequestOutcome | null }>;
  /** How a request ended, or null while it is pending. */
  outcome: (requestId: string) => Promise<RequestOutcome | null>;
}

export interface GateDeps {
  /** Whether the run the call belongs to is a dry run. */
  isDryRun: () => Promise<boolean>;
  /** The masker for the secrets of the run's agent, or null when it has none. */
  maskerOf: () => Promise<Masker | null>;
  /** The clock for the denial cache, in milliseconds. Defaults to `Date.now`. */
  now?: () => number;
  /** The MCP server and tool a Pi tool name came from, or undefined for any other tool. */
  originOf: (piName: string) => ToolOrigin | undefined;
  /** Writes the `run.dry_run_skipped` event for a call a dry run did not make. */
  recordSkip: (
    runId: string,
    skip: { summary: string; tool: string }
  ) => Promise<void>;
  requests: GateRequests;
  /** The run a tool call belongs to: the session's newest. */
  runIdOf: () => Promise<string>;
  /** The keys of the MCP servers whose tools are installed. */
  serverKeys: () => readonly string[];
}

/** Waits for a request to change, from any of the wakes above. */
const createWaiters = () => {
  const sleepers = new Map<string, Set<() => void>>();

  const watch = (requestId: string) => {
    let wake: () => void = () => undefined;
    const changed = new Promise<void>((resolve) => {
      wake = resolve;
    });
    const set = sleepers.get(requestId) ?? new Set();
    set.add(wake);
    sleepers.set(requestId, set);
    return {
      changed,
      stop: () => {
        set.delete(wake);
        if (set.size === 0 && sleepers.get(requestId) === set) {
          sleepers.delete(requestId);
        }
      },
    };
  };

  const wake = (requestId: string) => {
    for (const resolve of sleepers.get(requestId) ?? []) {
      resolve();
    }
  };

  const wakeAll = () => {
    for (const requestId of [...sleepers.keys()]) {
      wake(requestId);
    }
  };

  return { wake, wakeAll, watch };
};

/**
 * Denials by run and tool key, kept for `RULE_CACHE_MS`. Only a denial is
 * kept: an allow is read again every time, so a guest who joined since is still
 * asked. A browser key is never kept, because its rule depends on the input and
 * the tab.
 */
const createDenials = (now: () => number) => {
  const kept = new Map<string, { at: number; reason: string }>();
  const idOf = (runId: string, key: string) => `${runId}\u0000${key}`;
  return {
    clear: () => kept.clear(),
    recall: (runId: string, key: string): string | undefined => {
      const found = kept.get(idOf(runId, key));
      return found && now() - found.at < RULE_CACHE_MS
        ? found.reason
        : undefined;
    },
    remember: (runId: string, key: string, reason: string) => {
      if (browserToolOfKey(key) === null) {
        kept.set(idOf(runId, key), { at: now(), reason });
      }
    },
  };
};

export const createGate = ({
  isDryRun,
  maskerOf,
  now = Date.now,
  originOf,
  recordSkip,
  requests,
  runIdOf,
  serverKeys,
}: GateDeps) => {
  const waiters = createWaiters();
  const denials = createDenials(now);

  /** How the tool is named in rules. An MCP tool carries the server and name it was listed with. */
  const keyOf = (call: ToolHookCall): string => {
    const origin = originOf(call.name);
    if (origin) {
      return toolKey({
        name: origin.name,
        runtime: "cloud",
        server: origin.server,
      });
    }
    return toolKey({
      name: call.name,
      runtime: "cloud",
      serverKeys: serverKeys(),
    });
  };

  /** Waits until the request is closed. Rejects when the call is aborted. */
  const outcomeOf = async (
    request: { id: string; outcome: RequestOutcome | null },
    context: Context
  ): Promise<RequestOutcome> => {
    if (request.outcome) {
      return request.outcome;
    }
    for (;;) {
      // Watching before the read, so a wake between the read and the wait is not lost.
      const watching = waiters.watch(request.id);
      try {
        // biome-ignore lint/performance/noAwaitInLoops: each pass follows a wake
        const outcome = await requests.outcome(request.id);
        if (outcome) {
          return outcome;
        }
        await awaitWithContext(watching.changed, context);
      } finally {
        watching.stop();
      }
    }
  };

  /** Waits on the request the gate opened, and the text the model reads, or null when the call may run. */
  const waitedText = async (
    wait: { requestId: string; requestKind: GateRequestKind },
    context: Context
  ): Promise<string | null> =>
    outcomeText(
      wait.requestKind,
      await outcomeOf({ id: wait.requestId, outcome: null }, context)
    );

  /** A dry run lets a read-only call through and blocks every other with the text of what it would have done. */
  const skipInDryRun = async (
    call: ToolHookCall,
    runId: string,
    key: string
  ): Promise<{ block: string } | undefined> => {
    if (isReadOnlyCall(call, originOf(call.name))) {
      return;
    }
    const summary = summaryOf(call.arguments, await maskerOf());
    try {
      await recordSkip(runId, { summary, tool: key });
    } catch (error) {
      // The call is blocked all the same: a dry run must never write.
      console.warn(
        "PiRun: recording a dry-run skip failed",
        error instanceof Error ? error.message : String(error)
      );
    }
    return { block: skippedText(key, summary) };
  };

  const beforeTool = async (
    call: ToolHookCall,
    _api: HookApi,
    context: Context
  ): Promise<{ block: string } | undefined> => {
    const dryRun = await isDryRun();
    if (call.name === ASK_USER_TOOL.name) {
      return dryRun ? { block: ASK_USER_DRY_RUN_TEXT } : undefined;
    }
    if (call.name === REQUEST_TAKEOVER_TOOL.name) {
      return dryRun ? { block: TAKEOVER_DRY_RUN_TEXT } : undefined;
    }
    const key = keyOf(call);
    const runId = await runIdOf();
    if (dryRun) {
      return await skipInDryRun(call, runId, key);
    }
    const denied = denials.recall(runId, key);
    if (denied !== undefined) {
      return { block: denied };
    }
    const decision = await requests.evaluate({
      // Pi's arguments are parsed JSON, so they are JSON values.
      input: call.arguments as GateRequest["input"],
      kind: "tool",
      runId,
      toolKey: key,
      toolUseId: call.id,
    });
    if (decision.action === "allow") {
      return;
    }
    if (decision.action === "deny") {
      denials.remember(runId, key, decision.reason);
      return { block: decision.reason };
    }
    const text = await waitedText(decision, context);
    return text === null ? undefined : { block: text };
  };

  /** Replay safe: after an eviction it opens the same request again and waits again. */
  const askUser: ToolRegistration = {
    description: ASK_USER_TOOL.description,
    execute: async (args, api, context) => {
      const question = questionSchema.parse(args);
      const request = await requests.open({
        kind: "question",
        questions: [question],
        runId: await runIdOf(),
        toolName: ASK_USER_TOOL.name,
        toolUseId: api.callId,
      });
      const outcome = await outcomeOf(request, context);
      return {
        isError: outcome.status !== "answered",
        output: [
          { text: outcomeText("question", outcome) ?? "", type: "text" },
        ],
      };
    },
    name: ASK_USER_TOOL.name,
    // Type.Unsafe passes the JSON schema through unchanged.
    parameters: Type.Unsafe(ASK_USER_TOOL.inputSchema),
    replay: "safe",
  };

  /**
   * Replay safe, like `ask_user`: after an eviction the gate finds the same request again and it waits again.
   * The run waits inside the call, and the person's hand-back wakes it. The server opens the takeover
   * through the gate. Not part of `gateExtension`, because only an agent with a desktop computer or a
   * browser that allows takeover has it (`pi-run-computer.ts`).
   */
  const requestTakeover: ToolRegistration = {
    description: REQUEST_TAKEOVER_TOOL.description,
    execute: async (args, api, context) => {
      const { reason, target } = takeoverArgsSchema.parse(args);
      const decision = await requests
        .evaluate({
          input: target === undefined ? { reason } : { reason, target },
          kind: "custom_tool",
          runId: await runIdOf(),
          toolKey: REQUEST_TAKEOVER_TOOL.name,
          toolUseId: api.callId,
        })
        .catch((error: unknown) => {
          if (!isServiceError(error)) {
            throw error;
          }
          // No computer, a takeover already open, or work a peer started: a result, not a failed run.
          return error;
        });
      if (isServiceError(decision) || decision.action !== "wait") {
        // A takeover always needs a person, so an allow is refused all the same.
        let why = "the gate opened no request";
        if (isServiceError(decision)) {
          why = decision.message;
        } else if (decision.action === "deny") {
          why = decision.reason;
        }
        return {
          isError: true,
          output: [
            {
              text: `No takeover was opened: ${why}. Go on without the computer or stop and say what you need.`,
              type: "text",
            },
          ],
        };
      }
      const outcome = await outcomeOf(
        { id: decision.requestId, outcome: null },
        context
      );
      return {
        isError: outcome.status !== "answered",
        output: [
          { text: outcomeText("takeover", outcome) ?? "", type: "text" },
        ],
      };
    },
    name: REQUEST_TAKEOVER_TOOL.name,
    parameters: Type.Unsafe(REQUEST_TAKEOVER_TOOL.inputSchema),
    replay: "safe",
  };

  return {
    /** A request was closed: wakes its waiter and drops the cached denials. */
    answered: (requestId: string) => {
      // An answer can set a rule.
      denials.clear();
      waiters.wake(requestId);
    },
    askUser,
    beforeTool,
    /** Makes every waiting call read its request again and drops the cached denials. The lease beat calls it. */
    checkOpen: () => {
      denials.clear();
      waiters.wakeAll();
    },
    requestTakeover,
  };
};

export type Gate = ReturnType<typeof createGate>;

/** The hook that gates ruled tools, the `ask_user` tool and the sentence that tells the model when to use it. */
export const gateExtension = (gate: Gate) =>
  defineExtension({
    hooks: [hook(ToolTask, { beforeTool: gate.beforeTool })],
    name: GATE_EXTENSION,
    sections: [{ key: ASK_USER_SECTION, render: () => ASK_USER_PROMPT }],
    tools: [gate.askUser],
  });
