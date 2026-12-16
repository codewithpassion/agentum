#!/usr/bin/env bun
// The saved-state end-to-end flow (`browser/login-flow.ts`) on the Browser Run
// host, run on this computer. The Durable Object's logic is the real
// `createBrowserRunCore` with the real engine, and the saved state goes
// through the real encrypted `BrowserStateStore` (SQLite and in-memory
// objects, `browser-state-fixture.ts`). Only the native binding is local:
// `acquire` starts Playwright's pinned Chromium on a DevTools port,
// `connectSession` opens its WebSocket and `closeSession` stops it. The idle
// alarm runs on a fake clock moved past the 10-minute idle deadline.
//
// What this does not cover, and needs staging: the live Browser Run binding
// and Guardrails, the Durable Object runtime (eviction, real alarms), the
// gate and session services in front of the driver, and a Live View viewer.
// The run's claim on the state row is set directly, as the session service
// would. docs/reviews/tasks/BC.10.md has the staging steps.
//
// Test-only Chromium flags: --no-sandbox (no AppArmor profile on this host),
// --ignore-certificate-errors (self-signed fixture) and a host resolver rule
// that maps login.bc10.test to 127.0.0.1, because the service refuses
// loopback addresses by name.
//
// Run from the repo root: bun scripts/e2e/browser-run-local.ts
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { browserStates } from "@repo/db/schema/browser";
import { runs } from "@repo/db/schema/runs";
import type { BrowserRunPolicy } from "@repo/services/browser/ports";
import { env, file, type Subprocess, spawn, spawnSync } from "bun";
import { eq } from "drizzle-orm";
import { createBrowserRunCore } from "../../apps/web/src/server/browser/browser-run-core.ts";
import {
  createEngine,
  type DriverScope,
  type EngineCommand,
} from "../../packages/browser-engine/src/index.ts";
import { createBrowserStateStore } from "../../packages/services/src/browser/browser-state.ts";
import {
  input,
  fixture as stateFixture,
} from "../../packages/services/src/browser/browser-state-fixture.ts";
import { pinnedChromium } from "../probes/browser/lib/probe.ts";
import { startLoginFixture } from "./browser/login-fixture.ts";
import { runLoginFlow, type Step } from "./browser/login-flow.ts";

const HOST = "login.bc10.test";
const IDLE_MS = 10 * 60_000;
const LISTENING = /DevTools listening on (ws:\/\/\S+)/;
const work = mkdtempSync(join(tmpdir(), "bc-browser-run-"));
const binary = env.CHROMIUM_PATH ?? pinnedChromium().executable;

function certificate() {
  const key = join(work, "key.pem");
  const cert = join(work, "cert.pem");
  const made = spawnSync([
    "openssl",
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-days",
    "1",
    "-subj",
    `/CN=${HOST}`,
    "-addext",
    `subjectAltName=DNS:${HOST}`,
    "-keyout",
    key,
    "-out",
    cert,
  ]);
  if (!made.success) {
    throw new Error("openssl failed");
  }
  return { cert: file(cert).text(), key: file(key).text() };
}

async function devtools(child: Subprocess<"ignore", "ignore", "pipe">) {
  const decoder = new TextDecoder();
  let output = "";
  for await (const bytes of child.stderr) {
    output += decoder.decode(bytes, { stream: true });
    const match = LISTENING.exec(output);
    if (match?.[1]) {
      return match[1];
    }
  }
  throw new Error("Chromium exited before it listened");
}

// The local stand-in for `env.BROWSER`: one Chromium per session.
const sessions = new Map<
  string,
  {
    child: Subprocess<"ignore", "ignore", "pipe">;
    profile: string;
    url: string;
  }
>();
let acquired = 0;
let closed = 0;
const binding = {
  async acquire() {
    const profile = mkdtempSync(join(work, "profile-"));
    const child = spawn(
      [
        binary,
        "--headless=new",
        "--no-sandbox",
        "--ignore-certificate-errors",
        `--host-resolver-rules=MAP ${HOST} 127.0.0.1`,
        "--password-store=basic",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-background-networking",
        "--remote-debugging-port=0",
        `--user-data-dir=${profile}`,
        "about:blank",
      ],
      { stderr: "pipe", stdin: "ignore", stdout: "ignore" }
    );
    const sessionId = `local-${crypto.randomUUID()}`;
    sessions.set(sessionId, { child, profile, url: await devtools(child) });
    acquired += 1;
    return { sessionId };
  },
  async closeSession(sessionId: string) {
    const session = sessions.get(sessionId);
    sessions.delete(sessionId);
    if (session) {
      session.child.kill();
      await session.child.exited;
      rmSync(session.profile, { force: true, recursive: true });
      closed += 1;
    }
    return {};
  },
  async connectSession(sessionId: string) {
    const session = sessions.get(sessionId);
    if (!session) {
      throw new Error("No such session");
    }
    const socket = new WebSocket(session.url);
    await new Promise<void>((resolve, reject) => {
      socket.addEventListener("open", () => resolve());
      socket.addEventListener("error", () => reject(new Error("CDP failed")));
    });
    return socket;
  },
  getLiveView: () => Promise.reject(new Error("Live View is staging only")),
};

let skew = 0;
const clock = { now: () => Date.now() + skew };
let alarmAt: number | null = null;
const storage = new Map<string, unknown>();
const deps = stateFixture();
const states = createBrowserStateStore(deps);
const core = createBrowserRunCore({
  audit: () => Promise.resolve(),
  binding,
  clock,
  createEngine,
  deleteAlarm: () => {
    alarmAt = null;
    return Promise.resolve();
  },
  id: () => crypto.randomUUID(),
  loseSession: () => Promise.resolve(),
  setAlarm: (at) => {
    alarmAt = at;
    return Promise.resolve();
  },
  states: () => states,
  storage: {
    delete: async (name) => storage.delete(name),
    get: async <T>(name: string) => storage.get(name) as T | undefined,
    put: (name, value) => {
      storage.set(name, structuredClone(value));
      return Promise.resolve();
    },
  },
  waitsPending: () => Promise.resolve(false),
});

const row = await states.open(input);
const claim = (runId: string) =>
  deps.db
    .update(browserStates)
    .set({ claimRunId: runId })
    .where(eq(browserStates.id, row.id))
    .run();
let scope: DriverScope = {
  ...input,
  allowedOrigins: [],
  generation: row.generation,
  grantEpoch: 0,
  machineId: null,
  profileId: null,
  runId: "r",
  stateId: row.id,
};
const policy: BrowserRunPolicy = {
  allowedHosts: null,
  approvedOrigins: [],
  newDestinations: false,
  visitedOrigins: [],
};
const password = `pw-${crypto.randomUUID()}`;
const { cert, key } = certificate();
const site = startLoginFixture({
  cert: await cert,
  key: await key,
  password,
});
claim("r");

const runAlarms = async () => {
  while (alarmAt !== null && alarmAt <= clock.now()) {
    alarmAt = null;
    // biome-ignore lint/performance/noAwaitInLoops: alarms fire one at a time
    await core.alarm();
  }
};

let steps: Step[] = [];
try {
  const opened = await core.open(scope, policy);
  if ("code" in opened) {
    throw new Error(`open: ${opened.code}`);
  }
  steps = await runLoginFlow(
    {
      async call(command) {
        const result = await core.execute(scope, policy, {
          ...command,
          deadlineMs: clock.now() + 20_000,
          operationId: crypto.randomUUID(),
          scope: {
            backend: "browser_run",
            conversationId: scope.conversationId,
            generation: scope.generation,
            grantEpoch: 0,
            runId: scope.runId,
          },
        } as EngineCommand);
        return result.outcome;
      },
      async idle() {
        // The run ends, then nothing calls the browser past the idle deadline.
        await core.release(scope);
        deps.db
          .update(runs)
          .set({ status: "completed" })
          .where(eq(runs.id, "r"))
          .run();
        skew += IDLE_MS + 60_000;
        await runAlarms();
        if (sessions.size !== 0 || closed !== 1) {
          throw new Error(
            `idle alarm left ${sessions.size} sessions open, closed ${closed}`
          );
        }
        const current = await states.current(input);
        return `run released, idle alarm saved state version ${current?.currentVersion} and closed the session`;
      },
      async resume() {
        deps.db
          .insert(runs)
          .values({
            actorId: "u",
            actorKind: "user",
            agentId: "a",
            createdAt: new Date().toISOString(),
            id: "r2",
            inputText: "again",
            sessionId: "s",
            status: "running",
            workspaceId: input.workspaceId,
          })
          .run();
        claim("r2");
        scope = { ...scope, runId: "r2" };
        const reopened = await core.open(scope, policy);
        const { restore } = await core.capabilities(scope);
        if ("code" in reopened || restore !== "restored" || acquired !== 2) {
          throw new Error(
            `reopen ${JSON.stringify(reopened)}, restore ${restore}, sessions ${acquired}`
          );
        }
        return `new session acquired, restore ${restore}`;
      },
    },
    {
      base: `https://${HOST}:${site.port}`,
      fixture: site.state,
      secret: { allowedHosts: [HOST], name: "BC10_LOGIN", value: password },
    }
  );
} catch (error) {
  steps.push({ detail: String(error), name: "setup", status: "fail" });
} finally {
  await core.end(scope, "forgotten").catch(() => undefined);
  await Promise.all([...sessions.keys()].map(binding.closeSession));
  site.stop();
  rmSync(work, { force: true, recursive: true });
}
for (const { name, status, detail } of steps) {
  console.log(`${status.toUpperCase()} browser-run ${name}: ${detail}`);
}
process.exit(
  steps.length > 0 && steps.every((s) => s.status === "pass") ? 0 : 1
);
