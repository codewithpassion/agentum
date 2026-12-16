// Intents (docs/v4/browser-control.md, "Approvals and requests" rule 4): what
// the gate mints when it allows a call that needed a person or an input rule,
// and the browser service consumes once at dispatch. BC.1 fixes the types and
// the input digest both sides compute; BC.3 fills mint, consume and void.

import type { Database } from "@repo/db";
import type { Atomic } from "@repo/db/atomic";
import type { BrowserIntentKind } from "@repo/db/shared";
import type { Clock } from "../runs/types.ts";
import { NotImplementedError } from "./not-implemented.ts";

/** How long an intent lives after the gate mints it (open item 13). */
export const INTENT_TTL_MS = 10 * 60 * 1000;

const canonical = (value: unknown): string => {
  if (Array.isArray(value)) {
    return `[${value.map(canonical).join(",")}]`;
  }
  if (value && typeof value === "object") {
    const entries = Object.entries(value)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : Number(a > b)));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(",")}}`;
  }
  return JSON.stringify(value);
};

/**
 * Hex SHA-256 of the input as canonical JSON (keys sorted, undefined dropped).
 * The gate binds an intent to it and dispatch finds the intent by it, so both
 * must call this one function.
 */
export const browserInputDigest = async (input: unknown): Promise<string> => {
  const bytes = new Uint8Array(
    await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(canonical(input))
    )
  );
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
};

/** What an intent allows. `effect` is encrypted at rest; it may name an origin. */
export interface MintIntentInput {
  conversationId: string;
  documentId: string | null;
  effect: { kind: string; origin?: string };
  input: unknown;
  kind: BrowserIntentKind;
  requestId: string | null;
  runId: string;
  tabId: string | null;
  toolKey: string;
  workspaceId: string;
}

export interface BrowserIntents {
  /** Consumes the oldest live intent for this run, tool and input atomically, or answers null. */
  consume: (input: {
    input: unknown;
    runId: string;
    toolKey: string;
    workspaceId: string;
  }) => Promise<{ intentId: string } | null>;
  mint: (input: MintIntentInput) => Promise<{ intentId: string }>;
  /** Voids live intents whose tab or document no longer exists, or every live intent of a run. */
  void: (input: {
    documentId?: string;
    runId: string;
    tabId?: string;
    workspaceId: string;
  }) => Promise<number>;
}

export const createBrowserIntents = (_deps: {
  atomic: Atomic;
  clock: Pick<Clock, "now">;
  db: Database;
  secretsKey: string | undefined;
}): BrowserIntents => {
  const todo = (what: string) => () =>
    Promise.reject(new NotImplementedError(`browser intents ${what}`, "BC.3"));
  return {
    consume: todo("consume"),
    mint: todo("mint"),
    void: todo("void"),
  };
};
