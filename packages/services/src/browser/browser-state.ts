// Saved browser state (docs/v4/browser-control.md, "Saved browser state"):
// envelope-encrypted blobs in the BROWSER_STATE bucket, versions in D1,
// rotation, expiry and the sweep.

import type { SavedBrowserState } from "@repo/browser-engine";
import { SAVED_STATE_LIMITS } from "@repo/browser-engine";
import type { Database } from "@repo/db";
import type { Atomic, Statement } from "@repo/db/atomic";
import type { BrowserStateKey, BrowserStateRow } from "@repo/db/browser";
import {
  findBrowserState,
  findBrowserStateVersion,
  nextBrowserStateVersion,
} from "@repo/db/browser";
import {
  browserStates as states,
  browserStateVersions as versions,
} from "@repo/db/schema/browser";
import { BROWSER_STATE_TTL_MS } from "@repo/db/shared";
import type { BrowserLocation, BrowserMode } from "@repo/protocol/browser";
import { and, eq, exists, gt, isNull, lt, lte, sql } from "drizzle-orm";
import {
  decryptSecret,
  encryptSecret,
  importSecretsKey,
  isCryptoError,
  keyFingerprint,
  splitKeySpec,
} from "../crypto.ts";
import type { Clock } from "../runs/types.ts";
import { createEnvelopeCipher } from "./browser-state-cipher.ts";
import { createMaintenance } from "./browser-state-sweep.ts";
import type { BrowserObjectStore } from "./ports.ts";

/** Most visited origins `origins_enc` holds; older ones drop and count in `trimmed`. */
export const MAX_SAVED_ORIGINS = 512;

/**
 * Envelope encryption ("Encryption"). A fresh 32-byte data key and 12-byte IV
 * per save; the blob is `IV || ciphertext` with additional data
 * `[workspaceId, "browser_states", rowId, String(version)]`; the data key is
 * wrapped with `encryptSecret` under field `data_key:<version>`.
 */
export interface SealedBlob {
  /** `IV || ciphertext`. */
  bytes: Uint8Array;
  /** Fingerprint of the key that wrapped the data key. */
  keyFingerprint: string;
  sha256: string;
  wrappedKey: string;
}

export interface EnvelopeCipher {
  /** The fingerprint of the current `SECRETS_KEY`. */
  currentFingerprint: () => Promise<string>;
  open: (input: {
    bytes: Uint8Array;
    rowId: string;
    version: number;
    workspaceId: string;
    wrappedKey: string;
  }) => Promise<Uint8Array>;
  /** Rewraps a data key under the current key. */
  rewrap: (input: {
    rowId: string;
    version: number;
    workspaceId: string;
    wrappedKey: string;
  }) => Promise<{ keyFingerprint: string; wrappedKey: string }>;
  seal: (input: {
    plaintext: Uint8Array;
    rowId: string;
    version: number;
    workspaceId: string;
  }) => Promise<SealedBlob>;
}

/** Opens (or creates) the row a conversation's browser saves to, pinning location and mode on the first call. */
export interface OpenStateInput extends BrowserStateKey {
  location: BrowserLocation;
  mode: BrowserMode;
}

export type SaveStateResult =
  | { saved: true; version: number }
  /** `fenced`: the generation moved (Forget, hand back) so the save did not promote. */
  | { reason: "fenced" | "too_large" | "failed"; saved: false };

export type LoadStateResult =
  | { kind: "none" }
  | { kind: "state"; state: SavedBrowserState; version: number }
  /** A transient R2 or D1 error: nothing was deleted. */
  | { kind: "session_lost" };

export interface SweepCounts {
  objects: number;
  pendingVersions: number;
  states: number;
}

export interface BrowserStateStore {
  /** Adds origins first visited to `origins_enc`, bounded to MAX_SAVED_ORIGINS. */
  addOrigins: (
    stateId: string,
    origins: readonly string[],
    generation?: number
  ) => Promise<void>;
  /** Background host checkpoints must never extend TTL or recreate forgotten rows. */
  current: (key: BrowserStateKey) => Promise<BrowserStateRow | null>;
  /** The host crashed or failed before it could hand the store an export. */
  degrade: (row: BrowserStateRow) => Promise<void>;
  /** Bumps the generation and deletes every version and object at once. */
  forget: (key: BrowserStateKey, generation?: number) => Promise<void>;
  /** Tries current, then previous; never reads pending or revoked versions. Refuses an expired row. */
  load: (row: BrowserStateRow) => Promise<LoadStateResult>;
  /** The row for a key, created on the first call with location and mode pinned. Extends `expires_at`. */
  open: (input: OpenStateInput) => Promise<BrowserStateRow>;
  /** The visited origins, decrypted. */
  origins: (row: BrowserStateRow) => Promise<string[]>;
  /** Rewraps current and previous data keys and `origins_enc` when the previous key wrapped them. */
  rewrap: (row: BrowserStateRow) => Promise<void>;
  /**
   * A takeover hand back or a lost controller: a new random generation, so a
   * stale writer is fenced and refs die, keeping every committed version.
   * `loginUserId` records the member who took over. Answers the new row, or
   * null when the row moved on (another rotation, Forget, expiry).
   */
  rotate: (
    row: BrowserStateRow,
    input?: { loginUserId?: string }
  ) => Promise<BrowserStateRow | null>;
  /** Inserts a pending version, puts the object, then promotes if the generation is unchanged. */
  save: (
    row: BrowserStateRow,
    state: SavedBrowserState
  ) => Promise<SaveStateResult>;
  /** Deletes expired states, versions and objects, pending versions older than an hour and orphan objects. */
  sweep: (queueTombstone?: QueueTombstone) => Promise<SweepCounts>;
}

export type QueueTombstone = (row: BrowserStateRow) => Promise<void>;
export interface StateDeps {
  atomic: Atomic;
  clock: Pick<Clock, "now">;
  db: Database;
  objects: BrowserObjectStore;
  queueTombstone?: QueueTombstone;
  secretsKey: string | undefined;
}

const matches = (key: BrowserStateKey) =>
  and(
    eq(states.workspaceId, key.workspaceId),
    eq(states.agentId, key.agentId),
    eq(states.backend, key.backend),
    eq(states.conversationId, key.conversationId)
  );
const binding = ({ workspaceId, id }: BrowserStateRow) => ({
  field: "origins_enc",
  rowId: id,
  table: "browser_states",
  workspaceId,
});
const retained = (row: BrowserStateRow) =>
  [row.currentVersion, row.previousVersion].filter(
    (v): v is number => v !== null
  );
const originsMatch = (row: BrowserStateRow) =>
  row.originsEnc === null
    ? isNull(states.originsEnc)
    : eq(states.originsEnc, row.originsEnc);
const versionKey = (row: BrowserStateRow, version: number) => ({
  stateId: row.id,
  version,
  workspaceId: row.workspaceId,
});
const live = (row: BrowserStateRow, now: string) =>
  and(
    eq(states.id, row.id),
    eq(states.workspaceId, row.workspaceId),
    eq(states.generation, row.generation),
    gt(states.expiresAt, now)
  );

const randomGeneration = () =>
  1 + ((crypto.getRandomValues(new Uint32Array(1))[0] ?? 0) % 2 ** 30);

export const createBrowserStateStore = (deps: StateDeps): BrowserStateStore => {
  const { db, atomic, clock, objects, secretsKey } = deps;
  const now = () => clock.now().toISOString();
  const cipher = createEnvelopeCipher(secretsKey ?? "");
  const { remove, sweep } = createMaintenance(deps);
  const fresh = async (row: BrowserStateRow) =>
    (await db.select().from(states).where(live(row, now())))[0];
  const decodeOrigins = async (row: BrowserStateRow): Promise<string[]> =>
    row.originsEnc
      ? JSON.parse(
          await decryptSecret(
            await importSecretsKey(secretsKey ?? ""),
            binding(row),
            row.originsEnc
          )
        )
      : [];

  const addOrigins: BrowserStateStore["addOrigins"] = async (
    stateId,
    origins,
    generation
  ) => {
    if (!(secretsKey && origins.length)) {
      return;
    }
    const key = await importSecretsKey(secretsKey);
    // Concurrent calls can observe the same list. Only replace the ciphertext we read.
    const merge = async (retries: number): Promise<void> => {
      const [row] = await db
        .select()
        .from(states)
        .where(
          and(
            eq(states.id, stateId),
            generation === undefined
              ? undefined
              : eq(states.generation, generation),
            gt(states.expiresAt, now())
          )
        );
      if (!row) {
        return;
      }
      const before = await decodeOrigins(row);
      const all = [...new Set([...before, ...origins])];
      if (all.length === before.length) {
        return;
      }
      const kept = all.slice(-MAX_SAVED_ORIGINS);
      const originsEnc = await encryptSecret(
        key,
        binding(row),
        JSON.stringify(kept)
      );
      const [updated] = await db
        .update(states)
        .set({
          originsEnc,
          originsKeyFingerprint: keyFingerprint(key),
          trimmed: sql`${states.trimmed} + ${all.length - kept.length}`,
          updatedAt: now(),
        })
        .where(and(live(row, now()), originsMatch(row)))
        .returning({ id: states.id });
      if (!updated) {
        if (!retries) {
          throw new Error("Concurrent browser origin update");
        }
        return merge(retries - 1);
      }
    };
    await merge(4);
  };

  const rewrap: BrowserStateStore["rewrap"] = async (snapshot) => {
    const { previous } = splitKeySpec(secretsKey ?? "");
    if (!previous) {
      return;
    }
    const row = await fresh(snapshot);
    if (!row) {
      return;
    }
    const old = keyFingerprint(await importSecretsKey(previous));
    const writes = await Promise.all(
      retained(row).map(async (version) => {
        const v = await findBrowserStateVersion(db, versionKey(row, version));
        if (v?.status !== "committed" || v.keyFingerprint !== old) {
          return [];
        }
        // A damaged key must not stop the intact version from rotating. Load handles it.
        const wrapped = await cipher
          .rewrap({ ...v, rowId: row.id })
          .catch((error: unknown) => {
            if (isCryptoError(error)) {
              return null;
            }
            throw error;
          });
        if (!wrapped) {
          return [];
        }
        return [
          db
            .update(versions)
            .set(wrapped)
            .where(
              and(
                eq(versions.stateId, row.id),
                eq(versions.version, version),
                eq(versions.wrappedKey, v.wrappedKey)
              )
            ),
        ];
      })
    );
    const updates: Statement[] = writes.flat();
    if (row.originsEnc && row.originsKeyFingerprint === old) {
      const key = await importSecretsKey(secretsKey ?? "");
      const originsEnc = await encryptSecret(
        key,
        binding(row),
        JSON.stringify(await decodeOrigins(row))
      );
      updates.push(
        db
          .update(states)
          .set({ originsEnc, originsKeyFingerprint: keyFingerprint(key) })
          .where(and(live(row, now()), originsMatch(row)))
      );
    }
    await atomic(updates);
  };

  const open: BrowserStateStore["open"] = async (input) => {
    const at = clock.now();
    const timestamp = at.toISOString();
    const touch = {
      expiresAt: new Date(at.getTime() + BROWSER_STATE_TTL_MS).toISOString(),
      lastCallAt: timestamp,
      updatedAt: timestamp,
    };
    const [existing] = await db.select().from(states).where(matches(input));
    if (existing && existing.expiresAt <= timestamp) {
      await remove(existing, lte(states.expiresAt, timestamp));
    } else if (existing) {
      // Rotation is upkeep. A failure is retried on the next call and must not block the browser.
      await rewrap(existing).catch(() => undefined);
    }
    const { workspaceId, agentId, backend, conversationId, location, mode } =
      input;
    const [row] = await db
      .insert(states)
      .values({
        agentId,
        backend,
        conversationId,
        location,
        mode,
        workspaceId,
        ...touch,
        createdAt: timestamp,
        // Random, so a browser reopened after Forget never reuses the generation a stale writer holds.
        generation: randomGeneration(),
        id: crypto.randomUUID(),
      })
      .onConflictDoUpdate({
        set: touch,
        setWhere: gt(states.expiresAt, timestamp),
        target: [
          states.workspaceId,
          states.agentId,
          states.conversationId,
          states.backend,
        ],
      })
      .returning();
    if (!row) {
      throw new Error("Browser state expired");
    }
    return row;
  };

  const promote = async (
    row: BrowserStateRow,
    version: number,
    r2Key: string,
    trimmed: number
  ) => {
    const at = now();
    // The highest reserved version owns the promotion, even if an older upload finishes later.
    const pending = and(
      eq(versions.stateId, row.id),
      eq(versions.version, version),
      eq(versions.generation, row.generation),
      eq(versions.status, "pending"),
      eq(versions.r2Key, r2Key)
    );
    const promoted = exists(
      db
        .select({ id: states.id })
        .from(states)
        .where(and(eq(states.id, row.id), eq(states.currentVersion, version)))
    );
    let saved = false;
    let obsolete: { r2Key: string }[] = [];
    await atomic(
      [
        db
          .update(states)
          .set({
            currentVersion: version,
            durabilityDegradedAt: null,
            lastCheckpointAt: at,
            previousVersion: states.currentVersion,
            trimmed,
            updatedAt: at,
          })
          .where(
            and(
              live(row, at),
              exists(
                db
                  .select({ version: versions.version })
                  .from(versions)
                  .where(pending)
              ),
              sql`${version} = (select max(version) from browser_state_versions where state_id = ${row.id})`
            )
          )
          .returning({ id: states.id }),
        db
          .update(versions)
          .set({ status: "committed" })
          .where(and(pending, promoted))
          .returning({ version: versions.version }),
        db
          .delete(versions)
          .where(
            and(
              eq(versions.stateId, row.id),
              eq(versions.status, "committed"),
              promoted,
              lt(
                versions.version,
                db
                  .select({ previous: states.previousVersion })
                  .from(states)
                  .where(eq(states.id, row.id))
              )
            )
          )
          .returning({ r2Key: versions.r2Key }),
      ],
      (results) => {
        saved = (results[0] as unknown[]).length === 1;
        obsolete = results[2] as { r2Key: string }[];
      }
    );
    // D1 is authoritative. Failed R2 cleanup is retried by the orphan sweep.
    if (obsolete.length) {
      await objects.delete(obsolete.map((v) => v.r2Key)).catch(() => undefined);
    }
    return saved;
  };

  const degrade = async (row: BrowserStateRow) => {
    // A slow failure must not undo a newer successful checkpoint.
    await db
      .update(states)
      .set({ durabilityDegradedAt: now() })
      .where(
        and(
          live(row, now()),
          row.currentVersion === null
            ? isNull(states.currentVersion)
            : eq(states.currentVersion, row.currentVersion)
        )
      )
      .catch(() => undefined);
  };
  const save: BrowserStateStore["save"] = async (snapshot, state) => {
    let row: BrowserStateRow | undefined;
    const failed = async (
      reason: "failed" | "too_large"
    ): Promise<SaveStateResult> => {
      if (row) {
        await degrade(row);
      }
      return { reason, saved: false };
    };
    try {
      row = await fresh(snapshot);
      if (!row) {
        return { reason: "fenced", saved: false };
      }
      if (
        !secretsKey ||
        row.backend === "machine" ||
        row.backend === "shared_tab"
      ) {
        return failed("failed");
      }
      const plaintext = new TextEncoder().encode(JSON.stringify(state));
      if (plaintext.length > SAVED_STATE_LIMITS.maxBlobBytes) {
        return failed("too_large");
      }
      const version = await nextBrowserStateVersion(db, row.id);
      const { bytes, ...sealed } = await cipher.seal({
        plaintext,
        rowId: row.id,
        version,
        workspaceId: row.workspaceId,
      });
      // A swept pending number can be reused. A delayed upload must never overwrite its replacement.
      const r2Key = `browser-states/${row.workspaceId}/${row.id}/${version}-${crypto.randomUUID()}`;
      await db.insert(versions).values({
        ...versionKey(row, version),
        ...sealed,
        byteSize: bytes.length,
        createdAt: now(),
        generation: row.generation,
        r2Key,
        status: "pending",
      });
      await objects.put(r2Key, bytes);
      if (await promote(row, version, r2Key, state.trimmed)) {
        return { saved: true, version };
      }
      // The upload may have completed after Forget already deleted the reserved key.
      await objects.delete([r2Key]).catch(() => undefined);
      return { reason: "fenced", saved: false };
    } catch {
      return failed("failed");
    }
  };

  const readVersion = async (
    row: BrowserStateRow,
    version: number
  ): Promise<SavedBrowserState | null> => {
    const v = await findBrowserStateVersion(db, versionKey(row, version));
    if (v?.status !== "committed") {
      throw new Error("Browser checkpoint unavailable");
    }
    const bytes = await objects.get(v.r2Key);
    if (!bytes) {
      throw new Error("Browser object unavailable");
    }
    try {
      const plaintext = await cipher.open({ ...v, bytes, rowId: row.id });
      return JSON.parse(new TextDecoder().decode(plaintext));
    } catch (error) {
      if (!isCryptoError(error)) {
        throw error;
      }
      // A temporarily missing rotation key is not evidence of a damaged checkpoint.
      const { previous } = splitKeySpec(secretsKey ?? "");
      if (
        v.keyFingerprint !== (await cipher.currentFingerprint()) &&
        (!previous ||
          v.keyFingerprint !== keyFingerprint(await importSecretsKey(previous)))
      ) {
        throw error;
      }
      return null;
    }
  };
  const load: BrowserStateStore["load"] = async (snapshot) => {
    try {
      const row = await fresh(snapshot);
      if (!row || row.currentVersion === null) {
        return { kind: "none" };
      }

      for (const version of retained(row)) {
        // biome-ignore lint/performance/noAwaitInLoops: read previous only after current fails authentication
        const state = await readVersion(row, version);
        if (state) {
          return (await fresh(row))
            ? { kind: "state", state, version }
            : { kind: "none" };
        }
      }
      await remove(row, eq(states.currentVersion, row.currentVersion));
      return { kind: "none" };
    } catch {
      return { kind: "session_lost" };
    }
  };

  return {
    addOrigins,
    current: (key) => findBrowserState(db, key, now()),
    degrade,
    forget: async (key, generation) => {
      const [row] = await db.select().from(states).where(matches(key));
      if (row && (generation === undefined || generation === row.generation)) {
        await remove(row);
      }
    },
    load,
    open,
    origins: async (snapshot) => {
      const row = await fresh(snapshot);
      return row ? decodeOrigins(row) : [];
    },
    rewrap,
    rotate: async (row, input) => {
      const [rotated] = await db
        .update(states)
        .set({
          generation: randomGeneration(),
          ...(input?.loginUserId ? { loginUserId: input.loginUserId } : {}),
          updatedAt: now(),
        })
        .where(live(row, now()))
        .returning();
      return rotated ?? null;
    },
    save,
    sweep,
  };
};

/** Called after a machine reassignment or revocation. A newer binding cannot be forgotten. */
export const detachMachineBrowsers =
  (db: Database, store: BrowserStateStore) =>
  async (agentId: string, workspaceId: string, machineId: string) => {
    const rows = await db
      .select()
      .from(states)
      .where(
        and(
          eq(states.agentId, agentId),
          eq(states.workspaceId, workspaceId),
          eq(states.machineId, machineId)
        )
      );
    await Promise.all(rows.map((row) => store.forget(row, row.generation)));
  };
