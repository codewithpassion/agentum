import type { codec } from "./codec.ts";
import type {
  SAVED_STATE_LIMITS,
  SavedIndexedDb,
  SavedIndexedDbRecord,
  SavedIndexedDbStore,
  SavedOrigin,
} from "./state-format.ts";

// This function and codec travel as source. Nothing in here may close over
// host state. Run in a fresh isolated world on a locally fulfilled document.
// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: isolated world script with no host dependencies
export async function storageWorld(
  { encode, decode }: ReturnType<typeof codec>,
  limits: typeof SAVED_STATE_LIMITS,
  restore?: SavedOrigin
) {
  const bytes = (value: unknown) =>
    new TextEncoder().encode(JSON.stringify(value)).length;
  let trimmed = 0;
  let used = 0;
  const origin: SavedOrigin = { localStorage: [], origin: location.origin };
  function open(name: string, version: number, stores: SavedIndexedDbStore[]) {
    return new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open(name, version);
      req.onerror = () => reject(req.error);
      req.onblocked = () => reject(new Error("Blocked database"));
      req.onupgradeneeded = () => {
        for (const store of stores) {
          const objectStore = req.result.createObjectStore(store.name, {
            autoIncrement: store.autoIncrement,
            keyPath: store.keyPathArray ?? store.keyPath ?? null,
          });
          for (const index of store.indexes) {
            objectStore.createIndex(
              index.name,
              index.keyPathArray ?? index.keyPath ?? "",
              { multiEntry: index.multiEntry, unique: index.unique }
            );
          }
        }
      };
      req.onsuccess = () => resolve(req.result);
    });
  }
  const path = (keyPath: string | string[] | null) => {
    if (keyPath === null) {
      return {};
    }
    return Array.isArray(keyPath) ? { keyPathArray: keyPath } : { keyPath };
  };
  // Keep plain records as JSON, using tagged values only when JSON would
  // lose information (including shared references).
  function plain(value: unknown, seen = new Set<object>()): boolean {
    if (
      value === null ||
      typeof value === "string" ||
      typeof value === "boolean"
    ) {
      return true;
    }
    if (typeof value === "number") {
      return Number.isFinite(value) && !Object.is(value, -0);
    }
    if (typeof value !== "object" || seen.has(value)) {
      return false;
    }
    seen.add(value);
    if (
      !Array.isArray(value) &&
      Object.getPrototypeOf(value) !== Object.prototype
    ) {
      return false;
    }
    return Object.values(value).every((child) => plain(child, seen));
  }
  function read(store: IDBObjectStore): SavedIndexedDbStore {
    const records: SavedIndexedDbRecord[] = [];
    const cursor = store.openCursor();
    cursor.onsuccess = () => {
      const item = cursor.result;
      if (!item || used > limits.maxBlobBytes) {
        return;
      }
      try {
        const record: SavedIndexedDbRecord = plain(item.value)
          ? { value: item.value }
          : { valueEncoded: encode(item.value) };
        if (store.keyPath === null) {
          if (plain(item.key)) {
            record.key = item.key;
          } else {
            record.keyEncoded = encode(item.key);
          }
        }
        const length = bytes(record);
        if (length > limits.maxRecordBytes) {
          trimmed += 1;
        } else {
          used += length + 1;
          records.push(record);
        }
      } catch {
        // Structured clone supports values (e.g. non-extractable CryptoKey)
        // that have no representation in the saved state.
        trimmed += 1;
      }
      item.continue();
    };
    return {
      autoIncrement: store.autoIncrement,
      name: store.name,
      ...path(store.keyPath),
      indexes: Array.from(store.indexNames, (name) => {
        const index = store.index(name);
        return {
          multiEntry: index.multiEntry,
          name,
          unique: index.unique,
          ...path(index.keyPath),
        };
      }),
      records,
    };
  }
  function write(store: IDBObjectStore, data: SavedIndexedDbStore) {
    for (const row of data.records) {
      const value =
        row.valueEncoded === undefined ? row.value : decode(row.valueEncoded);
      const key =
        row.keyEncoded === undefined ? row.key : decode(row.keyEncoded);
      if (store.keyPath === null) {
        store.put(value, key as IDBValidKey);
      } else {
        store.put(value);
      }
    }
  }
  async function database(data: SavedIndexedDb) {
    const db = await open(data.name, data.version, data.stores);
    try {
      if (!db.objectStoreNames.length) {
        return;
      }
      const tx = db.transaction(
        Array.from(db.objectStoreNames),
        restore ? "readwrite" : "readonly"
      );
      await new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error);
        if (restore) {
          for (const store of data.stores) {
            write(tx.objectStore(store.name), store);
          }
        } else {
          for (const name of db.objectStoreNames) {
            data.stores.push(read(tx.objectStore(name)));
          }
        }
      });
    } finally {
      db.close();
    }
  }
  if (restore) {
    for (const entry of restore.localStorage) {
      localStorage.setItem(entry.name, entry.value);
    }
    for (const data of restore.indexedDB ?? []) {
      // biome-ignore lint/performance/noAwaitInLoops: limit open transactions
      await database(data);
    }
  } else {
    for (let i = 0; i < localStorage.length; i += 1) {
      const name = localStorage.key(i);
      if (name !== null) {
        origin.localStorage.push({
          name,
          value: localStorage.getItem(name) ?? "",
        });
      }
    }
    if (bytes(origin) > limits.maxBlobBytes) {
      origin.localStorage = [];
      trimmed += 1;
    }
    const databases: SavedIndexedDb[] = [];
    for (const { name, version } of await indexedDB.databases()) {
      if (name === undefined || version === undefined) {
        continue;
      }
      const data: SavedIndexedDb = { name, stores: [], version };
      // biome-ignore lint/performance/noAwaitInLoops: stop before transferring an oversized origin
      await database(data);
      databases.push(data);
      if (used > limits.maxBlobBytes) {
        break;
      }
    }
    if (used > limits.maxBlobBytes || bytes(databases) > limits.maxBlobBytes) {
      trimmed += 1;
    } else {
      origin.indexedDB = databases;
    }
  }
  return { origin, trimmed };
}
