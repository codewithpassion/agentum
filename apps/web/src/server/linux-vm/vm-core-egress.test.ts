import { afterEach, describe, expect, mock, test } from "bun:test";
import type { DriverScope } from "@repo/browser-engine";
import type { BrowserStateStore } from "@repo/services/browser/browser-state";
import {
  createVmCore,
  INSTALL_ENV,
  MAX_EGRESS_RUNS,
  type VmBackups,
  type VmContainer,
  type VmFiles,
  type VmNetwork,
  type VmProcess,
  type VmStorage,
} from "./vm-core.ts";
import type {
  VmEgress,
  VmEgressProps,
  VmEgressRun,
  VmExecInput,
} from "./vm-port.ts";

const IDLE_MS = 300_000;
const LABEL = "session-1";
const CA_PATH = "/etc/cloudflare/certs/cloudflare-containers-ca.crt";

const RUN: VmEgressRun = {
  agentId: "agent-fake",
  runId: "run-fake",
  workspaceId: "workspace-fake",
};
const OTHER_RUN: VmEgressRun = { ...RUN, runId: "run-other" };
const EGRESS: VmEgress = {
  hosts: ["api.example.test", "*.example.test"],
  run: RUN,
  tokenHash: "hash-fake",
};
const OTHER_EGRESS: VmEgress = {
  hosts: ["other.example.test"],
  run: OTHER_RUN,
  tokenHash: "hash-other",
};

/** The props the intercepts carry for these runs, in the order they registered. */
const propsOf = (...entries: VmEgress[]): VmEgressProps => ({
  agentId: RUN.agentId,
  runs: entries.map((entry) => ({
    runId: entry.run.runId,
    tokenHash: entry.tokenHash,
  })),
  workspaceId: RUN.workspaceId,
});

type ExecOptions = NonNullable<Parameters<VmContainer["exec"]>[1]>;

interface FakeCall {
  command: string[];
  options: ExecOptions | undefined;
}

/** A fake container. `answer` gives the exit code of each command; the probe `true` exits 0 unless told otherwise. */
const createFakeContainer = () => {
  let running = false;
  let starts = 0;
  const calls: FakeCall[] = [];
  const destroyed: string[] = [];
  const container = {
    answer: (_command: string[]): number | Promise<number> => 0,
    calls,
    destroy: (reason: string) => {
      running = false;
      destroyed.push(reason);
      return Promise.resolve();
    },
    destroyed,
    exec: (command: string[], options?: ExecOptions): Promise<VmProcess> => {
      calls.push({ command, options });
      return Promise.resolve({
        exitCode: Promise.resolve(container.answer(command)),
        stderr: null,
        stdout: container.output(command),
      });
    },
    output: (_command: string[]) => null as ReadableStream<Uint8Array> | null,
    get running() {
      return running;
    },
    setInactivityTimeout: () => Promise.resolve(),
    start: () => {
      running = true;
      starts += 1;
    },
    get starts() {
      return starts;
    },
  };
  return container;
};

type FakeContainer = ReturnType<typeof createFakeContainer>;

/** A fake network. `hooks.fail` makes every intercept reject. */
const createFakeNetwork = () => {
  const calls: { hosts: readonly string[]; props: VmEgressProps }[] = [];
  const hooks: { fail: Error | null } = { fail: null };
  const network: VmNetwork = {
    intercept: (hosts, props) => {
      calls.push({ hosts: [...hosts], props: structuredClone(props) });
      return hooks.fail === null
        ? Promise.resolve()
        : Promise.reject(hooks.fail);
    },
  };
  return { calls, hooks, network };
};

const createFakeFiles = (): VmFiles => ({
  mkdir: () => Promise.resolve(),
  readDirectory: () => Promise.resolve([]),
  readFile: () => Promise.resolve(new Response(new Uint8Array())),
  remove: () => Promise.resolve(),
  rename: () => Promise.resolve(),
  stat: () =>
    Promise.resolve({ modifiedAt: new Date(0), size: 0n, type: "file" }),
  writeFile: () => Promise.resolve(),
});

/** Fake backups. `hooks.fail` makes every backup reject; `made` counts the backups taken. */
const createFakeBackups = () => {
  const hooks: { fail: Error | null; made: number } = { fail: null, made: 0 };
  const backups: VmBackups = {
    backup: (options) => {
      if (hooks.fail !== null) {
        return Promise.reject(hooks.fail);
      }
      hooks.made += 1;
      return Promise.resolve({ dir: options.dir, id: `snap-${hooks.made}` });
    },
    delete: () => Promise.resolve(),
    restore: () => Promise.resolve(),
  };
  return { backups, hooks };
};

const createFakeStorage = () => {
  const map = new Map<string, unknown>();
  const storage: VmStorage = {
    delete: (key) => Promise.resolve(map.delete(key)),
    get: <T>(key: string) => Promise.resolve(map.get(key) as T | undefined),
    put: <T>(key: string, value: T) => {
      map.set(key, value);
      return Promise.resolve();
    },
  };
  return { map, storage };
};

const setup = (withNetwork = true, browserStates?: () => BrowserStateStore) => {
  const clock = { now: 1_000_000 };
  const container = createFakeContainer();
  const network = createFakeNetwork();
  const { map, storage } = createFakeStorage();
  const backups = createFakeBackups();
  const restart = () =>
    createVmCore({
      backups: backups.backups,
      browserStates,
      container,
      deleteAlarm: () => Promise.resolve(),
      files: createFakeFiles(),
      idleMs: IDLE_MS,
      label: LABEL,
      ...(withNetwork ? { network: network.network } : {}),
      now: () => clock.now,
      setAlarm: () => Promise.resolve(),
      sleep: (ms) => {
        clock.now += ms;
        return Promise.resolve();
      },
      storage,
    });
  return {
    backups: backups.hooks,
    clock,
    container,
    core: restart(),
    network,
    restart,
    storage: map,
  };
};

const input = (
  command: string,
  extra: Partial<VmExecInput> = {}
): VmExecInput => ({
  command,
  maxOutputBytes: 1_000_000,
  timeoutMs: 10_000,
  ...extra,
});

/** The commands that trust the platform's CA. */
const trustCalls = (container: FakeContainer): FakeCall[] =>
  container.calls.filter(
    (call) =>
      call.command[0] === "sh" &&
      call.command[1] === "-c" &&
      call.command[2]?.includes("update-ca-certificates") === true
  );

const lastCall = (container: FakeContainer): FakeCall => {
  const call = container.calls.at(-1);
  if (call === undefined) {
    throw new Error("no exec call was made");
  }
  return call;
};

afterEach(() => {
  mock.restore();
});

describe("createVmCore: setEgress", () => {
  test("on a cold VM it starts the VM, intercepts the run's hosts once and trusts the CA once", async () => {
    const env = setup();

    await env.core.setEgress(EGRESS);

    expect(env.container.starts).toBe(1);
    expect(env.network.calls).toEqual([
      { hosts: EGRESS.hosts, props: propsOf(EGRESS) },
    ]);
    expect(trustCalls(env.container)).toHaveLength(1);
    expect(trustCalls(env.container)[0]?.command).toEqual([
      "sh",
      "-c",
      expect.stringContaining("update-ca-certificates"),
    ]);
  });

  test("a second run adds its entry: the union of hosts is intercepted with both runs, with no restart and no second trust step", async () => {
    const env = setup();
    await env.core.setEgress(EGRESS);

    await env.core.setEgress(OTHER_EGRESS);

    expect(env.network.calls.at(-1)).toEqual({
      hosts: [...EGRESS.hosts, ...OTHER_EGRESS.hosts],
      props: propsOf(EGRESS, OTHER_EGRESS),
    });
    expect(env.container.destroyed).toEqual([]);
    expect(env.container.starts).toBe(1);
    expect(trustCalls(env.container)).toHaveLength(1);
  });

  test("the same run again replaces only its own entry, and a host it dropped stays intercepted with no restart", async () => {
    const env = setup();
    await env.core.setEgress(EGRESS);
    await env.core.setEgress(OTHER_EGRESS);
    const again: VmEgress = {
      hosts: ["api.example.test"],
      run: RUN,
      tokenHash: "hash-new",
    };

    await env.core.setEgress(again);

    expect(env.network.calls.at(-1)).toEqual({
      hosts: [...EGRESS.hosts, ...OTHER_EGRESS.hosts],
      props: propsOf(OTHER_EGRESS, again),
    });
    expect(env.container.destroyed).toEqual([]);
  });

  test("a run with no hosts on a VM with nothing intercepted intercepts nothing and runs no trust step", async () => {
    const env = setup();

    await env.core.setEgress({ ...EGRESS, hosts: [] });

    expect(env.network.calls).toEqual([]);
    expect(trustCalls(env.container)).toEqual([]);
  });

  test("a run with no hosts on a VM with intercepts registers the hosts again with it named", async () => {
    const env = setup();
    await env.core.setEgress(EGRESS);
    const bare: VmEgress = { ...OTHER_EGRESS, hosts: [] };

    await env.core.setEgress(bare);

    expect(env.network.calls.at(-1)).toEqual({
      hosts: EGRESS.hosts,
      props: propsOf(EGRESS, bare),
    });
  });

  test("with no network dependency it resolves and changes nothing", async () => {
    const env = setup(false);

    await expect(env.core.setEgress(EGRESS)).resolves.toBeUndefined();

    expect(env.network.calls).toEqual([]);
    expect(trustCalls(env.container)).toEqual([]);
  });

  test("an intercept that throws rejects setEgress", async () => {
    const env = setup();
    env.network.hooks.fail = new Error("intercept refused");

    await expect(env.core.setEgress(EGRESS)).rejects.toThrow(
      "intercept refused"
    );
  });

  test("a trust step with exit code 1 rejects setEgress, and the VM is not marked trusted", async () => {
    const env = setup();
    env.container.answer = (command) => (command[0] === "sh" ? 1 : 0);

    await expect(env.core.setEgress(EGRESS)).rejects.toThrow("could not trust");

    await env.core.exec(input("true"));
    expect(lastCall(env.container).options?.env).toEqual({
      ...INSTALL_ENV,
      HOME: "/root",
    });
  });

  test("past the cap the oldest entries are dropped, so runs that never released cannot grow it for ever", async () => {
    const env = setup();
    const entries = Array.from(
      { length: MAX_EGRESS_RUNS + 2 },
      (_, index): VmEgress => ({
        hosts: [],
        run: { ...RUN, runId: `run-${index}` },
        tokenHash: `hash-${index}`,
      })
    );
    for (const entry of entries) {
      // biome-ignore lint/performance/noAwaitInLoops: each run registers in turn
      await env.core.setEgress(entry);
    }
    await env.core.setEgress(EGRESS);

    expect(env.network.calls.at(-1)?.props.runs).toHaveLength(MAX_EGRESS_RUNS);
    expect(env.network.calls.at(-1)?.props.runs.at(-1)?.runId).toBe(RUN.runId);
    expect(
      env.network.calls.at(-1)?.props.runs.some((run) => run.runId === "run-0")
    ).toBe(false);
  });
});

describe("createVmCore: releaseEgress", () => {
  test("a run that ends leaves the props, and its hosts stay intercepted with no restart", async () => {
    const env = setup();
    await env.core.setEgress(EGRESS);
    await env.core.setEgress(OTHER_EGRESS);

    await env.core.releaseEgress(RUN.runId);

    expect(env.network.calls.at(-1)).toEqual({
      hosts: [...EGRESS.hosts, ...OTHER_EGRESS.hosts],
      props: propsOf(OTHER_EGRESS),
    });
    expect(env.container.destroyed).toEqual([]);
    expect(env.container.starts).toBe(1);
  });

  test("when the last run ends the intercepts name no run, so a request from the VM gets no credential", async () => {
    const env = setup();
    await env.core.setEgress(EGRESS);

    await env.core.releaseEgress(RUN.runId);

    expect(env.network.calls.at(-1)).toEqual({
      hosts: EGRESS.hosts,
      props: propsOf(),
    });
  });

  test("on a sleeping VM it does not start the VM, and the next start intercepts only the runs still there", async () => {
    const env = setup();
    await env.core.setEgress(EGRESS);
    await env.core.setEgress(OTHER_EGRESS);
    await env.core.sleepNow();
    const before = env.network.calls.length;

    await env.core.releaseEgress(RUN.runId);
    expect(env.container.running).toBe(false);
    expect(env.network.calls).toHaveLength(before);

    await env.core.exec(input("true"));
    expect(env.network.calls.at(-1)).toEqual({
      hosts: OTHER_EGRESS.hosts,
      props: propsOf(OTHER_EGRESS),
    });
  });

  test("a run that was never registered changes nothing", async () => {
    const env = setup();
    await env.core.setEgress(EGRESS);
    const before = env.network.calls.length;

    await env.core.releaseEgress("run-unknown");

    expect(env.network.calls).toHaveLength(before);
  });
});

describe("createVmCore: egress across sleep, wake and exec", () => {
  test("after the VM sleeps, the next exec starts it and applies every run's egress and the trust again", async () => {
    const env = setup();
    await env.core.setEgress(EGRESS);
    await env.core.setEgress(OTHER_EGRESS);

    await expect(env.core.sleepNow()).resolves.toBe(true);
    expect(env.container.running).toBe(false);

    await env.core.exec(input("true"));

    expect(env.container.starts).toBe(2);
    expect(env.network.calls.at(-1)).toEqual({
      hosts: [...EGRESS.hosts, ...OTHER_EGRESS.hosts],
      props: propsOf(EGRESS, OTHER_EGRESS),
    });
    expect(trustCalls(env.container)).toHaveLength(2);
  });

  test("a wake of the object while the container runs registers the stored egress again", async () => {
    const env = setup();
    await env.core.setEgress(EGRESS);
    const before = env.network.calls.length;

    await env.core.wake();

    expect(env.network.calls).toHaveLength(before + 1);
    expect(env.network.calls.at(-1)).toEqual({
      hosts: EGRESS.hosts,
      props: propsOf(EGRESS),
    });
    expect(env.container.starts).toBe(1);
  });

  test("a wake while the container is down registers nothing", async () => {
    const env = setup();
    await env.core.setEgress(EGRESS);
    await env.core.sleepNow();
    const before = env.network.calls.length;

    await env.core.wake();

    expect(env.network.calls).toHaveLength(before);
  });

  test("an egress stored before run tokens loads as one run with no token hash", async () => {
    const env = setup();
    env.storage.set("egress", { hosts: ["old.example.test"], run: RUN });
    await env.core.exec(input("true"));

    expect(env.network.calls).toEqual([
      {
        hosts: ["old.example.test"],
        props: { ...propsOf(), runs: [{ runId: RUN.runId }] },
      },
    ]);

    await env.core.setEgress(OTHER_EGRESS);
    expect(env.network.calls.at(-1)).toEqual({
      hosts: ["old.example.test", ...OTHER_EGRESS.hosts],
      props: {
        ...propsOf(),
        runs: [
          { runId: RUN.runId },
          { runId: OTHER_RUN.runId, tokenHash: OTHER_EGRESS.tokenHash },
        ],
      },
    });
  });

  test("exec env holds NODE_EXTRA_CA_CERTS only after the CA is trusted", async () => {
    const env = setup();
    await env.core.exec(input("true", { env: { A: "1" } }));
    expect(lastCall(env.container).options?.env).toEqual({
      A: "1",
      ...INSTALL_ENV,
      HOME: "/root",
    });

    await env.core.setEgress(EGRESS);
    await env.core.exec(input("true", { env: { A: "1" } }));

    expect(lastCall(env.container).options?.env).toEqual({
      A: "1",
      ...INSTALL_ENV,
      HOME: "/root",
      NODE_EXTRA_CA_CERTS: CA_PATH,
    });
  });

  test("an intercept that throws inside start fails closed", async () => {
    const env = setup();
    await env.core.setEgress(EGRESS);
    await env.core.sleepNow();
    env.network.hooks.fail = new Error("intercept is down");
    await expect(env.core.exec(input("true"))).rejects.toThrow(
      "intercept is down"
    );
  });
});

const scope: DriverScope = {
  ...RUN,
  allowedOrigins: [],
  backend: "vm",
  conversationId: "conversation",
  generation: 1,
  grantEpoch: 0,
  location: "vm",
  machineId: null,
  mode: "private",
  profileId: null,
  stateId: "state",
};
const browserEgress = { ...EGRESS, requireToken: true };
const stdout = (body: unknown) =>
  Response.json({ data: JSON.stringify(body) }).body;

test("browser token rotates on eviction, preserves the shell token and is dropped on release", async () => {
  const env = setup();
  env.container.output = () => stdout({ restore: "fresh" });
  await env.core.setEgress(browserEgress);
  const action = { op: "capabilities", scope } as const;
  await env.core.browser(action);
  const registered = () => env.network.calls.at(-1)?.props.runs[0];
  const first = registered()?.browser?.hash;
  expect(first).toHaveLength(64);
  await env.core.browser(action);
  expect(registered()?.browser?.hash).toBe(first);
  const after = env.restart();
  await after.wake();
  await after.browser(action);
  expect(registered()?.browser?.hash).toHaveLength(64);
  expect(registered()?.browser?.hash).not.toBe(first);
  expect(registered()?.tokenHash).toBe(EGRESS.tokenHash);
  await after.releaseEgress(RUN.runId);
  expect(registered()).toBeUndefined();
  await expect(after.browser(action)).rejects.toThrow();
});

test("switching away from the VM re-registers the existing hosts without token enforcement", async () => {
  const env = setup();
  await env.core.setEgress(browserEgress);
  expect(env.network.calls.at(-1)?.props.requireToken).toBe(true);
  await env.core.setEgress(EGRESS);
  expect(env.network.calls.at(-1)?.props.requireToken).toBeFalsy();
  await expect(env.core.browser({ op: "open", scope })).rejects.toThrow();
});

test("browser exports do not reset the idle timer and all contexts save before sleep", async () => {
  const save = mock(() => Promise.resolve({ saved: true, version: 1 }));
  const store = {
    current: () => Promise.resolve({ generation: 1, id: "state" }),
    load: () => Promise.resolve({ kind: "none" }),
    origins: () => Promise.resolve([]),
    save,
  } as unknown as BrowserStateStore;
  const env = setup(true, () => store);
  const other = { ...scope, conversationId: "other" };
  env.container.output = () => stdout({ opened: { resumed: false } });
  await env.core.setEgress(browserEgress);
  await env.core.browser({ op: "open", scope });
  await env.core.browser({ op: "open", scope: other });
  env.container.output = () => stdout({ state: { format: 1 } });
  env.clock.now += IDLE_MS - 1;
  await env.core.alarm();
  expect(save).toHaveBeenCalledTimes(2);
  expect(env.container.running).toBe(true);
  env.clock.now += 1;
  await env.core.alarm();
  expect(save).toHaveBeenCalledTimes(4);
  expect(env.container.destroyed).toEqual(["idle"]);
  const calls = await Promise.all(
    env.container.calls
      .filter((c) => c.options?.stdin)
      .map(
        (c) => new Response(c.options?.stdin).json() as Promise<{ op: string }>
      )
  );
  expect(calls.map((c) => c.op)).toEqual([
    "open",
    "open",
    "save",
    "save",
    "save",
    "save",
    "sleep",
  ]);
});

test("a container timeout degrades the live generation once without restarting the VM", async () => {
  const degrade = mock(() => Promise.resolve());
  const store = {
    current: () => Promise.resolve({ generation: 1, id: "state" }),
    degrade,
    load: () => Promise.resolve({ kind: "none" }),
    origins: () => Promise.resolve([]),
  } as unknown as BrowserStateStore;
  const env = setup(true, () => store);
  env.container.output = () => stdout({ opened: { resumed: false } });
  await env.core.setEgress(browserEgress);
  await env.core.browser({ op: "open", scope });
  await env.container.destroy("timeout");
  await env.core.alarm();
  await env.core.alarm();
  expect(degrade).toHaveBeenCalledTimes(1);
  expect(env.container.starts).toBe(1);
});
