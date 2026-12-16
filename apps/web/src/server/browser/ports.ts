// The app's adapters for the browser service ports in
// `@repo/services/browser/ports`.
import type { BrowserObjectStore } from "@repo/services/browser/ports";

/** The `BROWSER_STATE` R2 bucket as the browser object store. */
export const r2BrowserObjects = (bucket: R2Bucket): BrowserObjectStore => ({
  delete: async (keys) => {
    if (keys.length > 0) {
      await bucket.delete([...keys]);
    }
  },
  get: async (key) => {
    const object = await bucket.get(key);
    return object ? new Uint8Array(await object.arrayBuffer()) : null;
  },
  list: async (prefix, cursor) => {
    const page = await bucket.list({ cursor, prefix });
    return {
      cursor: page.truncated ? page.cursor : undefined,
      keys: page.objects.map((object) => object.key),
    };
  },
  put: async (key, bytes) => {
    await bucket.put(key, bytes);
  },
});
