// The VM's egress registry and the outbound attribution together: the props
// `VmCore` registers are the ones `SecretsOutbound` books requests by.
import { describe, expect, test } from "bun:test";
import {
  attributeRequest,
  EGRESS_TOKEN_HEADER,
  hashEgressToken,
  mintEgressToken,
} from "../secrets-outbound-run.ts";
import { createVmCore, type VmProcess } from "./vm-core.ts";
import type { VmEgressProps, VmEgressRun } from "./vm-port.ts";

const RUN_A: VmEgressRun = {
  agentId: "agent-1",
  runId: "run-a",
  workspaceId: "ws-1",
};
const RUN_B: VmEgressRun = { ...RUN_A, runId: "run-b" };
const HOST = "api.example.test";

const setup = () => {
  const map = new Map<string, unknown>();
  let running = false;
  let props: VmEgressProps | undefined;
  const process = (): VmProcess => ({
    exitCode: Promise.resolve(0),
    stderr: null,
    stdout: null,
  });
  const core = createVmCore({
    backups: {
      backup: (options) => Promise.resolve({ dir: options.dir, id: "snap" }),
      delete: () => Promise.resolve(),
      restore: () => Promise.resolve(),
    },
    container: {
      destroy: () => {
        running = false;
        return Promise.resolve();
      },
      exec: () => Promise.resolve(process()),
      get running() {
        return running;
      },
      setInactivityTimeout: () => Promise.resolve(),
      start: () => {
        running = true;
      },
    },
    deleteAlarm: () => Promise.resolve(),
    files: {
      mkdir: () => Promise.resolve(),
      readDirectory: () => Promise.resolve([]),
      readFile: () => Promise.resolve(new Response(new Uint8Array())),
      remove: () => Promise.resolve(),
      rename: () => Promise.resolve(),
      stat: () =>
        Promise.resolve({ modifiedAt: new Date(0), size: 0n, type: "file" }),
      writeFile: () => Promise.resolve(),
    },
    idleMs: 300_000,
    label: "vm",
    network: {
      intercept: (_hosts, next) => {
        props = structuredClone(next);
        return Promise.resolve();
      },
    },
    setAlarm: () => Promise.resolve(),
    sleep: () => Promise.resolve(),
    storage: {
      delete: (key) => Promise.resolve(map.delete(key)),
      get: <T>(key: string) => Promise.resolve(map.get(key) as T | undefined),
      put: <T>(key: string, value: T) => {
        map.set(key, value);
        return Promise.resolve();
      },
    },
  });
  /** Books a request the way `SecretsOutbound` does, with `live` as the agent's live runs. */
  const book = async (
    token?: string,
    live: string[] = [RUN_A.runId, RUN_B.runId]
  ) => {
    if (props === undefined) {
      throw new Error("nothing is intercepted");
    }
    const result = await attributeRequest(
      new Request(`https://${HOST}/`, {
        headers: token === undefined ? {} : { [EGRESS_TOKEN_HEADER]: token },
      }),
      { source: "vm", ...props },
      () => Promise.resolve(live)
    );
    return result.ok ? result.run.runId : result.status;
  };
  return { book, core };
};

describe("a VM shared by two runs", () => {
  test("each run's token books to that run, and an ended run's token is refused", async () => {
    const { book, core } = setup();
    const tokenA = mintEgressToken();
    const tokenB = mintEgressToken();
    await core.setEgress({
      hosts: [HOST],
      run: RUN_A,
      tokenHash: await hashEgressToken(tokenA),
    });
    await core.setEgress({
      hosts: [HOST],
      run: RUN_B,
      tokenHash: await hashEgressToken(tokenB),
    });

    expect(await book(tokenA)).toBe(RUN_A.runId);
    expect(await book(tokenB)).toBe(RUN_B.runId);
    expect(await book(mintEgressToken())).toBe(403);
    expect(await book()).toBe(403);

    // A ends: its row is no longer live, and its entry is released.
    const onlyB = [RUN_B.runId];
    expect(await book(tokenA, onlyB)).toBe(403);
    await core.releaseEgress(RUN_A.runId);

    expect(await book(tokenA, onlyB)).toBe(403);
    expect(await book(tokenB, onlyB)).toBe(RUN_B.runId);
    // B is now the only live run, so a request without a token is B's.
    expect(await book(undefined, onlyB)).toBe(RUN_B.runId);
  });

  test("a run that routes its egress again gets a new token, and the old one is refused", async () => {
    const { book, core } = setup();
    const first = mintEgressToken();
    const second = mintEgressToken();
    await core.setEgress({
      hosts: [HOST],
      run: RUN_A,
      tokenHash: await hashEgressToken(first),
    });
    await core.setEgress({
      hosts: [HOST],
      run: RUN_A,
      tokenHash: await hashEgressToken(second),
    });

    expect(await book(second, [RUN_A.runId])).toBe(RUN_A.runId);
    expect(await book(first, [RUN_A.runId])).toBe(403);
  });
});
