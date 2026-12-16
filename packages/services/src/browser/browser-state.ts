// Saved browser state (docs/v4/browser-control.md, "Saved browser state"):
// envelope-encrypted blobs in the BROWSER_STATE bucket, versions in D1,
// rotation, expiry and the sweep. BC.1 fixes the types; BC.4 fills every body.

import type { SavedBrowserState } from "@repo/browser-engine";
import type { Database } from "@repo/db";
import type { Atomic } from "@repo/db/atomic";
import type { BrowserStateKey, BrowserStateRow } from "@repo/db/browser";
import type { BrowserLocation, BrowserMode } from "@repo/protocol/browser";
import type { Clock } from "../runs/types.ts";
import { NotImplementedError } from "./not-implemented.ts";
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
  addOrigins: (stateId: string, origins: readonly string[]) => Promise<void>;
  /** Bumps the generation and deletes every version and object at once. */
  forget: (key: BrowserStateKey) => Promise<void>;
  /** Tries current, then previous; never reads pending or revoked versions. Refuses an expired row. */
  load: (row: BrowserStateRow) => Promise<LoadStateResult>;
  /** The row for a key, created on the first call with location and mode pinned. Extends `expires_at`. */
  open: (input: OpenStateInput) => Promise<BrowserStateRow>;
  /** The visited origins, decrypted. */
  origins: (row: BrowserStateRow) => Promise<string[]>;
  /** Rewraps current and previous data keys and `origins_enc` when the previous key wrapped them. */
  rewrap: (row: BrowserStateRow) => Promise<void>;
  /** Inserts a pending version, puts the object, then promotes if the generation is unchanged. */
  save: (
    row: BrowserStateRow,
    state: SavedBrowserState
  ) => Promise<SaveStateResult>;
  /** Deletes expired states, versions and objects, pending versions older than an hour and orphan objects. */
  sweep: () => Promise<SweepCounts>;
}

export const createBrowserStateStore = (_deps: {
  atomic: Atomic;
  clock: Pick<Clock, "now">;
  db: Database;
  objects: BrowserObjectStore;
  /** `SECRETS_KEY`, as a `current,previous` spec. Without it no state is saved. */
  secretsKey: string | undefined;
}): BrowserStateStore => {
  const todo = (what: string) => () =>
    Promise.reject(new NotImplementedError(`browser state ${what}`, "BC.4"));
  return {
    addOrigins: todo("addOrigins"),
    forget: todo("forget"),
    load: todo("load"),
    open: todo("open"),
    origins: todo("origins"),
    rewrap: todo("rewrap"),
    save: todo("save"),
    sweep: todo("sweep"),
  };
};
