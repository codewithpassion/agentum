#!/usr/bin/env bun
// B1 Browser Run probes, against the real Browser Run service.
//
//   bun scripts/probes/browser/browser-run.ts
//   bun scripts/probes/browser/browser-run.ts --deployed https://<probe worker URL>
//
// The first form runs browser-run-worker/ with `wrangler dev --remote` (no
// deploy) on the account in CLOUDFLARE_ACCOUNT_ID, read from the environment
// or apps/web/.env.local. It probes Guardrails on navigation, subresources and
// WebSockets, a popup paused before its first request, a `full` Live View
// ended by closeSession, per-origin IndexedDB export and restore, and a CDP
// connection left idle for 10 minutes inside one request. It takes about 11
// minutes.
//
// `wrangler dev --remote` cannot host Durable Objects, so the Durable Object
// hold across a break needs the Worker deployed:
//
//   cd scripts/probes/browser/browser-run-worker
//   CLOUDFLARE_ACCOUNT_ID=<id> ../../../../apps/web/node_modules/.bin/wrangler deploy
//   cd - && bun scripts/probes/browser/browser-run.ts --deployed https://agentum-bc0-browser-probe.<subdomain>.workers.dev
//   cd scripts/probes/browser/browser-run-worker
//   CLOUDFLARE_ACCOUNT_ID=<id> ../../../../apps/web/node_modules/.bin/wrangler delete
//
// A deployed copy serves only /hold/*: the other routes need the ALL_ROUTES
// var, which only `wrangler dev` here sets.
//
// The Live View link is a bearer credential: it is never printed or saved.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { file, sleep, spawn } from "bun";
import {
  errorText,
  freePort,
  REPO_ROOT,
  report,
  withTimeout,
  workDir,
} from "./lib/probe.ts";

const IDS = {
  guardrails: "browser-run-native-acquire-guardrails",
  hold: "browser-run-connect-session-held-10-min-idle",
  idb: "browser-run-per-origin-indexeddb-export-restore",
  liveView: "browser-run-live-view-full-close-session",
  popup: "browser-run-popup-paused-before-first-request",
  webSocket: "browser-run-guardrails-websocket",
} as const;
const WORKER_DIR = join(import.meta.dir, "browser-run-worker");
const WRANGLER = join(REPO_ROOT, "apps/web/node_modules/.bin/wrangler");
const IDLE_MS = 600_000;
const ACCOUNT_LINE = /^CLOUDFLARE_ACCOUNT_ID=(.+)$/m;
const TRAILING_SLASH = /\/$/;
const DEPLOY_STEPS =
  "deploy browser-run-worker with apps/web's wrangler, run this script with --deployed <url>, then delete the Worker (see the header of browser-run.ts)";

type Json = Record<string, unknown>;

function accountId(): string | undefined {
  if (process.env.CLOUDFLARE_ACCOUNT_ID) {
    return process.env.CLOUDFLARE_ACCOUNT_ID;
  }
  const envFile = join(REPO_ROOT, "apps/web/.env.local");
  if (!existsSync(envFile)) {
    return;
  }
  return ACCOUNT_LINE.exec(readFileSync(envFile, "utf8"))?.[1]?.trim();
}

async function call(base: string, path: string, body?: Json): Promise<Json> {
  const response = await fetch(`${base}${path}`, {
    body: body ? JSON.stringify(body) : undefined,
    method: path === "/limits" ? "GET" : "POST",
    // Bun cuts idle requests at 5 minutes unless told not to.
    timeout: false,
  } as RequestInit);
  const text = await response.text();
  try {
    return JSON.parse(text) as Json;
  } catch {
    return { error: `HTTP ${response.status}: ${text.slice(0, 200)}` };
  }
}

function unverifiedAll(reason: string): void {
  for (const id of Object.values(IDS)) {
    report({ evidence: {}, id, status: "unverified", summary: reason });
  }
}

function harnessFailed(id: string, result: Json): boolean {
  if (typeof result.error === "string") {
    report({
      evidence: result,
      id,
      status: "unverified",
      summary: `the probe Worker failed: ${result.error}`,
    });
    return true;
  }
  return false;
}

function judgeGuardrails(result: Json): void {
  if (harnessFailed(IDS.guardrails, result)) {
    report({
      evidence: {},
      id: IDS.webSocket,
      status: "unverified",
      summary: "Guardrails probe failed",
    });
    return;
  }
  const strict = result.strict as Json;
  const control = result.control as Json;
  const afterFetch = (strict.afterFetch ?? []) as string[];
  const navigationBlocked = String(strict.blockedPage).includes("guardrails");
  // Judged on the network log taken right after fetch(), before the blocked
  // navigation, so only the subresource can account for it.
  const subresourceBlocked = afterFetch.some((line) =>
    line.startsWith("403 https://example.org")
  );
  const ok = strict.allowed === "loaded" && navigationBlocked;
  report({
    evidence: result,
    id: IDS.guardrails,
    status: ok ? "pass" : "fail",
    summary: ok
      ? `acquire({ guardrails }) allows example.com and answers 403 for example.org (navigation${subresourceBlocked ? " and fetch() subresource" : ""})`
      : "the native acquire did not enforce Guardrails",
  });
  if (control.webSocket !== "open") {
    report({
      evidence: result,
      id: IDS.webSocket,
      status: "unverified",
      summary:
        "the control WebSocket to an allowed echo host did not open, so the test says nothing",
    });
    return;
  }
  const covered = strict.webSocket !== "open";
  report({
    evidence: { control: control.webSocket, strict: strict.webSocket },
    id: IDS.webSocket,
    status: covered ? "pass" : "fail",
    summary: covered
      ? "a WebSocket to a host outside Guardrails fails; the same WebSocket opens when the host is listed"
      : "a WebSocket to a host outside Guardrails still opened",
  });
}

function judgePopup(result: Json): void {
  if (harnessFailed(IDS.popup, result)) {
    return;
  }
  const target = result.targetFetch as Json;
  const browser = result.browserFetch as Json;
  const ok =
    target.waitingForDebugger === true && target.documentPaused === true;
  let browserLevel = "Fetch on the browser connection missed it too";
  if (browser.documentPausedBeforeResume === true) {
    browserLevel =
      "Fetch on the browser connection paused it while the popup was still held, so the request leaves before resume and only browser-level Fetch stops it";
  } else if (browser.documentPaused === true) {
    browserLevel =
      "Fetch on the browser connection paused it, but only after resume";
  }
  report({
    evidence: result,
    id: IDS.popup,
    status: ok ? "pass" : "fail",
    summary: ok
      ? "the popup is held at start and its document request reaches the engine's Fetch before it leaves"
      : `the popup is held at start (waitingForDebugger ${String(target.waitingForDebugger)}) but Fetch installed on the popup's own session missed its document request; ${browserLevel}`,
  });
}

function judgeIndexedDb(result: Json): void {
  if (harnessFailed(IDS.idb, result)) {
    return;
  }
  const restored = (result.restored ?? {}) as Json;
  const ok =
    typeof result.exportedToken === "string" &&
    restored.token === result.exportedToken &&
    restored.issuedTyped === true &&
    restored.bytesTyped === true &&
    restored.indexWorks === true &&
    restored.localStorage === "probe" &&
    String(restored.cookie).includes("sid=abc123");
  report({
    evidence: {
      ...result,
      exportedToken: result.exportedToken ? "<redacted>" : undefined,
    },
    id: IDS.idb,
    status: ok ? "pass" : "fail",
    summary: ok
      ? "an IndexedDB login (typed values, index, version) plus localStorage and cookie exported from one session restored into a new one per origin"
      : "the per-origin IndexedDB login did not survive export and restore",
  });
}

async function liveView(base: string): Promise<void> {
  const started = await call(base, "/liveview/start");
  if (harnessFailed(IDS.liveView, started)) {
    return;
  }
  const evidence: Json = { mode: started.mode };
  const viewerUrl = String(started.webSocketDebuggerUrl);
  evidence.frontendStatusBefore = (
    await fetch(String(started.devtoolsFrontendUrl))
  ).status;
  const viewer = new WebSocket(viewerUrl);
  const replies: string[] = [];
  let closedAt: number | undefined;
  viewer.addEventListener("message", (event) =>
    replies.push(String(event.data).slice(0, 80))
  );
  viewer.addEventListener("close", () => {
    closedAt = Date.now();
  });
  try {
    await withTimeout(
      new Promise((resolve, reject) => {
        viewer.addEventListener("open", resolve);
        viewer.addEventListener("error", () =>
          reject(new Error("viewer did not connect"))
        );
      }),
      15_000,
      "viewer connect"
    );
    viewer.send(JSON.stringify({ id: 1, method: "Target.getTargets" }));
    await sleep(3000);
    evidence.viewerAnsweredCdp = replies.some((reply) =>
      reply.startsWith('{"id":1,"result"')
    );
    const closeCalledAt = Date.now();
    evidence.closeSession = await call(base, "/liveview/close", {
      sessionId: started.sessionId,
    });
    for (let waited = 0; waited < 30 && closedAt === undefined; waited += 1) {
      // biome-ignore lint/performance/noAwaitInLoops: waiting for the viewer to drop
      await sleep(500);
    }
    evidence.viewerClosedAfterMs =
      closedAt === undefined ? null : closedAt - closeCalledAt;
  } catch (error) {
    evidence.error = errorText(error);
    await call(base, "/liveview/close", { sessionId: started.sessionId });
  } finally {
    viewer.close();
  }
  const ok =
    started.mode === "full" &&
    evidence.viewerAnsweredCdp === true &&
    typeof evidence.viewerClosedAfterMs === "number";
  report({
    evidence,
    id: IDS.liveView,
    status: ok ? "pass" : "fail",
    summary: ok
      ? `getLiveView({ mode: "full" }) gives a working viewer, and closeSession drops it ${evidence.viewerClosedAfterMs} ms later`
      : "the full-mode Live View viewer did not work or outlived closeSession",
  });
}

function judgeHoldInline(result: Json): void {
  if (harnessFailed(IDS.hold, result)) {
    return;
  }
  const held = result.held === true && Number(result.idleMs) >= IDLE_MS;
  report({
    evidence: { ...result, session: undefined },
    id: IDS.hold,
    status: held ? "unverified" : "fail",
    summary: held
      ? `Browser Run kept an idle CDP connection from connectSession open for ${Math.round(Number(result.idleMs) / 1000)} s and it still worked. Durable Object eviction during that idle is not tested: ${DEPLOY_STEPS}`
      : "Browser Run dropped an idle CDP connection before 10 minutes",
  });
}

async function deployedHold(base: string): Promise<void> {
  const start = await call(base, "/hold/start");
  if (harnessFailed(IDS.hold, start)) {
    return;
  }
  console.log(`holding for ${IDLE_MS / 60_000} minutes and 15 s`);
  await sleep(IDLE_MS + 15_000);
  const check = await call(base, "/hold/check");
  const ok = check.held === true;
  report({
    evidence: { check: { ...check, session: undefined }, start },
    id: IDS.hold,
    status: ok ? "pass" : "fail",
    summary: ok
      ? "a deployed Durable Object kept its connectSession connection across a 10-minute idle and used it"
      : `the Durable Object lost the connection during the idle: ${String(check.reason)}`,
  });
}

async function startWrangler(
  account: string
): Promise<{ base: string; stop: () => void }> {
  const port = await freePort();
  const inspector = await freePort();
  const log = join(workDir("browser-run"), "wrangler.log");
  const child = spawn(
    [
      WRANGLER,
      "dev",
      "--remote",
      "--ip",
      "127.0.0.1",
      "--port",
      String(port),
      "--inspector-port",
      String(inspector),
      "--var",
      "ALL_ROUTES:1",
    ],
    {
      cwd: WORKER_DIR,
      env: { ...process.env, CLOUDFLARE_ACCOUNT_ID: account },
      stderr: file(`${log}.err`),
      stdout: file(log),
    }
  );
  const base = `http://127.0.0.1:${port}`;
  for (let waited = 0; waited < 90; waited += 1) {
    // biome-ignore lint/performance/noAwaitInLoops: waiting for wrangler to be ready
    await sleep(1000);
    if (existsSync(log) && readFileSync(log, "utf8").includes("Ready on")) {
      return { base, stop: () => child.kill() };
    }
  }
  child.kill();
  throw new Error(`wrangler dev --remote did not start (see ${log})`);
}

async function main(): Promise<void> {
  const { values } = parseArgs({ options: { deployed: { type: "string" } } });
  if (values.deployed) {
    await deployedHold(values.deployed.replace(TRAILING_SLASH, ""));
    return;
  }
  const account = accountId();
  if (!account) {
    unverifiedAll(
      "no CLOUDFLARE_ACCOUNT_ID in the environment or apps/web/.env.local"
    );
    return;
  }
  const whoami = spawn([WRANGLER, "whoami"], {
    stderr: "pipe",
    stdout: "pipe",
  });
  if ((await whoami.exited) !== 0) {
    unverifiedAll("wrangler is not logged in (`bunx wrangler login`)");
    return;
  }
  const wrangler = await startWrangler(account);
  const limits = await call(wrangler.base, "/limits");
  console.log(`Browser Run limits: ${JSON.stringify(limits.limits)}`);
  try {
    const hold = call(wrangler.base, `/hold-inline?idleMs=${IDLE_MS}`);
    await sleep(5000);
    judgeGuardrails(await call(wrangler.base, "/guardrails"));
    judgePopup(await call(wrangler.base, "/popup"));
    judgeIndexedDb(await call(wrangler.base, "/idb"));
    await liveView(wrangler.base);
    console.log("waiting for the 10-minute idle hold");
    judgeHoldInline(await hold);
  } finally {
    wrangler.stop();
  }
}

try {
  await main();
} catch (error) {
  unverifiedAll(`the Browser Run probe harness failed: ${errorText(error)}`);
}
