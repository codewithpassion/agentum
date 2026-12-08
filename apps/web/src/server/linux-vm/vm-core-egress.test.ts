import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import {
  createVmCore,
  INSTALL_ENV,
  type VmBackups,
  type VmContainer,
  type VmFiles,
  type VmNetwork,
  type VmProcess,
  type VmStorage,
} from "./vm-core.ts";
import type { VmEgress, VmEgressRun, VmExecInput } from "./vm-port.ts";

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
};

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
        stdout: null,
      });
    },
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
  const calls: { hosts: readonly string[]; run: VmEgressRun }[] = [];
  const hooks: { fail: Error | null } = { fail: null };
  const network: VmNetwork = {
    intercept: (hosts, run) => {
      calls.push({ hosts: [...hosts], run });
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

const setup = (withNetwork = true, drainMs?: number) => {
  const clock = { now: 1_000_000 };
  const container = createFakeContainer();
  const network = createFakeNetwork();
  const { map, storage } = createFakeStorage();
  const backups = createFakeBackups();
  const core = createVmCore({
    backups: backups.backups,
    container,
    deleteAlarm: () => Promise.resolve(),
    ...(drainMs === undefined ? {} : { drainMs }),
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
  return { backups: backups.hooks, container, core, network, storage: map };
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
  test("on a cold VM it starts the VM, intercepts the hosts once and trusts the CA once", async () => {
    const env = setup();

    await env.core.setEgress(EGRESS);

    expect(env.container.starts).toBe(1);
    expect(env.network.calls).toEqual([{ hosts: EGRESS.hosts, run: RUN }]);
    expect(trustCalls(env.container)).toHaveLength(1);
    expect(trustCalls(env.container)[0]?.command).toEqual([
      "sh",
      "-c",
      expect.stringContaining("update-ca-certificates"),
    ]);
  });

  test("a second call with the same hosts for another run intercepts again, with no restart and no second trust step", async () => {
    const env = setup();
    await env.core.setEgress(EGRESS);

    await env.core.setEgress({ ...EGRESS, run: OTHER_RUN });

    expect(env.network.calls).toEqual([
      { hosts: EGRESS.hosts, run: RUN },
      { hosts: EGRESS.hosts, run: OTHER_RUN },
    ]);
    expect(env.container.destroyed).toEqual([]);
    expect(env.container.starts).toBe(1);
    expect(trustCalls(env.container)).toHaveLength(1);
  });

  test("a second call that adds a host intercepts again with no restart", async () => {
    const env = setup();
    await env.core.setEgress(EGRESS);

    await env.core.setEgress({
      hosts: [...EGRESS.hosts, "more.example.test"],
      run: OTHER_RUN,
    });

    expect(env.network.calls.at(-1)).toEqual({
      hosts: [...EGRESS.hosts, "more.example.test"],
      run: OTHER_RUN,
    });
    expect(env.container.destroyed).toEqual([]);
    expect(env.container.starts).toBe(1);
  });

  test("empty hosts intercept nothing and run no trust step", async () => {
    const env = setup();

    await env.core.setEgress({ hosts: [], run: RUN });

    expect(env.network.calls).toEqual([]);
    expect(trustCalls(env.container)).toEqual([]);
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
});

describe("createVmCore: egress across sleep and exec", () => {
  test("after the VM sleeps, the next exec starts it and applies the stored egress and trust again", async () => {
    const env = setup();
    await env.core.setEgress(EGRESS);

    await expect(env.core.sleepNow()).resolves.toBe(true);
    expect(env.container.running).toBe(false);

    await env.core.exec(input("true"));

    expect(env.container.starts).toBe(2);
    expect(env.network.calls).toEqual([
      { hosts: EGRESS.hosts, run: RUN },
      { hosts: EGRESS.hosts, run: RUN },
    ]);
    expect(trustCalls(env.container)).toHaveLength(2);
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

  test("an intercept that throws inside start does not fail exec, and warns with the message only", async () => {
    const env = setup();
    await env.core.setEgress(EGRESS);
    await env.core.sleepNow();
    env.network.hooks.fail = new Error("intercept is down");
    const warn = spyOn(console, "warn").mockImplementation(() => undefined);

    const result = await env.core.exec(input("true"));

    expect(result.exitCode).toBe(0);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.join(" ")).toContain("intercept is down");
  });
});

/** Lets pending promise callbacks and zero-delay timers run. */
const settle = async () => {
  for (let i = 0; i < 10; i += 1) {
    // biome-ignore lint/performance/noAwaitInLoops: each round lets the next callbacks run
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
};

/** A promise the test resolves by hand. */
const deferred = <T>() => {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

describe("createVmCore: setEgress replaces the egress", () => {
  test("dropping a host snapshots the home folder, restarts the VM and intercepts only the new hosts", async () => {
    const env = setup();
    await env.core.setEgress(EGRESS);

    await env.core.setEgress({ hosts: ["other.example.test"], run: OTHER_RUN });

    expect(env.backups.made).toBe(1);
    expect(env.container.destroyed).toEqual(["egress changed"]);
    expect(env.container.starts).toBe(2);
    expect(env.container.running).toBe(true);
    expect(env.network.calls).toEqual([
      { hosts: EGRESS.hosts, run: RUN },
      { hosts: ["other.example.test"], run: OTHER_RUN },
    ]);
    expect(trustCalls(env.container)).toHaveLength(2);
  });

  test("an empty list clears every intercept by restarting the VM, and intercepts nothing", async () => {
    const env = setup();
    await env.core.setEgress(EGRESS);

    await env.core.setEgress({ hosts: [], run: OTHER_RUN });

    expect(env.container.destroyed).toEqual(["egress changed"]);
    expect(env.container.running).toBe(true);
    expect(env.network.calls).toEqual([{ hosts: EGRESS.hosts, run: RUN }]);
    expect(trustCalls(env.container)).toHaveLength(1);

    await env.core.exec(input("true"));
    expect(lastCall(env.container).options?.env).toEqual({
      ...INSTALL_ENV,
      HOME: "/root",
    });
  });

  test("an empty list on a VM with nothing intercepted neither restarts nor intercepts", async () => {
    const env = setup();
    await env.core.exec(input("true"));

    await env.core.setEgress({ hosts: [], run: RUN });
    await env.core.setEgress({ hosts: [], run: OTHER_RUN });

    expect(env.container.destroyed).toEqual([]);
    expect(env.container.starts).toBe(1);
    expect(env.network.calls).toEqual([]);
    expect(trustCalls(env.container)).toEqual([]);
  });

  test("a restart re-applies the stored egress after the VM sleeps and starts again", async () => {
    const env = setup();
    await env.core.setEgress(EGRESS);
    await env.core.setEgress({ hosts: ["other.example.test"], run: OTHER_RUN });

    await env.core.sleepNow();
    await env.core.exec(input("true"));

    expect(env.container.starts).toBe(3);
    expect(env.network.calls.slice(1)).toEqual([
      { hosts: ["other.example.test"], run: OTHER_RUN },
      { hosts: ["other.example.test"], run: OTHER_RUN },
    ]);
  });

  test("on a sleeping VM a dropped host needs no restart, and the next start intercepts only the new hosts", async () => {
    const env = setup();
    await env.core.setEgress(EGRESS);
    await env.core.sleepNow();

    await env.core.setEgress({ hosts: ["other.example.test"], run: OTHER_RUN });

    expect(env.container.destroyed).toEqual(["idle"]);
    expect(env.network.calls).toEqual([
      { hosts: EGRESS.hosts, run: RUN },
      { hosts: ["other.example.test"], run: OTHER_RUN },
    ]);
  });

  test("the restart waits until no command is in flight, and calls that arrive meanwhile run after it", async () => {
    const env = setup();
    await env.core.setEgress(EGRESS);
    const running = deferred<number>();
    env.container.answer = (command) =>
      command.includes("long") ? running.promise : 0;
    const long = env.core.exec(input("long"));
    await settle();

    const change = env.core.setEgress({ hosts: [], run: OTHER_RUN });
    await settle();
    const later = env.core.exec(input("later"));
    await settle();

    expect(env.container.destroyed).toEqual([]);
    expect(
      env.container.calls.some((call) => call.command.includes("later"))
    ).toBe(false);

    running.resolve(0);
    await Promise.all([long, change, later]);

    expect(env.container.destroyed).toEqual(["egress changed"]);
    const order = env.container.calls.map((call) => call.command.join(" "));
    const startsAfter = order.lastIndexOf("true");
    const laterAt = order.findIndex((command) => command.includes("later"));
    expect(laterAt).toBeGreaterThan(startsAfter);
  });

  test("a command still running after the drain bound does not hold the restart back", async () => {
    const env = setup(true, 20);
    await env.core.setEgress(EGRESS);
    const running = deferred<number>();
    env.container.answer = (command) =>
      command.includes("long") ? running.promise : 0;
    const long = env.core.exec(input("long"));
    await settle();
    const warn = spyOn(console, "warn").mockImplementation(() => undefined);

    await env.core.setEgress({ hosts: [], run: OTHER_RUN });

    expect(env.container.destroyed).toEqual(["egress changed"]);
    expect(warn.mock.calls[0]?.join(" ")).toContain("still running");
    running.resolve(0);
    await long;
  });

  test("a failed snapshot before the restart rejects and leaves the VM up with its intercepts", async () => {
    const env = setup();
    await env.core.setEgress(EGRESS);
    env.backups.fail = new Error("bucket down");
    spyOn(console, "error").mockImplementation(() => undefined);

    await expect(
      env.core.setEgress({ hosts: ["other.example.test"], run: OTHER_RUN })
    ).rejects.toThrow("home folder");

    expect(env.container.destroyed).toEqual([]);
    expect(env.container.running).toBe(true);
    expect(env.network.calls).toEqual([{ hosts: EGRESS.hosts, run: RUN }]);
  });

  test("a warm VM from before this change, with egress stored but no record of the intercepts, restarts when a host is dropped", async () => {
    const env = setup();
    await env.core.setEgress(EGRESS);
    env.storage.delete("egress-applied");

    await env.core.setEgress({ hosts: [], run: OTHER_RUN });

    expect(env.container.destroyed).toEqual(["egress changed"]);
  });
});
