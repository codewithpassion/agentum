/**
 * The library sync of a Linux VM. `@repo/library-sync` does the work; this
 * file builds its ports from the VM and from the library service, and wraps it
 * for `PiRun`. A run copies the agent's folders (its home, the wiki and its
 * grants, each with its access mode) into the VM when it starts, pulls the
 * paths the server announces as changed, and sends the VM's changes back while
 * it runs and when it ends. Read roots are never sent back. A failed sync is
 * logged and the run goes on. The one failure that is not forgiven is removing
 * private memory files from the copy, because the copy outlives the run.
 *
 * A person's private memory files (`agents/<slug>/memory/private/`) never enter
 * the working copy. Sessions of one agent share it, so a file put there for one
 * person could be read by the run of another. The run's prompt carries the
 * person's private notes instead, and the memory folder is a read root.
 */

import type { LibraryAccessGrant } from "@repo/db/shared";
import {
  createLibrarySync,
  type LocalEntry,
  type LocalPort,
  type ManifestStore,
  type RemoteEntry,
  type RemotePort,
} from "@repo/library-sync";
import { isServiceError } from "@repo/services/errors";
import type { LibraryEntry } from "@repo/services/library";
import { agentHomePath } from "@repo/services/library/home";
import type { LibraryOps } from "../library-bash/library-fs.ts";
import type { RunStorage } from "../pi-run-core.ts";
import { linkLibrary } from "./vm-library-link.ts";
import {
  type LinuxVm,
  VM_LEGACY_LIBRARY_DIR,
  VM_LIBRARY_DIR,
  VM_LIBRARY_MANIFEST,
  VmFileError,
} from "./vm-port.ts";

/** The key of the sync state in the run's storage. */
export const LIBRARY_SYNC_KEY = "library-sync";

/** What a run keeps between its start and its end. The prompt reads `conflicts`. */
export interface LibrarySyncState {
  /** Library paths of conflict copies that wait for the agent. */
  conflicts: string[];
  /** Whether the last sync in finished, so the prompt may say the VM holds a copy. */
  ready: boolean;
  /** The library paths the run syncs, each with its access mode. */
  roots: LibraryAccessGrant[];
  /** The library path of the run's own task folder, absent for a state saved before task folders. */
  taskFolder?: string;
}

/** A state as storage may hold it: before V4.7 the roots were plain paths, all synced as write roots. */
type StoredLibrarySyncState = Omit<LibrarySyncState, "roots"> & {
  roots: (LibraryAccessGrant | string)[];
};

const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder();

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const isMissingFile = (error: unknown): boolean =>
  error instanceof VmFileError &&
  (error.code === "ENOENT" || error.code === "ENOTDIR");

/** The VM path of a library path. The empty string is the library root. */
const vmPathOf = (root: string, path: string): string =>
  path === "" ? root : `${root}/${path}`;

/** The library port of a working copy under `root` in the VM. */
export const vmLocalPort = (vm: LinuxVm, root = VM_LIBRARY_DIR): LocalPort => {
  const absolute = (path: string) => vmPathOf(root, path);
  // A port lives for one sync, so a folder made once stays made. Each mkdir is a call into the VM.
  const folders = new Map<string, Promise<void>>();
  const folderMade = (dir: string): Promise<void> => {
    let made = folders.get(dir);
    if (!made) {
      made = vm.mkdir(dir, { recursive: true });
      folders.set(dir, made);
      made.catch(() => folders.delete(dir));
    }
    return made;
  };
  return {
    list: async (dir) => {
      try {
        const entries = await vm.list(absolute(dir));
        return entries
          .filter((entry) => entry.kind !== "symlink")
          .map(
            (entry): LocalEntry => ({
              kind: entry.kind === "directory" ? "dir" : "file",
              name: entry.name,
            })
          );
      } catch (error) {
        if (isMissingFile(error)) {
          return [];
        }
        throw error;
      }
    },
    read: (path) => vm.readFile(absolute(path)),
    remove: (path) => vm.remove(absolute(path), { force: true }),
    stat: async (path) => {
      // A stat of a missing path takes about a second in the VM, and a first sync asks about every file. Listing the folder answers that in one quick call.
      const target = absolute(path);
      const slash = target.lastIndexOf("/");
      let siblings: Awaited<ReturnType<LinuxVm["list"]>>;
      try {
        siblings = await vm.list(target.slice(0, slash));
      } catch (error) {
        if (isMissingFile(error)) {
          return null;
        }
        throw error;
      }
      const name = target.slice(slash + 1);
      if (!siblings.some((entry) => entry.name === name)) {
        return null;
      }
      try {
        const stat = await vm.stat(target);
        if (stat.kind === "symlink") {
          return null;
        }
        return {
          kind: stat.kind === "directory" ? "dir" : "file",
          size: stat.size,
        };
      } catch (error) {
        if (isMissingFile(error)) {
          return null;
        }
        throw error;
      }
    },
    write: async (path, bytes) => {
      const target = absolute(path);
      await folderMade(target.slice(0, target.lastIndexOf("/")));
      await vm.writeFile(target, bytes);
    },
  };
};

const isManifestEntry = (
  value: unknown
): value is { etag: string; path: string; sha256: string } =>
  typeof value === "object" &&
  value !== null &&
  "etag" in value &&
  typeof value.etag === "string" &&
  "path" in value &&
  typeof value.path === "string" &&
  "sha256" in value &&
  typeof value.sha256 === "string";

/** The manifest of the working copy, kept in the VM beside it. */
export const vmManifestStore = (
  vm: LinuxVm,
  path = VM_LIBRARY_MANIFEST
): ManifestStore => ({
  load: async () => {
    let text: string;
    try {
      text = TEXT_DECODER.decode(await vm.readFile(path));
    } catch (error) {
      if (isMissingFile(error)) {
        return [];
      }
      throw error;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return [];
    }
    return Array.isArray(parsed) ? parsed.filter(isManifestEntry) : [];
  },
  save: (entries) =>
    vm.writeFile(path, TEXT_ENCODER.encode(JSON.stringify(entries))),
});

/** The library calls a sync makes. `listTree` lets it walk a folder in one call. */
export type SyncOps = Pick<
  LibraryOps,
  "list" | "read" | "remove" | "stat" | "write"
> & { listTree?: (dir: string) => Promise<LibraryEntry[]> };

/** The entries `load` lists, as remote entries. A folder that is not there lists as empty. */
const remoteEntries = async (
  load: () => Promise<LibraryEntry[]> | LibraryEntry[]
): Promise<RemoteEntry[]> => {
  try {
    return (await load()).map((entry) => ({
      etag: entry.etag,
      kind: entry.kind,
      path: entry.path,
      size: entry.size,
    }));
  } catch (error) {
    if (isServiceError(error) && error.code === "not_found") {
      return [];
    }
    throw error;
  }
};

/** The remote port of the workspace library, with the caller's principal already bound. */
export const libraryRemotePort = (ops: SyncOps): RemotePort => ({
  delete: async (path) => {
    try {
      await ops.remove(path);
    } catch (error) {
      if (!(isServiceError(error) && error.code === "not_found")) {
        throw error;
      }
    }
  },
  list: (dir) => remoteEntries(() => ops.list(dir)),
  ...(ops.listTree === undefined
    ? {}
    : { listTree: (dir) => remoteEntries(() => ops.listTree?.(dir) ?? []) }),
  read: async (path) => {
    try {
      const { bytes, entry } = await ops.read(path);
      if (entry.etag === null) {
        throw new Error(`The library file ${path} has no etag`);
      }
      return { bytes, etag: entry.etag };
    } catch (error) {
      if (
        isServiceError(error) &&
        (error.code === "not_found" || error.code === "invalid")
      ) {
        return null;
      }
      throw error;
    }
  },
  stat: async (path) => {
    try {
      const entry = await ops.stat(path);
      return {
        etag: entry.etag,
        kind: entry.kind,
        path: entry.path,
        size: entry.size,
      };
    } catch (error) {
      if (isServiceError(error) && error.code === "not_found") {
        return null;
      }
      throw error;
    }
  },
  write: async (path, bytes, options) => {
    try {
      const written = await ops.write(
        path,
        bytes,
        options?.ifEtag === undefined ? undefined : { ifEtag: options.ifEtag }
      );
      if (written.etag === null) {
        throw new Error(`The library did not return an etag for ${path}`);
      }
      return { etag: written.etag };
    } catch (error) {
      if (isServiceError(error) && error.code === "conflict") {
        return null;
      }
      throw error;
    }
  },
});

const LOCK_RETRY_MS = 250;
const LOCK_WAIT_MS = 30_000;
/** A sync takes seconds and renews its hold while it runs, so a hold this old belongs to a sync that died, for example with its Durable Object. */
const LOCK_TTL_MS = 300_000;
const RENEWALS_PER_TTL = 3;

const realSleep = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

/** What a sync's work is told about its hold on the lock. */
export interface LibraryLease {
  /** False once a renewal was refused: another sync may hold the lock now. */
  held: () => boolean;
}

/** A remote write or delete after the sync lost its hold on the lock. */
export class LibraryLeaseLostError extends Error {
  constructor() {
    super("The library lease was lost, so this sync writes nothing more");
    this.name = "LibraryLeaseLostError";
  }
}

/** The remote port, refusing every write and delete once `lease` is lost. Reads go on. */
export const stopWhenLost = (
  remote: RemotePort,
  lease: LibraryLease
): RemotePort => ({
  ...remote,
  delete: (path) =>
    lease.held()
      ? remote.delete(path)
      : Promise.reject(new LibraryLeaseLostError()),
  write: (path, bytes, options) =>
    lease.held()
      ? remote.write(path, bytes, options)
      : Promise.reject(new LibraryLeaseLostError()),
});

/** The manifest store, refusing every save once `lease` is lost: another sync may own the manifest by then. */
export const saveWhileHeld = (
  manifest: ManifestStore,
  lease: LibraryLease
): ManifestStore => ({
  load: () => manifest.load(),
  save: (entries) =>
    lease.held()
      ? manifest.save(entries)
      : Promise.reject(new LibraryLeaseLostError()),
});

/** Another sync held the lock for the whole wait. */
export class LibraryBusyError extends Error {
  constructor() {
    super("Another sync holds the library lock");
    this.name = "LibraryBusyError";
  }
}

interface LockOptions {
  now?: () => number;
  retryMs?: number;
  sleep?: (ms: number) => Promise<void>;
  ttlMs?: number;
  waitMs?: number;
}

/**
 * Runs `work` while this call holds the VM's library lock. Sessions of one
 * agent share the VM, its working copy and its manifest, so their syncs take
 * turns through the VM's Durable Object (`lockLibrary`). Waits up to `waitMs`
 * for the holder, then throws. The hold is renewed while the work runs and expires `ttlMs` after the last renewal, and the release
 * gives back only this call's own hold. A renewal that is refused means the
 * hold ran out and another sync may have taken it: `work` is told through its
 * lease, and the loss is logged.
 */
export const withLibraryLock = async <T>(
  vm: LinuxVm,
  work: (lease: LibraryLease) => Promise<T>,
  {
    now = Date.now,
    retryMs = LOCK_RETRY_MS,
    sleep = realSleep,
    ttlMs = LOCK_TTL_MS,
    waitMs = LOCK_WAIT_MS,
  }: LockOptions = {}
): Promise<T> => {
  const owner = crypto.randomUUID();
  const giveUpAt = now() + waitMs;
  // biome-ignore lint/performance/noAwaitInLoops: each try follows the failure of the one before
  while (!(await vm.lockLibrary(owner, ttlMs))) {
    if (now() >= giveUpAt) {
      throw new LibraryBusyError();
    }
    await sleep(retryMs);
  }
  let lost = false;
  // A long sync renews its hold, so only a sync that died, or one too slow to renew, loses it.
  const renewal = setInterval(() => {
    vm.lockLibrary(owner, ttlMs)
      .then((renewed) => {
        if (!(renewed || lost)) {
          lost = true;
          clearInterval(renewal);
          console.warn(
            "PiRun: the library lock was lost during a sync, which writes nothing more to the library"
          );
        }
      })
      .catch(() => undefined);
  }, ttlMs / RENEWALS_PER_TTL);
  try {
    return await work({ held: () => !lost });
  } finally {
    clearInterval(renewal);
    await vm.unlockLibrary(owner).catch((error: unknown) => {
      console.warn(
        "PiRun: giving back the library lock failed, it ends by itself",
        messageOf(error)
      );
    });
  }
};

/** The sync state a run kept, or undefined when the run has not synced yet. */
export const libraryStateOf = async (
  storage: Pick<RunStorage, "get">
): Promise<LibrarySyncState | undefined> => {
  const stored = await storage.get<StoredLibrarySyncState>(LIBRARY_SYNC_KEY);
  return stored === undefined
    ? undefined
    : {
        ...stored,
        roots: stored.roots.map((root) =>
          typeof root === "string" ? { mode: "write", path: root } : root
        ),
      };
};

/** What the prompt says about the working copy: nothing until a sync in has finished. */
export const libraryCopyOf = async (
  storage: Pick<RunStorage, "get">
): Promise<
  | {
      conflicts: string[];
      roots: LibraryAccessGrant[];
      taskFolder?: string;
    }
  | undefined
> => {
  const state = await libraryStateOf(storage);
  return state?.ready
    ? {
        conflicts: state.conflicts,
        roots: state.roots,
        ...(state.taskFolder === undefined
          ? {}
          : { taskFolder: state.taskFolder }),
      }
    : undefined;
};

/**
 * Any `agents/<slug>/memory/private` folder and what is in it, whichever agent's
 * (a grant can cover another agent's home). The same layout as `privateMemoryOwner`
 * in `@repo/services` `library/memory-paths.ts`, but it also takes the folder itself.
 */
const PRIVATE_MEMORY = /^agents\/[^/]+\/memory\/private(?:\/|$)/;

const isPrivateMemory = (path: string): boolean => PRIVATE_MEMORY.test(path);

/** The memory folder of an agent: the memory service writes there, so a run only reads it. */
const memoryRootOf = (slug: string): LibraryAccessGrant => ({
  mode: "read",
  path: `${agentHomePath(slug)}/memory`,
});

/** The remote port without any private memory file: it lists nothing there, finds nothing and writes nothing. */
const withoutPrivateMemory = (remote: RemotePort): RemotePort => ({
  delete: async (path) => {
    if (!isPrivateMemory(path)) {
      await remote.delete(path);
    }
  },
  list: async (dir) =>
    isPrivateMemory(dir)
      ? []
      : (await remote.list(dir)).filter(
          (entry) => !isPrivateMemory(entry.path)
        ),
  ...(remote.listTree === undefined
    ? {}
    : {
        listTree: async (dir: string) =>
          isPrivateMemory(dir)
            ? []
            : ((await remote.listTree?.(dir)) ?? []).filter(
                (entry) => !isPrivateMemory(entry.path)
              ),
      }),
  read: (path) =>
    isPrivateMemory(path) ? Promise.resolve(null) : remote.read(path),
  stat: (path) =>
    isPrivateMemory(path) ? Promise.resolve(null) : remote.stat(path),
  write: (path, bytes, options) => {
    if (isPrivateMemory(path)) {
      return Promise.reject(
        new Error(`${path} is private memory, which never syncs`)
      );
    }
    return remote.write(path, bytes, options);
  },
});

const librarySyncOf = (vm: LinuxVm, ops: SyncOps, lease: LibraryLease) =>
  createLibrarySync({
    local: vmLocalPort(vm),
    manifest: saveWhileHeld(vmManifestStore(vm), lease),
    remote: stopWhenLost(withoutPrivateMemory(libraryRemotePort(ops)), lease),
  });

/**
 * The task folders of the agent's runs in other sessions, in the working copy:
 * every folder beside `taskFolder` that is not one of `sessionRunIds`. A run
 * sends only the task folders of its own session, so it never publishes
 * another run's half-written files, or deletes them. Earlier runs of its own
 * session are over, and a follow-up may edit their files.
 */
const otherTaskFolders = async (
  vm: LinuxVm,
  taskFolder: string | undefined,
  sessionRunIds: readonly string[]
): Promise<string[]> => {
  if (taskFolder === undefined) {
    return [];
  }
  const parent = taskFolder.slice(0, taskFolder.lastIndexOf("/"));
  let entries: Awaited<ReturnType<LinuxVm["list"]>>;
  try {
    entries = await vm.list(`${VM_LIBRARY_DIR}/${parent}`);
  } catch (error) {
    if (isMissingFile(error)) {
      return [];
    }
    throw error;
  }
  return entries
    .filter(
      (entry) =>
        entry.kind === "directory" && !sessionRunIds.includes(entry.name)
    )
    .map((entry) => `${parent}/${entry.name}`)
    .filter((folder) => folder !== taskFolder);
};

/**
 * Removes every private memory folder from the working copy. It reads the disk,
 * not the manifest, so it also catches a file that was edited, made by hand or
 * left by a sync from before private files stayed out. Nothing syncs a file
 * into those folders, so it needs no lock. Throws when a folder cannot be removed.
 */
export const purgePrivateMemory = async (
  vm: LinuxVm,
  root = VM_LIBRARY_DIR
): Promise<void> => {
  let agents: Awaited<ReturnType<LinuxVm["list"]>>;
  try {
    agents = await vm.list(`${root}/agents`);
  } catch (error) {
    if (isMissingFile(error)) {
      return;
    }
    throw error;
  }
  await Promise.all(
    agents
      .filter((entry) => entry.kind === "directory")
      .map((entry) =>
        vm.remove(`${root}/agents/${entry.name}/memory/private`, {
          force: true,
          recursive: true,
        })
      )
  );
};

const warnFailed = (
  failed: readonly { path: string }[],
  direction: "into" | "out of"
) => {
  if (failed.length > 0) {
    console.warn(
      `PiRun: ${failed.length} library file(s) did not sync ${direction} the VM: ${failed.map((failure) => failure.path).join(", ")}`
    );
  }
};

/**
 * Copies the agent's library roots into the VM, with the run's task folder
 * made ready in the copy. A root with the `read` mode is pulled and never sent
 * back, and the agent's memory folder is one. Private memory files are removed
 * from the copy first, so a sync that fails or times out still leaves none.
 * Throws only when that removal fails, so no run starts with another person's
 * file in reach. A failed sync is logged. `waitMs` is how long to wait for the
 * lock.
 */
export const syncLibraryIn = async (input: {
  ops: SyncOps;
  roots: readonly LibraryAccessGrant[];
  slug: string;
  storage: Pick<RunStorage, "get" | "put">;
  taskFolder?: string;
  vm: LinuxVm;
  waitMs?: number;
}): Promise<void> => {
  // Before the purge, so an old copy moved into place is purged too.
  const linked = await withLibraryLock(
    input.vm,
    () => linkLibrary(input.vm),
    input.waitMs === undefined ? {} : { waitMs: input.waitMs }
  ).catch(() => false);
  await purgePrivateMemory(input.vm);
  if (!linked) {
    // The old copy is still a folder the agent can read.
    await purgePrivateMemory(input.vm, VM_LEGACY_LIBRARY_DIR);
  }
  try {
    const roots = [...input.roots, memoryRootOf(input.slug)];
    const previous = await libraryStateOf(input.storage);
    const conflicts = previous ? previous.conflicts : [];
    const { taskFolder } = input;
    const saved = (state: Pick<LibrarySyncState, "conflicts" | "ready">) =>
      input.storage.put<LibrarySyncState>(LIBRARY_SYNC_KEY, {
        ...state,
        roots,
        ...(taskFolder === undefined ? {} : { taskFolder }),
      });
    // Saved first, so the end of the run can sync out even when this fails.
    await saved({ conflicts, ready: false });
    const result = await withLibraryLock(
      input.vm,
      async (lease) => {
        await input.vm.mkdir(`${VM_LIBRARY_DIR}/${agentHomePath(input.slug)}`, {
          recursive: true,
        });
        if (taskFolder !== undefined) {
          await input.vm.mkdir(`${VM_LIBRARY_DIR}/${taskFolder}`, {
            recursive: true,
          });
        }
        return await librarySyncOf(input.vm, input.ops, lease).syncIn({
          roots,
        });
      },
      input.waitMs === undefined ? {} : { waitMs: input.waitMs }
    );
    await saved({ conflicts: result.conflicts, ready: true });
    warnFailed(result.failed, "into");
  } catch (error) {
    console.warn(
      "PiRun: syncing the library into the VM failed",
      messageOf(error)
    );
  }
};

const isUnder = (path: string, folder: string): boolean =>
  path === folder || path.startsWith(`${folder}/`);

/**
 * Pulls the library paths the server announced as changed into the VM, within
 * the roots the run synced when it started. Paths outside the roots are
 * ignored. A run that has not synced yet has nothing to pull into. Never
 * throws.
 */
export const syncLibraryPaths = async (input: {
  ops: SyncOps;
  paths: readonly string[];
  storage: Pick<RunStorage, "get" | "put">;
  vm: LinuxVm;
}): Promise<void> => {
  try {
    const state = await libraryStateOf(input.storage);
    if (state === undefined || input.paths.length === 0) {
      return;
    }
    const result = await withLibraryLock(input.vm, async (lease) => {
      await linkLibrary(input.vm);
      return await librarySyncOf(input.vm, input.ops, lease).syncIn({
        only: input.paths,
        roots: state.roots,
      });
    });
    // The pull reports the conflict copies under the paths it walked, so those replace what was known there.
    const walked = input.paths.map((path) => path.replace(/^\/+|\/+$/g, ""));
    // Read again: a new run may have saved its own state while the pull waited for the lock.
    const latest = (await libraryStateOf(input.storage)) ?? state;
    await input.storage.put<LibrarySyncState>(LIBRARY_SYNC_KEY, {
      ...latest,
      conflicts: [
        ...latest.conflicts.filter(
          (conflict) => !walked.some((path) => isUnder(conflict, path))
        ),
        ...result.conflicts,
      ],
    });
    warnFailed(result.failed, "into");
  } catch (error) {
    console.warn(
      "PiRun: pulling the changed library paths into the VM failed",
      messageOf(error)
    );
  }
};

/**
 * Sends the VM's changes back to the library and records each conflict. Never
 * throws. With `waitMs: 0` a push that finds another sync holding the lock does
 * nothing and says nothing, for a push that the next beat repeats anyway. The
 * task folders of runs outside `sessionRunIds` are left out (see
 * `otherTaskFolders`).
 */
export const syncLibraryOut = async (input: {
  ops: SyncOps;
  recordConflict: (conflict: {
    conflictPath: string;
    path: string;
  }) => Promise<void>;
  runId: string;
  /** The runs of the session, earlier ones included. */
  sessionRunIds?: readonly string[];
  storage: Pick<RunStorage, "get">;
  vm: LinuxVm;
  waitMs?: number;
}): Promise<void> => {
  try {
    const state = await libraryStateOf(input.storage);
    if (state === undefined) {
      return;
    }
    const result = await withLibraryLock(
      input.vm,
      async (lease) => {
        // A VM that was up across the move still has its changes in the old folder.
        await linkLibrary(input.vm);
        return await librarySyncOf(input.vm, input.ops, lease).syncOut({
          exclude: await otherTaskFolders(input.vm, state.taskFolder, [
            input.runId,
            ...(input.sessionRunIds ?? []),
          ]),
          roots: state.roots,
          runId: input.runId,
        });
      },
      input.waitMs === undefined ? {} : { waitMs: input.waitMs }
    );
    await Promise.all(
      result.conflicts.map(async (conflict) => {
        try {
          await input.recordConflict(conflict);
        } catch (error) {
          console.warn(
            `PiRun: recording the library conflict for ${conflict.path} failed`,
            messageOf(error)
          );
        }
      })
    );
    warnFailed(result.failed, "out of");
  } catch (error) {
    if (input.waitMs === 0 && error instanceof LibraryBusyError) {
      return;
    }
    console.warn(
      "PiRun: syncing the library out of the VM failed",
      messageOf(error)
    );
  }
};
