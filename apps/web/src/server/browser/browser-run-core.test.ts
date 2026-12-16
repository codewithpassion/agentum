import { describe, expect, test } from "bun:test";
import type {
  CdpTransport,
  DestinationKind,
  DriverScope,
  Engine,
  EngineCommand,
  EngineDeps,
  EngineResult,
  NavigationPolicy,
  SavedBrowserState,
} from "@repo/browser-engine";
import type {
  BrowserStateStore,
  SaveStateResult,
} from "@repo/services/browser/browser-state";
import type { BrowserRunPolicy } from "@repo/services/browser/ports";
import {
  type BrowserRunCoreDeps,
  createBrowserRunCore,
  HOLD_CAP_MS,
  IDLE_MS,
  isQuotaError,
  RUN_SAVE_MS,
} from "./browser-run-core.ts";
import type { CdpSocket } from "./cdp-websocket.ts";

type Row = NonNullable<Awaited<ReturnType<BrowserStateStore["current"]>>>;
const MINUTE = 60_000;
const START = 1_000_000;

const exported = { origins: [], trimmed: 0 } as unknown as SavedBrowserState;

/** A Browser Run socket that answers the CDP calls the core itself makes. */
function fakeSocket() {
  const listeners = new Map<string, ((event: { data: unknown }) => void)[]>();
  const sent: { method: string; sessionId?: string }[] = [];
  let cookies = "[]";
  const emit = (type: string, data?: unknown) => {
    for (const listener of listeners.get(type) ?? []) {
      listener({ data });
    }
  };
  const socket: CdpSocket = {
    addEventListener(
      type: string,
      listener: (event: { data: unknown }) => void
    ) {
      listeners.set(type, [...(listeners.get(type) ?? []), listener]);
    },
    close: () => emit("close"),
    send(data) {
      const message = JSON.parse(data);
      sent.push({ method: message.method, sessionId: message.sessionId });
      const result =
        message.method === "Storage.getCookies"
          ? { cookies: JSON.parse(cookies) }
          : {};
      queueMicrotask(() =>
        emit("message", JSON.stringify({ id: message.id, result }))
      );
    },
  };
  return {
    drop: () => emit("close"),
    event: (method: string, params: Record<string, unknown>) =>
      emit("message", JSON.stringify({ method, params })),
    pings: () => sent.filter((m) => m.method === "Browser.getVersion").length,
    sent,
    setCookies: (value: unknown[]) => {
      cookies = JSON.stringify(value);
    },
    socket,
  };
}

function setup(
  options: { storage?: Map<string, unknown>; waits?: boolean } = {}
) {
  let now = START;
  let alarmAt: number | null = null;
  const calls: string[] = [];
  const audits: Parameters<BrowserRunCoreDeps["audit"]>[0][] = [];
  const sockets: ReturnType<typeof fakeSocket>[] = [];
  let row = {
    agentId: "agent",
    claimRunId: "run-1",
    generation: 7,
    id: "state-1",
    workspaceId: "ws",
  } as unknown as Row;
  const engines: {
    deps: EngineDeps;
    engine: Engine & { live: boolean };
    transport: CdpTransport;
  }[] = [];
  const behaviour = {
    acquire: async (): Promise<{ sessionId: string }> => ({
      sessionId: `session-${sockets.length + 1}`,
    }),
    closeSession: async (_id: string): Promise<unknown> => ({}),
    execute: async (
      _command: EngineCommand,
      _navigation?: NavigationPolicy
    ): Promise<EngineResult> => ({
      newOrigins: [],
      outcome: { ok: true } as EngineResult["outcome"],
    }),
    exportState: async () => ({ bytes: 1, state: exported }),
    save: async (): Promise<SaveStateResult> => ({ saved: true, version: 1 }),
    waits: options.waits ?? false,
  };
  const storage = options.storage ?? new Map<string, unknown>();
  const record = (entry: string) => {
    calls.push(entry);
    return Promise.resolve();
  };
  const states: BrowserStateStore = {
    addOrigins: (id, origins) =>
      record(`addOrigins:${id}:${origins.join(",")}`),
    current: async () => row,
    degrade: () => record("degrade"),
    forget: async () => undefined,
    load: async () => ({ kind: "state", state: exported, version: 1 }),
    open: async () => row,
    origins: async () => ["https://seen.example"],
    rewrap: async () => undefined,
    rotate: async (r, input) => {
      await record(`rotate:${input?.loginUserId}`);
      row = { ...r, generation: 8 };
      return row;
    },
    save: async () => {
      calls.push("save");
      return await behaviour.save();
    },
    sweep: async () => ({ objects: 0, pendingVersions: 0, states: 0 }),
  };
  const deps: BrowserRunCoreDeps = {
    audit: (entry) => {
      audits.push(entry);
      return Promise.resolve();
    },
    binding: {
      acquire: async (input) => {
        calls.push(
          `acquire:${input.keepAlive}:${input.guardrails?.allowedDomains.join(",") ?? "any"}`
        );
        return await behaviour.acquire();
      },
      closeSession: async (id) => {
        calls.push(`close:${id}`);
        return await behaviour.closeSession(id);
      },
      connectSession: () => {
        const fake = fakeSocket();
        sockets.push(fake);
        return Promise.resolve(fake.socket);
      },
      getLiveView: async (id, input) => {
        await record(`liveView:${id}:${input.mode}`);
        return { devtoolsFrontendUrl: `https://live.example/${id}` };
      },
    },
    clock: { now: () => now },
    createEngine: (transport, engineDeps) => {
      const engine = {
        close: async () => undefined,
        controlled() {
          return engine.live;
        },
        dismissIdleDialogs: () => record("dismiss"),
        execute: (input: EngineCommand, navigation?: NavigationPolicy) =>
          behaviour.execute(input, navigation),
        exportState: async () => {
          calls.push("export");
          await transport.send("Storage.getCookies");
          return await behaviour.exportState();
        },
        live: true,
        restoreState: async () => {
          await record("restore");
          return { trimmed: 0 };
        },
        start: async () => undefined,
      };
      engines.push({ deps: engineDeps, engine, transport });
      return engine;
    },
    deleteAlarm: () => {
      alarmAt = null;
      return Promise.resolve();
    },
    id: () => crypto.randomUUID(),
    loseSession: () => record("loseSession"),
    setAlarm: (at) => {
      alarmAt = at;
      return Promise.resolve();
    },
    states: () => states,
    storage: {
      delete: async (name) => storage.delete(name),
      get: async <T>(name: string) => storage.get(name) as T | undefined,
      put: (name, entry) => {
        storage.set(name, structuredClone(entry));
        return Promise.resolve();
      },
    },
    waitsPending: async () => behaviour.waits,
  };
  const core = createBrowserRunCore(deps);
  return {
    get alarmAt() {
      return alarmAt;
    },
    audits,
    behaviour,
    calls,
    core,
    deps,
    engines,
    get now() {
      return now;
    },
    set now(value: number) {
      now = value;
    },
    /** Runs every alarm due up to `until`, then sets the clock there. */
    async runUntil(until: number) {
      while (alarmAt !== null && alarmAt <= until) {
        now = Math.max(now, alarmAt);
        alarmAt = null;
        // biome-ignore lint/performance/noAwaitInLoops: alarms run one at a time
        await core.alarm();
      }
      now = until;
    },
    sockets,
    storage,
  };
}

const scope: DriverScope = {
  agentId: "agent",
  allowedOrigins: [],
  backend: "browser_run",
  conversationId: "conv",
  generation: 7,
  grantEpoch: 0,
  location: "browser_run",
  machineId: null,
  mode: "private",
  profileId: null,
  runId: "run-1",
  stateId: "state-1",
  workspaceId: "ws",
} as DriverScope;
const policy: BrowserRunPolicy = {
  allowedHosts: null,
  approvedOrigins: [],
  newDestinations: true,
  visitedOrigins: [],
};
const key = { agentId: "agent", conversationId: "conv", workspaceId: "ws" };
const command = (
  tool: "browser_navigate" | "browser_click",
  extra: Partial<EngineCommand> = {}
) =>
  ({
    deadlineMs: START + MINUTE,
    input:
      tool === "browser_navigate"
        ? { tabId: "t", url: "https://new.example/page" }
        : { ref: "r" },
    operationId: "op",
    scope: {
      backend: "browser_run",
      conversationId: "conv",
      generation: 7,
      grantEpoch: 0,
      runId: "run-1",
    },
    tool,
    ...extra,
  }) as EngineCommand;
const count = (calls: string[], prefix: string) =>
  calls.filter((c) => c.startsWith(prefix)).length;

describe("open", () => {
  test("acquires with keep-alive and Guardrails, then resumes the live browser", async () => {
    const t = setup();
    const hosts = { ...policy, allowedHosts: ["example.com", "*.example.org"] };
    expect(await t.core.open(scope, hosts)).toEqual({ resumed: false });
    expect(t.calls).toContain("acquire:1200000:example.com,*.example.org");
    expect(t.calls).toContain("restore");
    expect(await t.core.open(scope, hosts)).toEqual({ resumed: true });
    expect(count(t.calls, "acquire")).toBe(1);
    // No URL or origin in clear in storage.
    expect(JSON.stringify([...t.storage.values()])).not.toContain("://");
  });

  test("an allowlist change ends the session and restores into a new one", async () => {
    const t = setup();
    await t.core.open(scope, policy);
    const opened = await t.core.open(scope, {
      ...policy,
      allowedHosts: ["example.com"],
    });
    expect(opened).toEqual({ resumed: false });
    expect(t.calls).toContain("close:session-1");
    expect(count(t.calls, "acquire")).toBe(2);
    expect(t.calls).not.toContain("loseSession");
  });

  test("a quota error on acquire answers busy", async () => {
    const t = setup();
    t.behaviour.acquire = () =>
      Promise.reject(new Error("Rate limit exceeded: 429"));
    expect(await t.core.open(scope, policy)).toMatchObject({ code: "busy" });
    expect(isQuotaError(new Error("socket hang up"))).toBe(false);
    expect(isQuotaError({ status: 429 })).toBe(true);
  });

  test("eviction: a fresh instance closes the stored session and restores into a new one", async () => {
    const storage = new Map<string, unknown>();
    const first = setup({ storage });
    await first.core.open(scope, policy);
    const second = setup({ storage });
    expect(await second.core.open(scope, policy)).toEqual({ resumed: false });
    expect(second.calls).toContain("close:session-1");
    expect(second.calls).toContain("degrade");
    expect(count(second.calls, "acquire")).toBe(1);
    expect(second.calls).toContain("restore");
  });

  test("lapsed control restores and voids pending waits", async () => {
    const t = setup({ waits: true });
    await t.core.open(scope, policy);
    t.engines[0]?.deps.onUncontrolled?.();
    expect(await t.core.open(scope, policy)).toEqual({ resumed: false });
    expect(t.calls).toContain("close:session-1");
    expect(t.calls).toContain("loseSession");
  });
});

describe("execute", () => {
  test("fences a stale generation or another run", async () => {
    const t = setup();
    await t.core.open(scope, policy);
    const stale = await t.core.execute(
      { ...scope, generation: 6 },
      policy,
      command("browser_click")
    );
    expect(stale.outcome).toMatchObject({ code: "session_lost" });
    const other = await t.core.execute(scope, policy, {
      ...command("browser_click"),
      scope: { ...command("browser_click").scope, runId: "run-2" },
    });
    expect(other.outcome).toMatchObject({ code: "session_lost" });
  });

  test("an exception or a socket drop mid-command answers outcome_unknown", async () => {
    const t = setup();
    await t.core.open(scope, policy);
    t.behaviour.execute = () => Promise.reject(new Error("boom"));
    expect(
      (await t.core.execute(scope, policy, command("browser_click"))).outcome
    ).toMatchObject({ code: "outcome_unknown" });
    t.behaviour.execute = () => {
      t.sockets[0]?.drop();
      return Promise.resolve({
        newOrigins: [],
        outcome: { code: "timeout", message: "x", ok: false },
      });
    };
    expect(
      (await t.core.execute(scope, policy, command("browser_click"))).outcome
    ).toMatchObject({ code: "outcome_unknown" });
  });

  test("saves after navigate", async () => {
    const t = setup();
    await t.core.open(scope, policy);
    await t.core.execute(scope, policy, command("browser_navigate"));
    expect(count(t.calls, "save")).toBe(1);
  });

  test("destination policy", async () => {
    const t = setup();
    const restricted = {
      ...policy,
      allowedHosts: ["*.example.com", "seen.example"],
      approvedOrigins: ["https://ok.example.com"],
    };
    await t.core.open(scope, restricted);
    const destination = (
      origin: string,
      kind: DestinationKind = "navigation"
    ) => t.engines[0]?.deps.destination(origin, kind);
    expect(destination("https://seen.example")).toBe("allow");
    expect(destination("https://ok.example.com")).toBe("approval");
    expect(destination("https://new.example.com")).toBe("approval");
    expect(destination("https://new.example.com", "subresource")).toBe("allow");
    expect(destination("https://other.test")).toBe("deny");
    expect(destination("https://example.com")).toBe("deny");
    expect(destination("http://127.0.0.1")).toBe("deny");
    expect(destination("file://x")).toBe("deny");
    let during: string | undefined;
    t.behaviour.execute = () => {
      during = destination("https://new.example.com");
      return Promise.resolve({
        newOrigins: ["https://new.example.com"],
        outcome: { ok: true } as EngineResult["outcome"],
      });
    };
    await t.core.execute(scope, restricted, {
      ...command("browser_navigate"),
      input: { tabId: "t", url: "https://new.example.com/x" },
      navigationAuthorized: true,
    } as EngineCommand);
    expect(during).toBe("allow");
    // Reported as visited, so it stays allowed.
    expect(destination("https://new.example.com")).toBe("allow");
  });

  test("enables DOMStorage on page sessions before they resume", async () => {
    const t = setup();
    await t.core.open(scope, policy);
    const [socket] = t.sockets;
    socket?.event("Target.attachedToTarget", {
      sessionId: "page-1",
      targetInfo: { type: "page" },
    });
    await t.engines[0]?.transport.send(
      "Runtime.runIfWaitingForDebugger",
      {},
      "page-1"
    );
    const methods = socket?.sent
      .filter((m) => m.sessionId === "page-1")
      .map((m) => m.method);
    expect(methods).toEqual([
      "DOMStorage.enable",
      "Runtime.runIfWaitingForDebugger",
    ]);
  });
});

describe("alarm", () => {
  test("idle close at last call plus 10 minutes", async () => {
    const t = setup();
    await t.core.open(scope, policy);
    await t.runUntil(START + IDLE_MS - 1);
    expect(count(t.calls, "close")).toBe(0);
    await t.runUntil(START + IDLE_MS);
    expect(t.calls).toContain("dismiss");
    expect(count(t.calls, "save")).toBeGreaterThanOrEqual(1);
    expect(t.calls.indexOf("close:session-1")).toBeGreaterThan(
      t.calls.lastIndexOf("save")
    );
    expect(t.calls).not.toContain("loseSession");
    expect(t.alarmAt).toBeNull();
  });

  test("heartbeat keeps control past 15 minutes while a wait is pending, closes at the cap", async () => {
    const t = setup({ waits: true });
    await t.core.open(scope, policy);
    await t.core.release(scope);
    await t.runUntil(START + 16 * MINUTE);
    expect(t.sockets[0]?.pings()).toBeGreaterThanOrEqual(15);
    expect(count(t.calls, "close")).toBe(0);
    await t.runUntil(START + HOLD_CAP_MS);
    expect(t.calls).toContain("close:session-1");
    expect(t.calls).toContain("loseSession");
  });

  test("a fresh instance with a stored session closes the orphan and degrades", async () => {
    const storage = new Map<string, unknown>();
    await setup({ storage }).core.open(scope, policy);
    const second = setup({ storage, waits: true });
    await second.core.alarm();
    expect(second.calls).toEqual(["degrade", "close:session-1", "loseSession"]);
  });

  test("release saves in the alarm and drops the run claim", async () => {
    const t = setup();
    await t.core.open(scope, policy);
    await t.core.release(scope);
    expect(t.alarmAt).toBe(t.now);
    await t.runUntil(t.now);
    expect(count(t.calls, "save")).toBe(1);
    // No run: no 2-minute save while nothing changed.
    await t.runUntil(START + RUN_SAVE_MS + 30_000);
    expect(count(t.calls, "save")).toBe(1);
  });

  test("saves every 2 minutes during a run whatever changed", async () => {
    const t = setup();
    await t.core.open(scope, policy);
    // The first beat sets the cookie baseline (nothing exported yet) and saves.
    await t.runUntil(START + 30_000);
    expect(count(t.calls, "save")).toBe(1);
    await t.runUntil(START + 30_000 + RUN_SAVE_MS - 1);
    expect(count(t.calls, "save")).toBe(1);
    await t.runUntil(START + 30_000 + RUN_SAVE_MS);
    expect(count(t.calls, "save")).toBe(2);
  });

  test("calls more often than the beat never starve the heartbeat or the run save", async () => {
    const t = setup();
    await t.core.open(scope, policy);
    for (let at = START; at <= START + 4 * MINUTE; at += 20_000) {
      // biome-ignore lint/performance/noAwaitInLoops: fake time runs in order
      await t.runUntil(at);
      await t.core.execute(scope, policy, command("browser_click"));
    }
    expect(t.sockets[0]?.pings()).toBeGreaterThanOrEqual(4);
    expect(count(t.calls, "save")).toBeGreaterThanOrEqual(2);
  });

  test("a failed save keeps the change dirty, so the next beat saves again", async () => {
    const t = setup();
    await t.core.open(scope, policy);
    await t.core.release(scope);
    await t.runUntil(t.now);
    expect(count(t.calls, "save")).toBe(1);
    t.sockets[0]?.setCookies([{ name: "sid" }]);
    t.behaviour.save = async () => ({ reason: "failed", saved: false });
    await t.runUntil(START + 30_000);
    expect(count(t.calls, "save")).toBe(2);
    t.behaviour.save = async () => ({ saved: true, version: 2 });
    await t.runUntil(START + 3 * MINUTE);
    expect(count(t.calls, "save")).toBe(3);
    // Saved now: nothing changed, so no more saves.
    await t.runUntil(START + 6 * MINUTE);
    expect(count(t.calls, "save")).toBe(3);
  });

  test("a cookie change triggers the 30-second dirty save", async () => {
    const t = setup();
    await t.core.open(scope, policy);
    await t.core.release(scope);
    await t.runUntil(t.now);
    t.sockets[0]?.setCookies([{ name: "sid" }]);
    await t.runUntil(START + 2 * MINUTE);
    expect(count(t.calls, "save")).toBe(2);
  });
});

describe("crash at each save step", () => {
  test("export throws: degrade, keep the checkpoint, close once", async () => {
    const t = setup();
    await t.core.open(scope, policy);
    t.behaviour.exportState = () => Promise.reject(new Error("export"));
    await t.runUntil(START + IDLE_MS);
    expect(t.calls).toContain("degrade");
    expect(t.calls).not.toContain("save");
    expect(t.audits.map((a) => a.reason)).toContain("restored");
    expect(t.audits.map((a) => a.reason)).toContain("save_failed");
    expect(JSON.stringify(t.audits)).not.toContain("export");
    expect(count(t.calls, "close")).toBe(1);
  });

  test("save throws: degrade, close once", async () => {
    const t = setup();
    await t.core.open(scope, policy);
    t.behaviour.save = () => Promise.reject(new Error("d1"));
    await t.runUntil(START + IDLE_MS);
    expect(t.calls).toContain("degrade");
    expect(count(t.calls, "close")).toBe(1);
  });

  test("closeSession throws: session cleared, never closed twice", async () => {
    const t = setup();
    await t.core.open(scope, policy);
    t.behaviour.closeSession = () => Promise.reject(new Error("close"));
    await t.runUntil(START + IDLE_MS);
    await t.core.alarm();
    await t.runUntil(START + HOLD_CAP_MS * 2);
    expect(count(t.calls, "close")).toBe(1);
    expect(JSON.stringify(t.storage.get("browser-run"))).toContain(
      '"sessionId":null'
    );
  });
});

describe("takeover", () => {
  test("claim, claimant-only Live View, hand back closes and rotates", async () => {
    const t = setup();
    await t.core.open(scope, policy);
    expect(await t.core.claim(scope, policy, "user-a")).toEqual({ ok: true });
    expect(await t.core.claim(scope, policy, "user-b")).toMatchObject({
      code: "busy",
    });
    // The same member again (page reload): ok, same session.
    expect(await t.core.claim(scope, policy, "user-a")).toEqual({ ok: true });
    expect(count(t.calls, "acquire")).toBe(1);
    expect(await t.core.claimant(key)).toBe("user-a");
    expect(
      (await t.core.execute(scope, policy, command("browser_click"))).outcome
    ).toMatchObject({ code: "busy" });
    expect(await t.core.open(scope, policy)).toMatchObject({ code: "busy" });
    expect(await t.core.liveView(key, "user-b")).toMatchObject({
      code: "denied",
    });
    const view = await t.core.liveView(key, "user-a");
    expect(view).toMatchObject({ url: "https://live.example/session-1" });
    expect(t.calls).toContain("liveView:session-1:full");
    // The member's SSO hop skips the new-destination rule but not the private check.
    expect(
      t.engines[0]?.deps.destination("https://sso.example", "redirect")
    ).toBe("allow");
    expect(
      t.engines[0]?.deps.destination("http://localhost", "navigation")
    ).toBe("deny");
    expect(await t.core.handBack(key)).toEqual({ claimant: "user-a" });
    // Marked only: the alarm, due now, does the work.
    expect(t.alarmAt).toBe(t.now);
    expect(t.calls).not.toContain("save");
    expect(t.calls).not.toContain("close:session-1");
    expect(await t.core.claimant(key)).toBeNull();
    expect(await t.core.open(scope, policy)).toMatchObject({ code: "busy" });
    await t.runUntil(t.now);
    expect(t.calls).toContain("save");
    expect(t.calls).toContain("addOrigins:state-1:https://sso.example");
    expect(t.calls).toContain("close:session-1");
    expect(t.calls).toContain("rotate:user-a");
    expect(await t.core.handBack(key)).toEqual({ claimant: null });
    expect(count(t.calls, "rotate")).toBe(1);
    expect(await t.core.claimant(key)).toBeNull();
  });

  test("a claim at the 30-minute cap hands back and voids the waits", async () => {
    const t = setup({ waits: true });
    await t.core.open(scope, policy);
    // Time waiting for a member is part of the same 30-minute cap.
    await t.runUntil(START + 12 * MINUTE);
    await t.core.claim(scope, policy, "user-a");
    await t.runUntil(START + 20 * MINUTE);
    // A re-claim after a page reload does not extend the cap.
    await t.core.claim(scope, policy, "user-a");
    await t.runUntil(START + HOLD_CAP_MS);
    expect(t.calls).toContain("rotate:user-a");
    expect(t.calls).toContain("loseSession");
    expect(await t.core.claimant(key)).toBeNull();
  });
});

test("capabilities include targeted secrets and remote uploads", async () => {
  const { operations } = await setup().core.capabilities(scope);
  expect(operations).toContain("browser_navigate");
  expect(operations).toContain("browser_fill_secret");
  expect(operations).toContain("browser_upload");
});

test("end closes the session and deletes storage", async () => {
  const t = setup();
  await t.core.open(scope, policy);
  await t.core.end(scope, "forget" as never);
  expect(t.calls).toContain("close:session-1");
  expect(t.storage.size).toBe(0);
  expect(t.alarmAt).toBeNull();
  expect((await t.core.capabilities(scope)).enforcement).toBe("enforced");
});

test("a command's late-discovery approvals go to the engine, which spends them per navigation", async () => {
  const t = setup();
  await t.core.open(scope, policy);
  let given: NavigationPolicy | undefined;
  t.behaviour.execute = (_cmd, navigation) => {
    given = navigation;
    return Promise.resolve({
      newOrigins: [],
      outcome: { ok: true } as EngineResult["outcome"],
    });
  };
  await t.core.execute(
    scope,
    { ...policy, approvedOrigins: ["https://late.example"] },
    command("browser_click")
  );
  expect(given).toEqual({
    approvedOrigins: ["https://late.example"],
    newDestinations: false,
    visitedOrigins: [],
  });
  // The host itself keeps answering approval, so a second navigation needs the engine's say.
  expect(
    t.engines[0]?.deps.destination("https://late.example", "navigation")
  ).toBe("approval");
});

test("parallel commands and opens cannot borrow or overwrite navigation permissions", async () => {
  const t = setup();
  await t.core.open(scope, policy);
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const decisions: string[] = [];
  const destination = () =>
    t.engines[0]?.deps.destination("https://new.example", "navigation");
  t.behaviour.execute = async (cmd) => {
    if (cmd.tool === "browser_navigate") {
      entered.resolve();
      await resume.promise;
    }
    decisions.push(String(destination()));
    return { newOrigins: [], outcome: { ok: true } as EngineResult["outcome"] };
  };
  const first = t.core.execute(
    scope,
    { ...policy, approvedOrigins: ["https://new.example"] },
    command("browser_navigate", { navigationAuthorized: true })
  );
  await entered.promise;
  const opening = t.core.open(scope, policy);
  const second = t.core.execute(scope, policy, command("browser_click"));
  await Promise.resolve();
  resume.resolve();
  await Promise.all([opening, first, second]);
  expect(decisions).toEqual(["allow", "approval"]);
  expect(destination()).toBe("approval");
});

test("a stale open or end cannot evict the current generation, and release fences commands", async () => {
  const t = setup();
  await t.core.open(scope, policy);
  const stale = { ...scope, generation: 6 };
  expect(await t.core.open(stale, policy)).toMatchObject({
    code: "session_lost",
  });
  await t.core.end(stale, "forgotten");
  expect(count(t.calls, "close")).toBe(0);
  await t.core.release(scope);
  expect(
    (await t.core.execute(scope, policy, command("browser_click"))).outcome
  ).toMatchObject({ code: "session_lost" });
});

test("failed run-end saves retry after 30 seconds even with unchanged cookies", async () => {
  const t = setup();
  await t.core.open(scope, policy);
  await t.runUntil(START + 30_000);
  t.behaviour.save = async () => ({ reason: "failed", saved: false });
  await t.core.release(scope);
  await t.runUntil(t.now);
  t.behaviour.save = async () => ({ saved: true, version: 2 });
  await t.runUntil(t.now + 30_000);
  expect(count(t.calls, "save")).toBe(3);
});

test("a failed Live View close keeps agent calls blocked until retry", async () => {
  const t = setup();
  await t.core.claim(scope, policy, "user-a");
  t.behaviour.closeSession = () => Promise.reject(new Error("binding"));
  await t.core.handBack(key);
  await t.runUntil(START);
  expect(await t.core.open(scope, policy)).toMatchObject({ code: "busy" });
  expect(t.calls).not.toContain("rotate:user-a");
  t.behaviour.closeSession = () => Promise.resolve({});
  await t.runUntil(START + MINUTE);
  expect(count(t.calls, "close")).toBe(2);
  expect(t.calls).toContain("rotate:user-a");
});

test("a heartbeat recovers a missed owner notice after the claim was cleared", async () => {
  const t = setup();
  await t.core.open(scope, policy);
  const store = t.deps.states();
  const row = await store.current(scope);
  if (!row) {
    throw new Error("missing state");
  }
  store.current = () => Promise.resolve({ ...row, claimRunId: null });
  await t.runUntil(START + 4 * MINUTE);
  expect(count(t.calls, "save")).toBe(1);
  expect(t.storage.get("browser-run")).toMatchObject({ runId: null });
});

test("a dialog bypasses a full queue without changing the running policy", async () => {
  const t = setup();
  await t.core.open(scope, policy);
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  t.behaviour.execute = async (cmd) => {
    if (cmd.tool === "browser_navigate") {
      entered.resolve();
      await resume.promise;
    }
    if (cmd.tool === "browser_dialog") {
      resume.resolve();
    }
    return { newOrigins: [], outcome: { ok: true } as EngineResult["outcome"] };
  };
  const first = t.core.execute(
    scope,
    policy,
    command("browser_navigate", { navigationAuthorized: true })
  );
  await entered.promise;
  const pending = Array.from({ length: 8 }, () =>
    t.core.execute(scope, policy, command("browser_click"))
  );
  expect(
    (await t.core.execute(scope, policy, command("browser_click"))).outcome
  ).toMatchObject({ code: "busy" });
  expect(await t.core.open(scope, policy)).toEqual({ resumed: true });
  const dialog = await t.core.execute(scope, policy, {
    ...command("browser_click"),
    input: { action: "inspect" },
    tool: "browser_dialog",
  } as EngineCommand);
  expect(dialog.outcome.ok).toBe(true);
  await Promise.all([first, ...pending]);
  expect(
    t.engines[0]?.deps.destination("https://new.example", "navigation")
  ).toBe("approval");
});

test("the cookie poll runs at 30 seconds and the heartbeat pings at 60", async () => {
  const t = setup();
  await t.core.open(scope, policy);
  await t.runUntil(START + MINUTE - 1);
  expect(t.sockets[0]?.pings()).toBe(0);
  await t.runUntil(START + MINUTE);
  expect(t.sockets[0]?.pings()).toBe(1);
});
