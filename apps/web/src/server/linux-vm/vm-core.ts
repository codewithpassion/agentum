import type { BrowserStateStore } from "@repo/services/browser/browser-state";
import type { BrowserCall, Reply } from "../../../container/browser/rpc.ts";
// The logic of one agent's Linux VM, kept free of `cloudflare:workers` and of
// the Sandbox SDK so bun can test it with a fake container. `vm-session.ts`
// wraps it in the Durable Object. The VM is named by agent.
//
// The container starts on the first call and gets the agent's home folder
// (/workspace/home) back from its last snapshot. Every call counts as activity.
// An alarm looks every CHECK_MS: once the VM has been idle for `idleMs` it
// snapshots the home folder to R2 and destroys the container, and the next call
// starts it again. A run that used the VM snapshots the home folder when it
// ends (`checkpoint`), and every restore and snapshot is reported through
// `report`, for a `workspace.snapshot` event on a run. A command runs with no environment of ours and under a
// wall-time cap, and its output is read up to a cap.
import { hashEgressToken, mintEgressToken } from "../secrets-outbound-run.ts";
import { vmBrowser } from "./vm-browser.ts";
import {
  type LinuxVm,
  VM_HOME_DIR,
  VM_WORKDIR,
  type VmEgress,
  type VmEgressProps,
  type VmEgressRun,
  type VmEntry,
  type VmErrorCode,
  VmFileError,
  type VmFileKind,
  type VmStat,
  type WorkspaceSnapshot,
} from "./vm-port.ts";

/** How often the alarm looks at an awake VM. */
export const CHECK_MS = 30_000;
/** A VM that is not ready this long after `start` has failed to start. */
export const READY_TIMEOUT_MS = 60_000;
const READY_POLL_MS = 250;
/** One readiness probe that has not answered after this long counts as failed. */
const PROBE_TIMEOUT_MS = 5000;
/**
 * The most runs the egress keeps. A run that ended without releasing its
 * entry stays until this pushes it out, the oldest first. It is far above the
 * live run limit, and an entry of an ended run grants nothing.
 */
export const MAX_EGRESS_RUNS = 64;
/**
 * How long a run-end checkpoint waits for other runs' calls in flight, so the
 * snapshot does not catch a file half written. After this it skips, and the
 * idle snapshot saves the home folder later.
 */
export const CHECKPOINT_WAIT_MS = 30_000;
/** Snapshots that fail this many times in a row are given up on, so a broken bucket cannot keep a VM running. */
export const MAX_SNAPSHOT_FAILURES = 3;
/** After the wall time and the TERM-to-KILL wait of `timeout -k`, the command's process gets this long to end before it is aborted. */
const ABORT_GRACE_MS = 3000;
/** After a command has exited, how long its output streams get to end. A background child can hold them open for ever. */
const STREAM_DRAIN_MS = 1000;
/** The exit code of `timeout(1)` when the command ran out of time. */
const TIMEOUT_EXIT_CODE = 124;
/** A home folder over this many bytes (1 GB) gets a warning on its `workspace.snapshot` event. Nothing is refused. */
export const SNAPSHOT_WARN_BYTES = 1024 * 1024 * 1024;
/** `du` gets this long to measure the home folder. */
const MEASURE_TIMEOUT_SECONDS = 30;
const SNAPSHOT_KEY = "snapshot";
/** The run named by `setRun`: the one a restore or an idle snapshot is reported on. */
const RUN_KEY = "run";
/** The library sync lease: who holds it and when it ends. */
const LIBRARY_LEASE_KEY = "library-lease";

interface LibraryLease {
  expiresAt: number;
  owner: string;
}
/** Set once the container has started and its workdir is ready, and cleared when it is destroyed. A Durable Object that restarts while the container runs reads it to tell a finished start from a cut-off one. */
const PREPARED_KEY = "prepared";
/** The one `VmEgress` an object stored before runs shared the VM. Read once, as a registry of one run. */
const LEGACY_EGRESS_KEY = "egress";
/** Every run's egress (`EgressRegistry`). A start that happens later applies it again. */
const EGRESS_KEY = "egress-runs";
/**
 * The hosts the current container has HTTPS intercepts for, written before
 * they are added and cleared when the container is destroyed. The platform has
 * no call that removes an intercept, so each change registers these again
 * with the new props.
 */
const APPLIED_KEY = "egress-applied";

/** One run's entry. An entry stored before run tokens has no hash. */
interface EgressEntry {
  browserHash?: string;
  hosts: string[];
  runId: string;
  tokenHash?: string;
}

/** Every run that uses the VM, oldest first. */
interface EgressRegistry {
  agentId: string;
  requireToken?: boolean;
  runs: EgressEntry[];
  workspaceId: string;
}
/** Set once the platform's CA is trusted in the current container, and cleared when the container is destroyed. */
const TRUSTED_KEY = "trusted";
/** Written by the platform once the container has an HTTPS intercept. */
const CA_PATH = "/etc/cloudflare/certs/cloudflare-containers-ca.crt";
/** Waits for the CA file to exist and not be empty, up to 10 s, then trusts it. Exits 1 when the file never appears. */
const TRUST_SCRIPT = `i=0
while [ ! -s ${CA_PATH} ]; do
  [ "$i" -ge 100 ] && exit 1
  i=$((i + 1))
  sleep 0.1
done
cp ${CA_PATH} /usr/local/share/ca-certificates/cloudflare-containers-ca.crt && update-ca-certificates &&
runuser -u agentum-browser -- sh -ec '
  db=/home/agentum-browser/.pki/nssdb
  mkdir -p "$db"
  test -f "$db/cert9.db" || certutil -N --empty-password -d sql:"$db"
  certutil -A -d sql:"$db" -n egress -t "C,," -i ${CA_PATH}
'`;
/** The exit code of a command that `timeout -k` had to kill: the signal number 9 plus 128. */
const KILLED_EXIT_CODE = 137;
/** `timeout` waits this many seconds after TERM before it kills the command. */
const KILL_AFTER_SECONDS = 2;
/** Commands see a home folder, so tools that keep a cache there (bun, npm, git) work. */
const VM_HOME = "/root";
/** Where an agent's own installs go: inside the saved home folder, so they last across sessions. */
const INSTALL_PREFIX = `${VM_HOME_DIR}/.local`;
/** The PATH bash would pick with none set, after the agent's own bin folder. */
const SYSTEM_PATH =
  "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
/**
 * Sends npm and bun global installs into the saved home folder and puts their
 * binaries on PATH. The container starts with no environment, so commands see
 * only what exec passes. Caches stay under /root, outside the saved folder.
 */
export const INSTALL_ENV: Readonly<Record<string, string>> = {
  BUN_INSTALL_BIN: `${INSTALL_PREFIX}/bin`,
  BUN_INSTALL_GLOBAL_DIR: `${INSTALL_PREFIX}/share/bun-global`,
  NODE_PATH: `${INSTALL_PREFIX}/lib/node_modules`,
  NPM_CONFIG_PREFIX: INSTALL_PREFIX,
  PATH: `${INSTALL_PREFIX}/bin:${SYSTEM_PATH}`,
  PLAYWRIGHT_BROWSERS_PATH: "/opt/ms-playwright",
};

export interface VmProcess {
  exitCode: Promise<number>;
  stderr: ReadableStream<Uint8Array> | null;
  stdout: ReadableStream<Uint8Array> | null;
}

/** The part of `ctx.container` the core uses. The Durable Object adds the image and size to `start`. */
export interface VmContainer {
  destroy: (reason: string) => Promise<void>;
  exec: (
    command: string[],
    options?: {
      cwd?: string;
      env?: Record<string, string>;
      signal?: AbortSignal;
      stdin?: ReadableStream<Uint8Array>;
    }
  ) => Promise<VmProcess>;
  readonly running: boolean;
  /** How long the platform keeps the container up once the Durable Object is idle. */
  setInactivityTimeout: (ms: number) => Promise<void>;
  start: () => void;
}

/** The part of the Sandbox SDK's `Files` the core uses. */
export interface VmFiles {
  mkdir: (path: string, options?: { recursive?: boolean }) => Promise<void>;
  readDirectory: (path: string) => Promise<{ name: string; type: string }[]>;
  readFile: (path: string) => Promise<Response>;
  remove: (
    path: string,
    options?: { force?: boolean; recursive?: boolean }
  ) => Promise<void>;
  rename: (from: string, to: string) => Promise<void>;
  stat: (
    path: string
  ) => Promise<{ modifiedAt: Date; size: bigint; type: string }>;
  writeFile: (path: string, content: Uint8Array) => Promise<void>;
}

/** What `DirectoryBackup` returns for one saved directory. */
export interface VmSnapshot {
  readonly dir: string;
  readonly id: string;
}

/** The part of the Sandbox SDK's `DirectoryBackup` the core uses. */
export interface VmBackups<TSnapshot extends VmSnapshot = VmSnapshot> {
  backup: (options: { dir: string; name?: string }) => Promise<TSnapshot>;
  delete: (snapshot: TSnapshot) => Promise<void>;
  restore: (snapshot: TSnapshot) => Promise<void>;
}

export interface VmStorage {
  delete: (key: string) => Promise<unknown>;
  get: <T>(key: string) => Promise<T | undefined>;
  put: <T>(key: string, value: T) => Promise<void>;
}

/** The part of the platform's outbound HTTPS routing the core uses. */
export interface VmNetwork {
  intercept: (hosts: readonly string[], props: VmEgressProps) => Promise<void>;
}

export interface VmCoreDeps<TSnapshot extends VmSnapshot = VmSnapshot> {
  backups: VmBackups<TSnapshot>;
  browserStates?: () => BrowserStateStore;
  /** How long a checkpoint waits for the calls in flight before it skips. */
  checkpointWaitMs?: number;
  container: VmContainer;
  deleteAlarm: () => Promise<void>;
  files: VmFiles;
  /** How long the VM sits idle before it snapshots and sleeps. */
  idleMs: number;
  /** A label for the snapshot, so a bucket listing says whose it is. */
  label: string;
  network?: VmNetwork;
  now?: () => number;
  /** How long one readiness probe may take. */
  probeTimeoutMs?: number;
  /** Called with the outcome of each restore and snapshot, for the run it belongs to. A failure to report is logged and changes nothing. */
  report?: (run: VmEgressRun, snapshot: WorkspaceSnapshot) => Promise<void>;
  setAlarm: (at: number) => Promise<void>;
  sleep?: (ms: number) => Promise<void>;
  storage: VmStorage;
}

const defaultSleep = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

const describe = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const FILE_ERROR_CODES = new Set<VmErrorCode>([
  "EACCES",
  "EEXIST",
  "EINVAL",
  "EISDIR",
  "ENOENT",
  "ENOTDIR",
  "ENOTEMPTY",
]);

const asErrorCode = (code: string): VmErrorCode =>
  FILE_ERROR_CODES.has(code as VmErrorCode) ? (code as VmErrorCode) : "UNKNOWN";

/** The Sandbox SDK's `SandboxFileError`, recognised by name so this file imports nothing of it. */
const isSandboxFileError = (
  error: unknown
): error is Error & { code: string; path?: string } =>
  error instanceof Error &&
  error.name === "SandboxFileError" &&
  "code" in error &&
  typeof error.code === "string";

const toVmError = (error: unknown): unknown =>
  isSandboxFileError(error)
    ? new VmFileError(asErrorCode(error.code), error.message)
    : error;

const kindOf = (type: string): VmFileKind => {
  if (type === "directory" || type === "symlink") {
    return type;
  }
  return "file";
};

interface Capped {
  text: () => string;
  truncated: () => boolean;
}

/** Reads a stream to its end and keeps the first `max` bytes. Reading goes on after the cap, so the process never blocks on a full pipe. */
const readCapped = (
  stream: ReadableStream<Uint8Array> | null,
  max: number
): { capped: Capped; done: Promise<void> } => {
  const decoder = new TextDecoder();
  let kept = 0;
  let text = "";
  let truncated = false;
  const capped: Capped = { text: () => text, truncated: () => truncated };
  if (stream === null) {
    return { capped, done: Promise.resolve() };
  }
  const reader = stream.getReader();
  const done = (async () => {
    for (;;) {
      // biome-ignore lint/performance/noAwaitInLoops: chunks arrive in order
      const chunk = await reader.read();
      if (chunk.done) {
        break;
      }
      const room = max - kept;
      if (room <= 0) {
        truncated = true;
        continue;
      }
      const part =
        chunk.value.byteLength <= room
          ? chunk.value
          : chunk.value.subarray(0, room);
      truncated ||= part.byteLength < chunk.value.byteLength;
      kept += part.byteLength;
      text += decoder.decode(part, { stream: true });
    }
    // A cut inside a character leaves its first bytes in the decoder, and flushing them would add a replacement character.
    if (!truncated) {
      text += decoder.decode();
    }
  })().catch(() => undefined);
  return { capped, done };
};

export const createVmCore = <TSnapshot extends VmSnapshot>({
  backups,
  browserStates,
  checkpointWaitMs = CHECKPOINT_WAIT_MS,
  container,
  deleteAlarm,
  files,
  idleMs,
  label,
  network,
  now = Date.now,
  probeTimeoutMs = PROBE_TIMEOUT_MS,
  report,
  setAlarm,
  sleep = defaultSleep,
  storage,
}: VmCoreDeps<TSnapshot>) => {
  const browsers = vmBrowser(container, storage, browserStates);
  let busy = 0;
  /** Calls past the start: running commands and file calls. A call still waiting for its turn is not counted. */
  let inFlight = 0;
  let idleWaiters: (() => void)[] = [];
  let lastActivity = now();
  let alarmSet = false;
  let snapshotFailures = 0;
  /** Starting and sleeping take turns: a call that arrives mid-sleep starts the VM again afterwards. */
  let turn: Promise<unknown> = Promise.resolve();
  const inTurn = <T>(task: () => Promise<T>): Promise<T> => {
    const next = turn.then(task);
    turn = next.catch(() => undefined);
    return next;
  };

  const inactivityMs = idleMs + CHECK_MS * 2;

  /** Runs `true` in the container. Gives up on a container that takes the whole `probeTimeoutMs` to answer. */
  const probe = async (): Promise<boolean> => {
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => {
        // The abort also ends an `exec` that is still waiting for the container, so slow starts do not pile probes up. The timer is cleared when the probe answers, so it never aims at a process that has exited.
        abort.abort();
        resolve(false);
      }, probeTimeoutMs);
    });
    try {
      return await Promise.race([
        container
          .exec(["true"], { signal: abort.signal })
          .then(async (process) => (await process.exitCode) === 0),
        expired,
      ]);
    } finally {
      clearTimeout(timer);
    }
  };

  const waitReady = async (): Promise<void> => {
    const deadline = now() + READY_TIMEOUT_MS;
    let last = "no answer yet";
    while (now() < deadline) {
      try {
        // biome-ignore lint/performance/noAwaitInLoops: each probe waits for the one before
        if (await probe()) {
          return;
        }
        last = "the probe command failed or timed out";
      } catch (error) {
        last = describe(error);
      }
      await sleep(READY_POLL_MS);
    }
    throw new Error(`The Linux VM did not start: ${last}`);
  };

  /** Reports a restore or a snapshot on the run named by `setRun`, or on `run`. Never throws. */
  const record = async (
    event: WorkspaceSnapshot,
    run?: VmEgressRun
  ): Promise<void> => {
    if (report === undefined) {
      return;
    }
    try {
      const target = run ?? (await storage.get<VmEgressRun>(RUN_KEY));
      if (target === undefined) {
        console.warn(
          `LinuxVm ${label}: no run is known, so the snapshot event is not recorded`
        );
        return;
      }
      await report(target, event);
    } catch (error) {
      console.warn(
        `LinuxVm ${label}: recording the snapshot event failed: ${describe(error)}`
      );
    }
  };

  /** Puts the snapshot back into the home folder and reports it. Returns false when it could not be restored. */
  const restore = async (saved: TSnapshot): Promise<boolean> => {
    const startedAt = now();
    try {
      await backups.restore(saved);
    } catch (error) {
      console.error(
        `LinuxVm ${label}: restoring the snapshot failed, starting empty: ${describe(error)}`
      );
      await record({
        bytes: 0,
        error: describe(error),
        ms: now() - startedAt,
        ok: false,
      });
      return false;
    }
    const bytes = (await measureHome()) ?? 0;
    await record({ bytes, ms: now() - startedAt, ok: true });
    return true;
  };

  /** Makes /workspace, then puts the last snapshot back into the home folder, or makes an empty one. A snapshot that cannot be restored must not stop the agent. */
  const prepareWorkdir = async (): Promise<void> => {
    await files.mkdir(VM_WORKDIR, { recursive: true });
    const saved = await storage.get<TSnapshot>(SNAPSHOT_KEY);
    if (saved) {
      if (await restore(saved)) {
        return;
      }
      await storage.delete(SNAPSHOT_KEY);
    }
    await files.mkdir(VM_HOME_DIR, { recursive: true });
  };

  /** Trusts the platform's CA in the container. A failure means HTTPS to the intercepted hosts cannot verify. */
  const trustCa = async (): Promise<void> => {
    const process = await container.exec(["sh", "-c", TRUST_SCRIPT]);
    if ((await process.exitCode) !== 0) {
      throw new Error("The VM could not trust the platform's CA certificate");
    }
  };

  /** The stored registry, or one built from an egress stored before runs shared the VM. */
  const loadRegistry = async (): Promise<EgressRegistry | undefined> => {
    const stored = await storage.get<EgressRegistry>(EGRESS_KEY);
    if (stored !== undefined) {
      return stored;
    }
    const legacy = await storage.get<{ hosts: string[]; run: VmEgressRun }>(
      LEGACY_EGRESS_KEY
    );
    if (legacy === undefined) {
      return;
    }
    const { agentId, runId, workspaceId } = legacy.run;
    return { agentId, runs: [{ hosts: legacy.hosts, runId }], workspaceId };
  };

  const saveRegistry = async (registry: EgressRegistry): Promise<void> => {
    await storage.put(EGRESS_KEY, registry);
    await storage.delete(LEGACY_EGRESS_KEY);
  };

  /**
   * Registers the union of every run's hosts, and the hosts this container
   * already intercepts, with props that name every run. Registering a host
   * again replaces its props. Trusts the platform's CA the first time in each
   * container.
   */
  const applyEgress = async (registry: EgressRegistry): Promise<void> => {
    if (network === undefined) {
      return;
    }
    const applied = (await storage.get<string[]>(APPLIED_KEY)) ?? [];
    const hosts = [
      ...new Set([...applied, ...registry.runs.flatMap((run) => run.hosts)]),
    ];
    // Written first: an intercept that fails part way may still have added some hosts.
    await storage.put<string[]>(APPLIED_KEY, hosts);
    if (hosts.length === 0) {
      return;
    }
    await network.intercept(hosts, {
      agentId: registry.agentId,
      ...(registry.requireToken ? { requireToken: true } : {}),
      runs: registry.runs.map(
        ({ runId, tokenHash, browserHash, hosts: runHosts }) => ({
          runId,
          ...(tokenHash ? { tokenHash } : {}),
          ...(registry.requireToken && browserHash
            ? { browser: { hash: browserHash, hosts: runHosts } }
            : {}),
        })
      ),
      workspaceId: registry.workspaceId,
    });
    if (!(await storage.get<boolean>(TRUSTED_KEY))) {
      await trustCa();
      await storage.put(TRUSTED_KEY, true);
    }
  };

  const isPrepared = async (): Promise<boolean> =>
    container.running && (await storage.get<boolean>(PREPARED_KEY)) === true;

  /** Forgets what only the current container had. */
  const forgetContainer = async (): Promise<void> => {
    await storage.delete(PREPARED_KEY);
    await storage.delete(TRUSTED_KEY);
    await storage.delete(APPLIED_KEY);
  };

  /** Starts the container when it is not up. `applyStored` is false when the caller applies an egress itself. */
  const start = async (applyStored = true): Promise<void> => {
    if (await isPrepared()) {
      return;
    }
    try {
      // A container that is running without the mark was cut off by a restart of this object, before its workdir was ready.
      if (!container.running) {
        await storage.delete(TRUSTED_KEY);
        await storage.delete(APPLIED_KEY);
        await browsers.crashed();
        container.start();
      }
      await container.setInactivityTimeout(inactivityMs);
      await waitReady();
      await prepareWorkdir();
      const registry = await loadRegistry();
      if (applyStored && registry !== undefined) {
        await applyEgress(registry);
      }
      await storage.put(PREPARED_KEY, true);
    } catch (error) {
      // A container left running would pass for a started one on the next call, with no restore.
      await container.destroy("start failed").catch(() => undefined);
      throw error;
    }
  };

  /** Resolves once no call is in flight. A call that is waiting for its turn does not count. */
  const noneInFlight = (): Promise<void> =>
    inFlight === 0
      ? Promise.resolve()
      : new Promise<void>((resolve) => {
          idleWaiters.push(resolve);
        });

  const leave = (): void => {
    inFlight -= 1;
    if (inFlight === 0) {
      const waiters = idleWaiters;
      idleWaiters = [];
      for (const resolve of waiters) {
        resolve();
      }
    }
  };

  /** Runs `prepare` in its turn and then `task` as one call. The call counts as busy until it ends, and as in flight while `task` runs. */
  const call = async <T>(
    prepare: () => Promise<void>,
    task: () => Promise<T>
  ): Promise<T> => {
    busy += 1;
    try {
      await inTurn(prepare);
      if (!alarmSet) {
        alarmSet = true;
        await setAlarm(now() + CHECK_MS);
      }
      inFlight += 1;
      try {
        return await task();
      } finally {
        leave();
      }
    } catch (error) {
      throw toVmError(error);
    } finally {
      busy -= 1;
      lastActivity = now();
    }
  };

  /** Runs `task` as one call on a started VM. */
  const active = <T>(task: () => Promise<T>): Promise<T> =>
    call(() => start(), task);

  /** Waits for `done`, but for no longer than `ms`. */
  const drained = async (
    done: Promise<unknown>,
    ms = STREAM_DRAIN_MS
  ): Promise<void> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, ms);
    });
    try {
      await Promise.race([done, expired]);
    } finally {
      clearTimeout(timer);
    }
  };

  const exec: LinuxVm["exec"] = (input) =>
    active(async () => {
      const wallSeconds = Math.max(1, Math.ceil(input.timeoutMs / 1000));
      const abort = new AbortController();
      // `timeout` ends the command at the wall time, or KILL_AFTER_SECONDS later when it ignores TERM. The abort is the last resort after both. It cannot reach a process that has exited, because the call returns within STREAM_DRAIN_MS of the exit.
      const backstop = setTimeout(
        () => abort.abort(),
        (wallSeconds + KILL_AFTER_SECONDS) * 1000 + ABORT_GRACE_MS
      );
      try {
        const startedAt = now();
        const trusted = await storage.get<boolean>(TRUSTED_KEY);
        // `timeout` ends the command's whole process group, which an abort of the shell alone would not. It sends TERM and, if that is ignored, KILL.
        const process = await container.exec(
          [
            "timeout",
            "-k",
            String(KILL_AFTER_SECONDS),
            String(wallSeconds),
            "bash",
            "-c",
            input.command,
          ],
          {
            cwd: input.cwd ?? VM_HOME_DIR,
            env: {
              ...INSTALL_ENV,
              HOME: VM_HOME,
              ...(trusted ? { NODE_EXTRA_CA_CERTS: CA_PATH } : {}),
              ...input.env,
            },
            signal: abort.signal,
          }
        );
        const out = readCapped(process.stdout, input.maxOutputBytes);
        const err = readCapped(process.stderr, input.maxOutputBytes);
        const aborted = new Promise<"aborted">((resolve) => {
          abort.signal.addEventListener("abort", () => resolve("aborted"));
        });
        const exitOutcome = process.exitCode.catch((error: unknown) => {
          // An aborted process may reject its exit code, which is the timeout and not a failure.
          if (abort.signal.aborted) {
            return "aborted" as const;
          }
          throw error;
        });
        const outcome = await Promise.race([exitOutcome, aborted]);
        if (outcome !== "aborted") {
          // The command is over. A child it left in the background can keep the output pipes open, so the rest of the output gets a moment and no more.
          await drained(Promise.all([out.done, err.done]));
        }
        // After KILL, `timeout` ends with the command's group and exits 137 instead of 124.
        const timedOut =
          outcome === "aborted" ||
          outcome === TIMEOUT_EXIT_CODE ||
          (outcome === KILLED_EXIT_CODE &&
            now() - startedAt >= input.timeoutMs);
        return {
          exitCode: outcome === "aborted" ? TIMEOUT_EXIT_CODE : outcome,
          stderr: err.capped.text(),
          stdout: out.capped.text(),
          timedOut,
          truncated: out.capped.truncated() || err.capped.truncated(),
        };
      } finally {
        clearTimeout(backstop);
      }
    });

  const readFile: LinuxVm["readFile"] = (path) =>
    active(
      async () =>
        new Uint8Array(await (await files.readFile(path)).arrayBuffer())
    );

  const writeFile: LinuxVm["writeFile"] = (path, bytes) =>
    active(() => files.writeFile(path, bytes));

  const stat: LinuxVm["stat"] = (path) =>
    active(async (): Promise<VmStat> => {
      const info = await files.stat(path);
      return {
        kind: kindOf(info.type),
        mtimeMs: info.modifiedAt.getTime(),
        size: Number(info.size),
      };
    });

  const list: LinuxVm["list"] = (path) =>
    active(
      async (): Promise<VmEntry[]> =>
        (await files.readDirectory(path)).map((entry) => ({
          kind: kindOf(entry.type),
          name: entry.name,
        }))
    );

  const mkdir: LinuxVm["mkdir"] = (path, options) =>
    active(() => files.mkdir(path, options));

  const remove: LinuxVm["remove"] = (path, options) =>
    active(() => files.remove(path, options));

  const rename: LinuxVm["rename"] = (from, to) =>
    active(() => files.rename(from, to));

  /** `registry` with `egress`'s run added or replaced, newest last, and no more than MAX_EGRESS_RUNS runs. */
  const withRun = (
    registry: EgressRegistry | undefined,
    egress: VmEgress
  ): EgressRegistry => {
    const { agentId, runId, workspaceId } = egress.run;
    const previous = registry === undefined ? [] : registry.runs;
    const others = previous.filter((run) => run.runId !== runId);
    const runs = [
      ...others,
      { hosts: egress.hosts, runId, tokenHash: egress.tokenHash },
    ];
    return {
      agentId,
      requireToken: egress.requireToken ?? false,
      runs: runs.slice(-MAX_EGRESS_RUNS),
      workspaceId,
    };
  };

  // The browser shares the registry with shell commands, but never their
  // token. A new DO instance must rotate the browser hash before dispatch.
  const tokens = new Map<string, string>();
  async function browserClaim(run: VmEgressRun) {
    const registry = await loadRegistry();
    if (!registry) {
      throw new Error("Missing VM egress");
    }
    const entry = registry.runs.find((r) => r.runId === run.runId);
    if (
      !(network && registry.requireToken) ||
      registry.agentId !== run.agentId ||
      registry.workspaceId !== run.workspaceId ||
      !entry
    ) {
      throw new Error("Browser egress unavailable");
    }
    let token = tokens.get(run.runId);
    if (!(token && entry.browserHash)) {
      token = mintEgressToken();
      entry.browserHash = await hashEgressToken(token);
      await saveRegistry(registry);
      await applyEgress(registry);
      tokens.set(run.runId, token);
    }
    return { hosts: entry.hosts, token };
  }

  const browser = (input: BrowserCall): Promise<Reply> => {
    if (
      input.op !== "open" &&
      input.op !== "execute" &&
      input.op !== "capabilities"
    ) {
      return inTurn(() => browsers.browser(input));
    }
    if (input.op === "execute") {
      return call(start, async () => {
        const claim = await inTurn(() => browserClaim(input.scope));
        return await browsers.browser(input, claim);
      });
    }
    return call(start, () =>
      inTurn(async () => {
        await browserClaim(input.scope);
        return await browsers.browser(input);
      })
    );
  };

  const setEgress: LinuxVm["setEgress"] = (egress) =>
    call(
      async () => {
        // Within one turn, so a call that arrives now waits for the new intercepts.
        const previous = await loadRegistry();
        if (
          previous?.requireToken &&
          !egress.requireToken &&
          container.running
        ) {
          // Never allow an old VM page to inherit tokenless shell booking.
          await browsers.checkpoint(true, true);
        }
        const registry = withRun(previous, egress);
        tokens.delete(egress.run.runId);
        for (const key of tokens.keys()) {
          if (!registry.runs.some((r) => r.runId === key)) {
            tokens.delete(key);
          }
        }
        await saveRegistry(registry);
        // The start must not apply the stored egress as well: this call applies it once, and its failure must reach the caller.
        await start(false);
        await applyEgress(registry);
      },
      () => Promise.resolve()
    );

  /** Not a call: it neither starts the VM nor counts as activity. */
  const releaseEgress: LinuxVm["releaseEgress"] = (runId) =>
    inTurn(async () => {
      const registry = await loadRegistry();
      if (
        registry === undefined ||
        !registry.runs.some((run) => run.runId === runId)
      ) {
        return;
      }
      tokens.delete(runId);
      const next = {
        ...registry,
        runs: registry.runs.filter((run) => run.runId !== runId),
      };
      await saveRegistry(next);
      if (await isPrepared()) {
        await applyEgress(next);
      }
    });

  /** The size of the home folder in bytes, or undefined when `du` could not tell. */
  const measureHome = async (): Promise<number | undefined> => {
    try {
      const process = await container.exec([
        "timeout",
        String(MEASURE_TIMEOUT_SECONDS),
        "du",
        "-sb",
        VM_HOME_DIR,
      ]);
      const out = readCapped(process.stdout, 1024);
      const err = readCapped(process.stderr, 1024);
      const exitCode = await process.exitCode;
      await drained(Promise.all([out.done, err.done]));
      const size = Number.parseInt(out.capped.text(), 10);
      return exitCode === 0 && Number.isSafeInteger(size) && size >= 0
        ? size
        : undefined;
    } catch (error) {
      console.warn(
        `LinuxVm ${label}: measuring the home folder failed: ${describe(error)}`
      );
    }
  };

  const warningFor = (size: number | undefined): string | undefined => {
    if (size === undefined) {
      return "The size of the home folder could not be measured";
    }
    return size > SNAPSHOT_WARN_BYTES
      ? `The home folder is ${(size / SNAPSHOT_WARN_BYTES).toFixed(1)} GB, over the 1 GB soft cap`
      : undefined;
  };

  /**
   * Measures the home folder, saves it and replaces the snapshot before it.
   * Returns what to report, or undefined when there is no home folder: nothing
   * was ever put in the VM.
   */
  const saveHome = async (): Promise<WorkspaceSnapshot | undefined> => {
    const startedAt = now();
    const size = await measureHome();
    const warning = warningFor(size);
    const outcome = (error?: string): WorkspaceSnapshot => ({
      bytes: size ?? 0,
      ...(error === undefined ? {} : { error }),
      ms: now() - startedAt,
      ok: error === undefined,
      ...(warning === undefined ? {} : { warning }),
    });
    try {
      const saved = await backups.backup({ dir: VM_HOME_DIR, name: label });
      const previous = await storage.get<TSnapshot>(SNAPSHOT_KEY);
      await storage.put(SNAPSHOT_KEY, saved);
      if (previous) {
        await backups.delete(previous).catch((error: unknown) => {
          console.warn(
            `LinuxVm ${label}: deleting the old snapshot failed: ${describe(error)}`
          );
        });
      }
      return outcome();
    } catch (error) {
      if (
        isSandboxFileError(error) &&
        error.code === "ENOENT" &&
        error.path === VM_HOME_DIR
      ) {
        return;
      }
      return outcome(describe(error));
    }
  };

  /** The snapshot before sleep. Returns false when the save failed and the VM should stay up. */
  const snapshotBeforeSleep = async (): Promise<boolean> => {
    const saved = await saveHome();
    if (saved === undefined) {
      return true;
    }
    await record(saved);
    if (saved.ok) {
      return true;
    }
    snapshotFailures += 1;
    console.error(
      `LinuxVm ${label}: snapshot failed (${snapshotFailures} of ${MAX_SNAPSHOT_FAILURES}): ${saved.error}`
    );
    return snapshotFailures >= MAX_SNAPSHOT_FAILURES;
  };

  /** Whether no call was in flight within `ms`. */
  const settlesWithin = async (ms: number): Promise<boolean> => {
    await drained(noneInFlight(), ms);
    return inFlight === 0;
  };

  /**
   * Snapshots the home folder for the end of a run and leaves the VM up. A
   * failure is logged and reported, and the next idle snapshot tries again. It
   * does not count toward MAX_SNAPSHOT_FAILURES, which only the idle path uses.
   * Other runs may have commands writing into home, so it first waits for the
   * calls in flight, without holding the turn, up to `checkpointWaitMs`. When
   * they are still running then, it skips, says so on the run, and leaves the
   * snapshot to the idle path.
   */
  const checkpoint: LinuxVm["checkpoint"] = async (run) => {
    const startedAt = now();
    if (!(await settlesWithin(checkpointWaitMs))) {
      console.warn(
        `LinuxVm ${label}: checkpoint skipped, ${inFlight} call(s) still running after ${checkpointWaitMs} ms`
      );
      await record(
        {
          bytes: 0,
          error: `Skipped: other commands were still running after ${checkpointWaitMs / 1000} s. The idle snapshot saves the home folder later.`,
          ms: now() - startedAt,
          ok: false,
          skipped: true,
        },
        run
      );
      return;
    }
    await snapshotNow(run);
  };

  const snapshotNow = (run: VmEgressRun): Promise<void> =>
    inTurn(async () => {
      try {
        if (
          !(container.running && (await storage.get<boolean>(PREPARED_KEY)))
        ) {
          return;
        }
        const saved = await saveHome();
        if (saved === undefined) {
          return;
        }
        if (!saved.ok) {
          console.error(
            `LinuxVm ${label}: checkpoint failed, the VM stays up: ${saved.error}`
          );
        }
        await record(saved, run);
      } catch (error) {
        console.error(
          `LinuxVm ${label}: checkpoint failed, the VM stays up: ${describe(error)}`
        );
      }
    });

  /**
   * The library sync lease is kept in storage, so it outlives a reset of this
   * object: the holder runs in another object and carries on. Calls can
   * interleave at an await, but a storage read or write holds the input gate
   * and nothing else is awaited between the read and the write here, so no
   * other call runs in between.
   */
  const lockLibrary: LinuxVm["lockLibrary"] = async (owner, ttlMs) => {
    const lease = await storage.get<LibraryLease>(LIBRARY_LEASE_KEY);
    if (
      lease !== undefined &&
      lease.owner !== owner &&
      lease.expiresAt > now()
    ) {
      return false;
    }
    await storage.put<LibraryLease>(LIBRARY_LEASE_KEY, {
      expiresAt: now() + ttlMs,
      owner,
    });
    return true;
  };

  const unlockLibrary: LinuxVm["unlockLibrary"] = async (owner) => {
    const lease = await storage.get<LibraryLease>(LIBRARY_LEASE_KEY);
    if (lease?.owner === owner) {
      await storage.delete(LIBRARY_LEASE_KEY);
    }
  };

  const setRun: LinuxVm["setRun"] = ({ agentId, runId, workspaceId }) =>
    storage.put<VmEgressRun>(RUN_KEY, { agentId, runId, workspaceId });

  /** Snapshots the home folder and destroys the container. A VM with a call in flight is left alone. */
  const sleepNow = (): Promise<boolean> =>
    inTurn(async () => {
      if (!container.running) {
        return true;
      }
      if (busy > 0) {
        return false;
      }
      await browsers.checkpoint(true);
      if (!(await snapshotBeforeSleep())) {
        return false;
      }
      snapshotFailures = 0;
      await forgetContainer();
      await container.destroy("idle");
      return true;
    });

  /** The Durable Object's alarm: puts an idle VM to sleep, or looks again later. */
  const alarm = async (): Promise<void> => {
    alarmSet = false;
    if (!container.running) {
      await browsers.crashed();
      return;
    }
    // A restarted Durable Object loses the timeout it set.
    await container.setInactivityTimeout(inactivityMs);
    const idle = busy === 0 && now() - lastActivity >= idleMs;
    if (!idle) {
      await inTurn(() => browsers.checkpoint(false));
    }
    if (!(idle && (await sleepNow()))) {
      alarmSet = true;
      await setAlarm(now() + CHECK_MS);
      return;
    }
    await deleteAlarm();
  };

  /** Called when the Durable Object starts. A restarted object has lost the inactivity timeout of a container that is still running. */
  /**
   * Called when the object starts, after a deploy too. A running container
   * gets its inactivity timeout back, and its intercepts get the stored props
   * again, since ones registered by older code may carry another shape.
   */
  const wake = async (): Promise<void> => {
    if (!container.running) {
      return;
    }
    await container.setInactivityTimeout(inactivityMs);
    await inTurn(async () => {
      const registry = await loadRegistry();
      if (registry !== undefined && (await isPrepared())) {
        await applyEgress(registry);
      }
    });
  };

  return {
    alarm,
    browser,
    checkpoint,
    exec,
    list,
    lockLibrary,
    mkdir,
    readFile,
    releaseEgress,
    remove,
    rename,
    setEgress,
    setRun,
    sleepNow,
    stat,
    unlockLibrary,
    wake,
    writeFile,
  };
};
