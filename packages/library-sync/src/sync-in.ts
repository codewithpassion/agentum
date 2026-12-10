// Copies the library into the working copy. A local edit that was not sent
// yet is kept under write roots; under read roots the library is the truth.
import {
  cleanPaths,
  cleanRoots,
  describe,
  inScope,
  modeOf,
  openManifest,
  sha256Of,
  walkRemote,
} from "./files.ts";
import {
  isConflictPath,
  type ManifestEntry,
  type RemoteEntry,
  SYNC_MAX_FILE_BYTES,
  type SyncFailure,
  type SyncInOptions,
  type SyncInResult,
  type SyncPorts,
} from "./types.ts";

const compare = (a: string, b: string): number => (a < b ? -1 : Number(a > b));

const FOLDER_IN_THE_WAY = "A folder is in the way";
/** Files synced at once. Each file costs a few calls into the VM, so one at a time made a big library outlast the start deadline. */
const PARALLEL_FILES = 8;

/** Runs `work` on every item, at most `limit` at a time. */
const eachLimited = async <T>(
  items: readonly T[],
  limit: number,
  work: (item: T) => Promise<void>
): Promise<void> => {
  let next = 0;
  const lane = async (): Promise<void> => {
    while (next < items.length) {
      const item = items[next] as T;
      next += 1;
      // biome-ignore lint/performance/noAwaitInLoops: each lane takes one item at a time; the lanes run side by side
      await work(item);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, lane)
  );
};

/** Saves one at a time. A save asked for while one runs is merged into a single later save of the newest entries. */
const serialSaver = (save: () => Promise<void>) => {
  let running: Promise<void> | undefined;
  let again = false;
  const run = async (): Promise<void> => {
    try {
      do {
        again = false;
        // biome-ignore lint/performance/noAwaitInLoops: saves must not overlap
        await save();
      } while (again);
    } finally {
      // In the same step as the last check of `again`, so no later request can join a save that already ended.
      running = undefined;
    }
  };
  return (): Promise<void> => {
    if (running) {
      again = true;
      return running;
    }
    running = run();
    return running;
  };
};

export const runSyncIn = async (
  ports: SyncPorts,
  options: SyncInOptions
): Promise<SyncInResult> => {
  const { local, remote } = ports;
  const configuredRoots = cleanRoots(options.roots);
  // An only path must itself be inside a root; an ancestor announcement does
  // not expand into roots beneath it. This keeps every walk within the request.
  const roots =
    options.only === undefined
      ? configuredRoots
      : cleanPaths(
          options.only
            .map((path) => path.replace(/^\/+|\/+$/g, ""))
            .filter((path) => inScope(path, configuredRoots))
        );
  const max = options.maxFileBytes ?? SYNC_MAX_FILE_BYTES;
  const { entries } = await openManifest(ports.manifest);
  // Sorted, so files that finish in any order still save the same manifest.
  const save = serialSaver(() =>
    ports.manifest.save(
      [...entries.values()].sort((a, b) => compare(a.path, b.path))
    )
  );
  const remoteFiles = [...(await walkRemote(remote, roots))].sort((a, b) =>
    compare(a.path, b.path)
  );
  const remotePaths = new Set(remoteFiles.map((file) => file.path));

  const result: SyncInResult = {
    conflicts: [],
    failed: [],
    kept: [],
    pulled: [],
    removed: [],
    skipped: [],
  };

  /** `unchanged` is the hash the local file had when it was judged unedited, checked again just before it is replaced. */
  const pull = async (path: string, unchanged?: string): Promise<void> => {
    const read = await remote.read(path);
    if (read === null) {
      return;
    }
    if (read.bytes.byteLength > max) {
      result.skipped.push(path);
      return;
    }
    if (
      unchanged !== undefined &&
      (await sha256Of(await local.read(path))) !== unchanged
    ) {
      result.kept.push(path);
      return;
    }
    await local.write(path, read.bytes);
    entries.set(path, {
      etag: read.etag,
      path,
      sha256: await sha256Of(read.bytes),
    });
    result.pulled.push(path);
    await save();
  };

  const syncReadFile = async (file: RemoteEntry): Promise<void> => {
    const { path } = file;
    const entry = entries.get(path);
    const stat = await local.stat(path);
    if (stat?.kind === "dir") {
      throw new Error(FOLDER_IN_THE_WAY);
    }
    if (
      stat !== null &&
      entry?.etag === file.etag &&
      (await sha256Of(await local.read(path))) === entry.sha256
    ) {
      return;
    }
    // Library truth also resolves a collision before the first manifest entry.
    await pull(path);
  };

  const syncWriteFile = async (file: RemoteEntry): Promise<void> => {
    const { path } = file;
    const entry = entries.get(path);
    if (entry?.etag === file.etag) {
      return;
    }
    const stat = await local.stat(path);
    if (stat?.kind === "dir") {
      result.failed.push({ message: FOLDER_IN_THE_WAY, path });
      return;
    }
    if (stat === null) {
      if (entry) {
        result.kept.push(path);
      } else {
        await pull(path);
      }
      return;
    }
    const localHash = await sha256Of(await local.read(path));
    if (entry) {
      if (localHash === entry.sha256) {
        await pull(path, localHash);
      } else {
        result.kept.push(path);
      }
      return;
    }
    const read = await remote.read(path);
    if (read === null) {
      return;
    }
    if ((await sha256Of(read.bytes)) === localHash) {
      entries.set(path, { etag: read.etag, path, sha256: localHash });
      await save();
    } else {
      result.kept.push(path);
    }
  };

  const syncFile = async (file: RemoteEntry): Promise<void> => {
    if (file.size > max) {
      result.skipped.push(file.path);
      return;
    }
    if (modeOf(file.path, options.roots) === "read") {
      await syncReadFile(file);
    } else {
      await syncWriteFile(file);
    }
  };

  const dropGone = async (entry: ManifestEntry): Promise<void> => {
    const { path } = entry;
    const stat = await local.stat(path);
    if (stat === null) {
      entries.delete(path);
      return;
    }
    if (stat.kind === "dir") {
      result.failed.push({ message: FOLDER_IN_THE_WAY, path });
      return;
    }
    const localHash = await sha256Of(await local.read(path));
    // A library deletion is authoritative under read roots, including local edits.
    if (modeOf(path, options.roots) === "read" || localHash === entry.sha256) {
      await local.remove(path);
      result.removed.push(path);
    } else {
      result.kept.push(path);
    }
    entries.delete(path);
  };

  const attempt = async (
    path: string,
    work: () => Promise<void>
  ): Promise<void> => {
    try {
      await work();
    } catch (error) {
      const failure: SyncFailure = { message: describe(error), path };
      result.failed.push(failure);
    }
  };

  // Every path is a different file, so files can sync side by side.
  await eachLimited(remoteFiles, PARALLEL_FILES, (file) =>
    attempt(file.path, () => syncFile(file))
  );

  const gone = [...entries.values()].filter(
    (entry) => inScope(entry.path, roots) && !remotePaths.has(entry.path)
  );
  for (const entry of gone) {
    // biome-ignore lint/performance/noAwaitInLoops: one file at a time keeps the manifest and the local removes in order
    await attempt(entry.path, () => dropGone(entry));
  }

  await save();

  result.conflicts = remoteFiles
    .map((file) => file.path)
    .filter((path) => isConflictPath(path));
  result.conflicts.sort(compare);
  result.failed.sort((a, b) => compare(a.path, b.path));
  result.kept.sort(compare);
  result.pulled.sort(compare);
  result.removed.sort(compare);
  result.skipped.sort(compare);
  return result;
};
