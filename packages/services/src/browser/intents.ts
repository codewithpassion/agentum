// Intents (docs/v4/browser-control.md, "Approvals and requests" rule 4): what
// the gate mints when it allows a call that needed a person or an input rule,
// and the browser service consumes once at dispatch, found by run, tool and
// the input digest both sides compute.
//
// An intent the gate stages while a person is asked waits as `void` with its
// `request_id` set and no `consumed_at`. Approving that request turns it
// `live` (`activate`); a deny, an expiry or a cancel leaves it void, so a
// staged intent never allows anything by itself. Voiding stamps
// `consumed_at`, so a voided staged intent cannot be activated later.

import type { Database } from "@repo/db";
import type { Atomic } from "@repo/db/atomic";
import {
  consumeBrowserIntentStatement,
  findLiveBrowserIntent,
} from "@repo/db/browser";
import { browserIntents } from "@repo/db/schema/browser";
import type { BrowserIntentKind } from "@repo/db/shared";
import { and, eq, gt, inArray, isNull, or } from "drizzle-orm";
import { ulid } from "ulidx";
import { decryptSecret, encryptSecret, importSecretsKey } from "../crypto.ts";
import type { Clock } from "../runs/types.ts";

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

/**
 * The digest an intent is bound to: the input's, plus the grant epoch in
 * shared mode, so an approval given under one grant is never used under the
 * next (open item 8). Gate and dispatch both call this.
 */
export const browserIntentDigest = async (
  input: unknown,
  grantEpoch: number | null
): Promise<string> => {
  const digest = await browserInputDigest(input);
  return grantEpoch === null ? digest : await bindEpoch(digest, grantEpoch);
};

/** An input digest bound to a grant epoch. */
const bindEpoch = async (digest: string, grantEpoch: number) =>
  await browserInputDigest({ digest, grantEpoch });

/** What an intent allows. `effect` is encrypted at rest; it may name an origin. */
export interface MintIntentInput {
  conversationId: string;
  documentId: string | null;
  effect: { kind: string; origin?: string };
  /**
   * The shared tab's live grant epoch, or null outside shared mode and while
   * a tab grant is pending: activation then binds it to the epoch the grant
   * reports, and until then it matches no shared-mode call.
   */
  grantEpoch: number | null;
  input: unknown;
  kind: BrowserIntentKind;
  requestId: string | null;
  runId: string;
  tabId: string | null;
  toolKey: string;
  workspaceId: string;
}

/** The tool key a late-discovery intent carries: it is bound to run and origin, not to a tool. */
export const LATE_ORIGIN_TOOL_KEY = "late_origin";

export interface BrowserIntents {
  /**
   * Turns the intents staged for an approved request live, with a fresh
   * expiry. Answers how many. `grantEpoch` is the epoch a completed tab grant
   * reports; it binds intents staged while the grant was pending.
   */
  activate: (input: {
    grantEpoch?: number;
    requestId: string;
    workspaceId: string;
  }) => Promise<number>;
  /**
   * The origins of this run's live late-discovery approvals, decrypted from
   * `effect_enc`, for the Browser Run policy. Empty without `SECRETS_KEY`,
   * because then no effect is stored. An effect that fails to decrypt counts
   * as no approval.
   */
  approvedOrigins: (input: {
    runId: string;
    workspaceId: string;
  }) => Promise<string[]>;
  /**
   * Consumes the oldest live intent for this run, tool and input atomically,
   * or answers null. `grantEpoch` is the shared tab's current epoch, null
   * outside shared mode.
   */
  consume: (input: {
    grantEpoch: number | null;
    input: unknown;
    runId: string;
    toolKey: string;
    workspaceId: string;
  }) => Promise<{ intentId: string } | null>;
  /** Consumes a live late-discovery approval for this run and origin, or answers null. */
  consumeOrigin: (input: {
    origin: string;
    runId: string;
    workspaceId: string;
  }) => Promise<{ intentId: string } | null>;
  /**
   * Whether a live intent for this run, tool and input waits, consuming
   * nothing: dispatch checks before it opens the browser and consumes after.
   */
  hasLive: (input: {
    grantEpoch: number | null;
    input: unknown;
    runId: string;
    toolKey: string;
    workspaceId: string;
  }) => Promise<boolean>;
  /** A live intent, usable at once. */
  mint: (input: MintIntentInput) => Promise<{ intentId: string }>;
  /** An intent that waits on `input.requestId` and turns live only when a person approves it. */
  stage: (
    input: MintIntentInput & { requestId: string }
  ) => Promise<{ intentId: string }>;
  /**
   * The pending requests staged intents of these runs wait on, by request.
   * The gate uses it to combine waits for the same run, tool and digest.
   */
  stagedRequests: (input: {
    inputDigest: string;
    runId: string;
    toolKey: string;
    workspaceId: string;
  }) => Promise<string[]>;
  /**
   * Voids live and staged intents of a run or a conversation, or only those
   * on a tab or document that no longer exists, or every one waiting on
   * these requests.
   */
  void: (input: {
    conversationId?: string;
    documentId?: string;
    requestIds?: readonly string[];
    runId?: string;
    tabId?: string;
    workspaceId: string;
  }) => Promise<number>;
  /** The requests staged intents of a conversation wait on. */
  waitingRequests: (input: {
    conversationId: string;
    workspaceId: string;
  }) => Promise<string[]>;
}

export const createBrowserIntents = ({
  clock,
  db,
  secretsKey,
}: {
  atomic: Atomic;
  clock: Pick<Clock, "now">;
  db: Database;
  secretsKey: string | undefined;
}): BrowserIntents => {
  let key: Promise<CryptoKey> | undefined;
  const sealEffect = async (
    id: string,
    workspaceId: string,
    effect: MintIntentInput["effect"]
  ): Promise<string | null> => {
    if (!secretsKey) {
      // No key, no effect at rest: the digest still binds the intent.
      return null;
    }
    key ??= importSecretsKey(secretsKey);
    return await encryptSecret(
      await key,
      { field: "effect", rowId: id, table: "browser_intents", workspaceId },
      JSON.stringify(effect)
    );
  };

  const insert = async (
    input: MintIntentInput,
    status: "live" | "void"
  ): Promise<{ intentId: string }> => {
    const id = ulid();
    const now = clock.now();
    await db.insert(browserIntents).values({
      consumedAt: null,
      conversationId: input.conversationId,
      createdAt: now.toISOString(),
      documentId: input.documentId,
      effectEnc: await sealEffect(id, input.workspaceId, input.effect),
      expiresAt: new Date(now.getTime() + INTENT_TTL_MS).toISOString(),
      id,
      inputDigest: await browserIntentDigest(input.input, input.grantEpoch),
      kind: input.kind,
      requestId: input.requestId,
      runId: input.runId,
      status,
      tabId: input.tabId,
      toolKey: input.toolKey,
      workspaceId: input.workspaceId,
    });
    return { intentId: id };
  };

  const consumeBy = async (query: {
    inputDigest: string;
    runId: string;
    toolKey: string;
    workspaceId: string;
  }): Promise<{ intentId: string } | null> => {
    // A lost race moves on to the next live intent; each pass consumes or ends.
    for (;;) {
      const now = clock.now().toISOString();
      // biome-ignore lint/performance/noAwaitInLoops: each pass follows a lost race
      const found = await findLiveBrowserIntent(db, { ...query, now });
      if (!found) {
        return null;
      }
      const taken = await consumeBrowserIntentStatement(db, {
        id: found.id,
        now,
        workspaceId: query.workspaceId,
      });
      if (taken.length > 0) {
        return { intentId: found.id };
      }
    }
  };

  return {
    activate: async ({ grantEpoch, requestId, workspaceId }) => {
      const expiresAt = new Date(
        clock.now().getTime() + INTENT_TTL_MS
      ).toISOString();
      const staged = and(
        eq(browserIntents.workspaceId, workspaceId),
        eq(browserIntents.requestId, requestId),
        eq(browserIntents.status, "void"),
        isNull(browserIntents.consumedAt)
      );
      if (grantEpoch === undefined) {
        const rows = await db
          .update(browserIntents)
          .set({ expiresAt, status: "live" })
          .where(staged)
          .returning({ id: browserIntents.id });
        return rows.length;
      }
      const rows = await db
        .select({ digest: browserIntents.inputDigest, id: browserIntents.id })
        .from(browserIntents)
        .where(staged);
      const writes = await Promise.all(
        rows.map(async (row) =>
          db
            .update(browserIntents)
            .set({
              expiresAt,
              inputDigest: await bindEpoch(row.digest, grantEpoch),
              status: "live",
            })
            .where(and(staged, eq(browserIntents.id, row.id)))
            .returning({ id: browserIntents.id })
        )
      );
      return writes.filter((written) => written.length > 0).length;
    },
    approvedOrigins: async ({ runId, workspaceId }) => {
      if (!secretsKey) {
        return [];
      }
      const rows = await db
        .select({ effectEnc: browserIntents.effectEnc, id: browserIntents.id })
        .from(browserIntents)
        .where(
          and(
            eq(browserIntents.workspaceId, workspaceId),
            eq(browserIntents.runId, runId),
            eq(browserIntents.toolKey, LATE_ORIGIN_TOOL_KEY),
            eq(browserIntents.status, "live"),
            gt(browserIntents.expiresAt, clock.now().toISOString())
          )
        );
      key ??= importSecretsKey(secretsKey);
      const cryptoKey = await key;
      const origins = await Promise.all(
        rows.map(async (row) => {
          if (!row.effectEnc) {
            return null;
          }
          try {
            const effect = JSON.parse(
              await decryptSecret(
                cryptoKey,
                {
                  field: "effect",
                  rowId: row.id,
                  table: "browser_intents",
                  workspaceId,
                },
                row.effectEnc
              )
            ) as MintIntentInput["effect"];
            return typeof effect.origin === "string" ? effect.origin : null;
          } catch {
            return null;
          }
        })
      );
      return [...new Set(origins.filter((o): o is string => o !== null))];
    },
    consume: async ({ grantEpoch, input, runId, toolKey, workspaceId }) =>
      consumeBy({
        inputDigest: await browserIntentDigest(input, grantEpoch),
        runId,
        toolKey,
        workspaceId,
      }),
    consumeOrigin: async ({ origin, runId, workspaceId }) =>
      consumeBy({
        inputDigest: await browserInputDigest(origin),
        runId,
        toolKey: LATE_ORIGIN_TOOL_KEY,
        workspaceId,
      }),
    hasLive: async ({ grantEpoch, input, runId, toolKey, workspaceId }) =>
      (await findLiveBrowserIntent(db, {
        inputDigest: await browserIntentDigest(input, grantEpoch),
        now: clock.now().toISOString(),
        runId,
        toolKey,
        workspaceId,
      })) !== null,
    mint: (input) => insert(input, "live"),
    stage: (input) => insert(input, "void"),
    stagedRequests: async ({ inputDigest, runId, toolKey, workspaceId }) => {
      const rows = await db
        .selectDistinct({ requestId: browserIntents.requestId })
        .from(browserIntents)
        .where(
          and(
            eq(browserIntents.workspaceId, workspaceId),
            eq(browserIntents.runId, runId),
            eq(browserIntents.toolKey, toolKey),
            eq(browserIntents.inputDigest, inputDigest),
            eq(browserIntents.status, "void"),
            isNull(browserIntents.consumedAt)
          )
        );
      return rows.flatMap((row) => (row.requestId ? [row.requestId] : []));
    },
    void: async ({
      conversationId,
      documentId,
      requestIds,
      runId,
      tabId,
      workspaceId,
    }) => {
      if (!(runId || conversationId || requestIds?.length)) {
        return 0;
      }
      const rows = await db
        .update(browserIntents)
        .set({ consumedAt: clock.now().toISOString(), status: "void" })
        .where(
          and(
            eq(browserIntents.workspaceId, workspaceId),
            runId ? eq(browserIntents.runId, runId) : undefined,
            conversationId
              ? eq(browserIntents.conversationId, conversationId)
              : undefined,
            requestIds?.length
              ? inArray(browserIntents.requestId, [...requestIds])
              : undefined,
            tabId ? eq(browserIntents.tabId, tabId) : undefined,
            documentId ? eq(browserIntents.documentId, documentId) : undefined,
            isNull(browserIntents.consumedAt),
            or(
              eq(browserIntents.status, "live"),
              eq(browserIntents.status, "void")
            )
          )
        )
        .returning({ id: browserIntents.id });
      return rows.length;
    },
    waitingRequests: async ({ conversationId, workspaceId }) => {
      const rows = await db
        .selectDistinct({ requestId: browserIntents.requestId })
        .from(browserIntents)
        .where(
          and(
            eq(browserIntents.workspaceId, workspaceId),
            eq(browserIntents.conversationId, conversationId),
            eq(browserIntents.status, "void"),
            isNull(browserIntents.consumedAt)
          )
        );
      return rows.flatMap((row) => (row.requestId ? [row.requestId] : []));
    },
  };
};
