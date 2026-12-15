import type { UploadBlobs } from "@repo/services/uploads";

/** Adapts an R2 bucket to the `UploadBlobs` stage. Owner and expiry ride in custom metadata. */
export const r2UploadBlobs = (bucket: R2Bucket): UploadBlobs => ({
  get: async (key) => {
    const object = await bucket.get(key);
    if (!object) {
      return null;
    }
    const expiresAt = Number(object.customMetadata?.expiresAt);
    const owner = object.customMetadata?.owner;
    if (!(owner && Number.isFinite(expiresAt))) {
      return null;
    }
    return {
      bytes: new Uint8Array(await object.arrayBuffer()),
      expiresAt,
      owner,
    };
  },
  put: async (key, { bytes, expiresAt, owner }) => {
    await bucket.put(key, bytes, {
      customMetadata: { expiresAt: String(expiresAt), owner },
    });
  },
  remove: async (key) => {
    await bucket.delete(key);
  },
});
