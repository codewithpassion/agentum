/**
 * An in-memory `LinuxVm` for tests: a map of files and folders, and a `exec`
 * that records each call and answers with what the test says. Not shipped.
 */
import {
  type LinuxVm,
  VM_HOME_DIR,
  VM_WORKDIR,
  type VmEgress,
  type VmEgressRun,
  type VmEntry,
  type VmExecInput,
  type VmExecResult,
  VmFileError,
  type VmStat,
} from "./vm-port.ts";

export interface FakeVm extends LinuxVm {
  /** Every `checkpoint` call, in order. */
  checkpointCalls: VmEgressRun[];
  /** Every `setEgress` call, in order. */
  egressCalls: VmEgress[];
  /** Every `releaseEgress` call's run id, in order. */
  egressReleases: string[];
  /** Every `exec` call, in order. */
  execCalls: VmExecInput[];
  /** Files by absolute path. */
  files: Map<string, Uint8Array>;
  /** Folders, absolute, the root and the workdir included. */
  folders: Set<string>;
  /** The owner that last took the library lock and has not released it. It stays set after the hold expires; only a new `lockLibrary` call checks the expiry. */
  libraryLockOwner: string | null;
  /** What the next `exec` calls answer. The default is exit 0 with no output. */
  onExec: (input: VmExecInput) => VmExecResult | Promise<VmExecResult>;
  /** Every `setRun` call, in order. */
  runCalls: VmEgressRun[];
}

const ENCODER = new TextEncoder();

export const parentOf = (path: string): string =>
  path.slice(0, path.lastIndexOf("/")) || "/";

export const textOf = (bytes: Uint8Array | undefined): string | undefined =>
  bytes === undefined ? undefined : new TextDecoder().decode(bytes);

/**
 * Like rename(2) for a file or a folder. A folder moves with everything below
 * it, and may replace an empty folder. Renaming onto a non-empty folder throws.
 */
const renameEntry = (
  folders: Set<string>,
  files: Map<string, Uint8Array>,
  from: string,
  to: string
): void => {
  const bytes = files.get(from);
  if (bytes !== undefined) {
    files.delete(from);
    files.set(to, bytes);
    return;
  }
  if (!folders.has(from)) {
    throw new VmFileError(
      "ENOENT",
      `ENOENT: no such file or directory, '${from}'`
    );
  }
  if (from === to) {
    return;
  }
  if (to.startsWith(`${from}/`)) {
    throw new VmFileError("EINVAL", `EINVAL: invalid argument, '${to}'`);
  }
  if (files.has(to)) {
    throw new VmFileError("ENOTDIR", `ENOTDIR: not a directory, '${to}'`);
  }
  if (!folders.has(parentOf(to))) {
    throw new VmFileError(
      "ENOENT",
      `ENOENT: no such file or directory, '${to}'`
    );
  }
  const isBelowTo = (path: string) => path.startsWith(`${to}/`);
  if (folders.has(to)) {
    if ([...files.keys(), ...folders].some(isBelowTo)) {
      throw new VmFileError(
        "ENOTEMPTY",
        `ENOTEMPTY: directory not empty, '${to}'`
      );
    }
    folders.delete(to);
  }
  const isBelowFrom = (path: string) => path.startsWith(`${from}/`);
  const moved = (path: string) => `${to}${path.slice(from.length)}`;
  for (const folder of [...folders]) {
    if (folder === from || isBelowFrom(folder)) {
      folders.delete(folder);
      folders.add(moved(folder));
    }
  }
  for (const file of [...files.keys()]) {
    if (isBelowFrom(file)) {
      const moving = files.get(file) ?? new Uint8Array();
      files.delete(file);
      files.set(moved(file), moving);
    }
  }
};

export const createFakeVm = (): FakeVm => {
  const folders = new Set<string>(["/", VM_WORKDIR, VM_HOME_DIR]);
  const files = new Map<string, Uint8Array>();
  const execCalls: VmExecInput[] = [];
  const egressCalls: VmEgress[] = [];
  const egressReleases: string[] = [];
  const checkpointCalls: VmEgressRun[] = [];
  const runCalls: VmEgressRun[] = [];
  const missing = (path: string) =>
    new VmFileError("ENOENT", `ENOENT: no such file or directory, '${path}'`);
  const childrenOf = (path: string): VmEntry[] => {
    const prefix = path === "/" ? "/" : `${path}/`;
    const entries = new Map<string, VmEntry>();
    for (const folder of folders) {
      if (
        folder !== path &&
        folder.startsWith(prefix) &&
        !folder.slice(prefix.length).includes("/")
      ) {
        entries.set(folder, {
          kind: "directory",
          name: folder.slice(prefix.length),
        });
      }
    }
    for (const file of files.keys()) {
      if (file.startsWith(prefix) && !file.slice(prefix.length).includes("/")) {
        entries.set(file, { kind: "file", name: file.slice(prefix.length) });
      }
    }
    return [...entries.values()];
  };
  let lockUntil = 0;
  const fake: FakeVm = {
    checkpoint: (run) => {
      checkpointCalls.push(run);
      return Promise.resolve();
    },
    checkpointCalls,
    egressCalls,
    egressReleases,
    exec: async (input) => {
      execCalls.push(input);
      return await fake.onExec(input);
    },
    execCalls,
    files,
    folders,
    libraryLockOwner: null,
    list: (path) => {
      if (files.has(path)) {
        return Promise.reject(
          new VmFileError("ENOTDIR", `ENOTDIR: not a directory, '${path}'`)
        );
      }
      if (!folders.has(path)) {
        return Promise.reject(missing(path));
      }
      return Promise.resolve(childrenOf(path));
    },
    lockLibrary: (owner, ttlMs) => {
      if (
        fake.libraryLockOwner !== null &&
        fake.libraryLockOwner !== owner &&
        lockUntil > Date.now()
      ) {
        return Promise.resolve(false);
      }
      fake.libraryLockOwner = owner;
      lockUntil = Date.now() + ttlMs;
      return Promise.resolve(true);
    },
    mkdir: (path, options) => {
      if (
        files.has(path) ||
        (folders.has(path) && options?.recursive !== true)
      ) {
        return Promise.reject(
          new VmFileError("EEXIST", `EEXIST: file already exists, '${path}'`)
        );
      }
      const parent = parentOf(path);
      if (options?.recursive === true) {
        let at = path;
        while (at !== "/") {
          folders.add(at);
          at = parentOf(at);
        }
        return Promise.resolve();
      }
      if (!folders.has(parent)) {
        return Promise.reject(missing(path));
      }
      folders.add(path);
      return Promise.resolve();
    },
    onExec: () => ({
      exitCode: 0,
      stderr: "",
      stdout: "",
      timedOut: false,
      truncated: false,
    }),
    readFile: (path) => {
      const bytes = files.get(path);
      if (bytes !== undefined) {
        return Promise.resolve(bytes);
      }
      if (folders.has(path)) {
        return Promise.reject(
          new VmFileError(
            "EISDIR",
            `EISDIR: illegal operation on a directory, '${path}'`
          )
        );
      }
      return Promise.reject(missing(path));
    },
    releaseEgress: (runId) => {
      egressReleases.push(runId);
      return Promise.resolve();
    },
    remove: (path, options) => {
      if (files.delete(path)) {
        return Promise.resolve();
      }
      if (!folders.has(path)) {
        return options?.force === true
          ? Promise.resolve()
          : Promise.reject(missing(path));
      }
      const inside = (other: string) => other.startsWith(`${path}/`);
      const hasChildren = [...files.keys(), ...folders].some(inside);
      if (!options?.recursive) {
        return Promise.reject(
          new VmFileError("EISDIR", `EISDIR: is a directory, '${path}'`)
        );
      }
      if (hasChildren) {
        for (const file of [...files.keys()].filter(inside)) {
          files.delete(file);
        }
        for (const folder of [...folders].filter(inside)) {
          folders.delete(folder);
        }
      }
      folders.delete(path);
      return Promise.resolve();
    },
    rename: (from, to) => {
      try {
        renameEntry(folders, files, from, to);
        return Promise.resolve();
      } catch (error) {
        return Promise.reject(error);
      }
    },
    runCalls,
    setEgress: (egress) => {
      egressCalls.push(egress);
      return Promise.resolve();
    },
    setRun: (run) => {
      runCalls.push(run);
      return Promise.resolve();
    },
    stat: (path): Promise<VmStat> => {
      const bytes = files.get(path);
      if (bytes !== undefined) {
        return Promise.resolve({
          kind: "file",
          mtimeMs: 0,
          size: bytes.byteLength,
        });
      }
      return folders.has(path)
        ? Promise.resolve({ kind: "directory", mtimeMs: 0, size: 0 })
        : Promise.reject(missing(path));
    },
    unlockLibrary: (owner) => {
      if (fake.libraryLockOwner === owner) {
        fake.libraryLockOwner = null;
      }
      return Promise.resolve();
    },
    writeFile: (path, bytes) => {
      if (folders.has(path)) {
        return Promise.reject(
          new VmFileError(
            "EISDIR",
            `EISDIR: illegal operation on a directory, '${path}'`
          )
        );
      }
      if (!folders.has(parentOf(path))) {
        return Promise.reject(missing(path));
      }
      files.set(path, bytes);
      return Promise.resolve();
    },
  };
  return fake;
};

export const bytesOf = (text: string): Uint8Array => ENCODER.encode(text);
