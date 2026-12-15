/**
 * Staged uploads: a way to hand the platform a file too big to send as a tool
 * argument. `issue` makes an upload slot and a short-lived signed token for
 * it. Whoever holds the token may `store` bytes in the slot once the token is
 * checked, and nothing else: the token carries no authority to act. The
 * caller that asked for the slot then `take`s the bytes through a tool call,
 * on its own live credential, so revoking a key or ending a run still stops
 * the import that follows.
 *
 * A slot is bound to the workspace and the caller that issued it. `take`
 * reads the slot under the caller's own workspace and checks the owner, and
 * deletes the slot, so an upload is used once.
 */

import { UPLOAD_TOKEN } from "@repo/protocol/token-prefixes";
import { z } from "zod";
import { hmacKeyFromText, openClaims, signClaims } from "./crypto.ts";
import { invalid, notFound } from "./errors.ts";
import type { Clock } from "./runs/types.ts";
import type { Principal } from "./workspaces.ts";

/** Largest upload accepted, in bytes. Each consumer applies its own limit too. */
export const UPLOAD_MAX_BYTES = 32 * 1024 * 1024;
/** How long an upload token and its slot stay usable. */
export const UPLOAD_TTL_MS = 15 * 60 * 1000;

/** Where staged bytes live: R2 in the app, a map in tests. */
export interface UploadBlobs {
  get: (key: string) => Promise<StagedObject | null>;
  put: (key: string, object: StagedObject) => Promise<void>;
  remove: (key: string) => Promise<void>;
}

export interface StagedObject {
  bytes: Uint8Array;
  /** Epoch ms after which the slot is refused. */
  expiresAt: number;
  /** Who may take it: `ownerOf` of the principal that issued the slot. */
  owner: string;
}

export interface IssuedUpload {
  expiresAt: string;
  maxBytes: number;
  token: string;
  uploadId: string;
}

const claimsSchema = z.strictObject({
  exp: z.number().int(),
  owner: z.string().min(1),
  uploadId: z.uuid(),
  workspaceId: z.string().min(1),
});

/** Who may take a slot. Only people and runs stage uploads. */
const ownerOf = (principal: Principal): string => {
  switch (principal.kind) {
    case "user":
      return `user:${principal.userId}`;
    case "run":
      return `run:${principal.runId}`;
    default:
      throw invalid("Only a person or a run can upload a file.");
  }
};

const workspaceOf = (principal: Principal): string => {
  if (principal.kind === "system") {
    throw invalid("Only a person or a run can upload a file.");
  }
  return principal.workspaceId;
};

const keyOf = (workspaceId: string, uploadId: string): string =>
  `uploads/${workspaceId}/${uploadId}`;

export const createUploadsService = ({
  blobs,
  clock,
  signingKey,
}: {
  blobs: UploadBlobs;
  clock: Clock;
  /** A server secret. The tokens are signed with a key derived from it. */
  signingKey: string;
}) => {
  // Domain separation: the same secret signs other tokens under other prefixes.
  const signing = hmacKeyFromText(`uploads:${signingKey}`);

  const issue = async (principal: Principal): Promise<IssuedUpload> => {
    const owner = ownerOf(principal);
    const workspaceId = workspaceOf(principal);
    const uploadId = crypto.randomUUID();
    const exp = clock.now().getTime() + UPLOAD_TTL_MS;
    const token = await signClaims(
      await signing,
      UPLOAD_TOKEN,
      claimsSchema.parse({ exp, owner, uploadId, workspaceId }),
      { signPrefix: true }
    );
    return {
      expiresAt: new Date(exp).toISOString(),
      maxBytes: UPLOAD_MAX_BYTES,
      token,
      uploadId,
    };
  };

  /**
   * Puts `bytes` in the slot `token` names. Null when the token is not genuine
   * or has expired, so the route answers 401 without saying which.
   */
  const store = async (
    token: string,
    bytes: Uint8Array
  ): Promise<{ uploadId: string } | null> => {
    const parsed = claimsSchema.safeParse(
      await openClaims([await signing], UPLOAD_TOKEN, token, {
        signPrefix: true,
      })
    );
    if (!parsed.success || parsed.data.exp <= clock.now().getTime()) {
      return null;
    }
    if (bytes.byteLength > UPLOAD_MAX_BYTES) {
      throw invalid("The file is too big.");
    }
    const { exp, owner, uploadId, workspaceId } = parsed.data;
    await blobs.put(keyOf(workspaceId, uploadId), {
      bytes,
      expiresAt: exp,
      owner,
    });
    return { uploadId };
  };

  /** The bytes of the caller's own upload, removed from the stage. */
  const take = async (
    principal: Principal,
    uploadId: string
  ): Promise<Uint8Array> => {
    const owner = ownerOf(principal);
    const key = keyOf(workspaceOf(principal), uploadId);
    const missing = notFound(
      `No upload ${uploadId}. Upload the file to the URL request_upload returned first; an upload is used once and expires after 15 minutes.`
    );
    if (!z.uuid().safeParse(uploadId).success) {
      throw missing;
    }
    const staged = await blobs.get(key);
    if (!staged || staged.owner !== owner) {
      throw missing;
    }
    await blobs.remove(key);
    if (staged.expiresAt <= clock.now().getTime()) {
      throw missing;
    }
    return staged.bytes;
  };

  return { issue, store, take };
};

export type UploadsService = ReturnType<typeof createUploadsService>;

/** An in-memory `UploadBlobs` for tests and for a composition without R2. */
export const memoryUploadBlobs = (): UploadBlobs & {
  objects: Map<string, StagedObject>;
} => {
  const objects = new Map<string, StagedObject>();
  return {
    get: (key) => Promise.resolve(objects.get(key) ?? null),
    objects,
    put: (key, object) => {
      objects.set(key, { ...object, bytes: object.bytes.slice() });
      return Promise.resolve();
    },
    remove: (key) => {
      objects.delete(key);
      return Promise.resolve();
    },
  };
};
