#!/usr/bin/env bun
// The shared tab check (BC.8), end to end on this computer. It drives the
// real extension in Chrome for Testing, the real `agentum` daemon and the
// real `agentum native-host` that Chrome starts. Only the Agentum server is
// fake: this script answers the enrolment POST and plays the machine relay
// WebSocket (`/api/machines/computer`), sending the ops the Worker would send
// (browser_grant, browser_open, browser_command) and reading the daemon's
// browser_event frames.
//
// It downloads nothing. It uses the Playwright-pinned Chrome for Testing
// already in ~/.cache/ms-playwright (`bunx playwright install chromium` in
// apps/web if it is missing), builds apps/browser-extension and
// apps/agentum (cargo, debug) in place, and needs OpenSSL and Xvfb. Everything it writes
// goes under --work (default below): a throwaway Chrome profile, the
// unpacked extension, the instance's config and state dirs, and logs. It
// never touches your own Chrome profile or ~/.config/agentum, because it
// sets AGENTUM_CONFIG_DIR, AGENTUM_STATE_DIR and AGENTUM_NATIVE_HOSTS_DIR.
// It stops only the processes it started, by PID.
//
// Run from the repo root:
//   bun scripts/e2e/browser-extension.ts [--work <dir>]
import { createHash, X509Certificate } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { ClientOpRequestSchema } from "@repo/protocol/computer";
import {
  file,
  type ServerWebSocket,
  type Subprocess,
  serve,
  sleep,
  spawn,
} from "bun";
import {
  type Call,
  tools,
  fixture as toolsPage,
} from "../../packages/browser-engine/conformance/tools.test.ts";
import type { EngineResult } from "../../packages/browser-engine/src/index.ts";
import {
  Cdp,
  openWebSocket,
  webSocketTransport,
} from "../probes/browser/lib/cdp.ts";
import { pinnedChromium } from "../probes/browser/lib/probe.ts";

const REPO = resolve(import.meta.dir, "../..");
const EXTENSION_ID = "gjioimfkmckplcahlbjoapdpjjehbllb";
const INSTANCE = "e2e-shared-tab";
const CREDENTIAL = "ag_mach_e2esharedtab";
const ENROL_CODE = "ag_enr_e2esharedtab";
const CONVERSATION = "conv-e2e";
const PROFILE_ID = "shared-e2e";
const RUN = "run-e2e";
const SESSION_COOKIE = /(?:^|;\s*)e2e_session=([a-z]+)/;
const PAIR_CODE = /Pairing code: (\S+)/;

const { values: args } = parseArgs({
  options: {
    work: {
      default: "/home/roboto/devel/harbourmaster-wt/tmp/BC/BC.8/e2e",
      type: "string",
    },
  },
});
const WORK = resolve(args.work);
const dirs = {
  config: join(WORK, "config"),
  ext: join(WORK, "ext"),
  logs: join(WORK, "logs"),
  profile: join(WORK, "profile"),
  state: join(WORK, "state"),
};
const hostsDir = join(dirs.profile, "NativeMessagingHosts");
const agentumBin = join(REPO, "apps/agentum/target/debug/agentum");

type Json = Record<string, unknown>;
const say = (...parts: unknown[]) =>
  console.log(new Date().toISOString().slice(11, 23), ...parts);
const results: { detail: string; name: string; status: string }[] = [];
function record(name: string, status: string, detail: string) {
  results.push({ detail, name, status });
  console.log(`${status} ${name}${detail ? `: ${detail}` : ""}`);
}
function check(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(message);
  }
}
async function waitFor<T>(
  what: string,
  probe: () => T | undefined | Promise<T | undefined>,
  ms = 15_000
): Promise<T> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    // biome-ignore lint/performance/noAwaitInLoops: polling until it holds
    const value = await probe();
    if (value !== undefined) {
      return value;
    }
    await sleep(150);
  }
  throw new Error(`timed out waiting for ${what}`);
}

// ---- Fixture site: the person's signed-in site, and a second origin ----
// fill_secret requires HTTPS. Trust only this temporary key in the test profile.
const pem = globalThis.Bun.spawnSync([
  "openssl",
  "req",
  "-x509",
  "-newkey",
  "rsa:2048",
  "-nodes",
  "-subj",
  "/CN=127.0.0.1",
  "-keyout",
  "/dev/stdout",
  "-out",
  "/dev/stdout",
]).stdout.toString();
const pin = createHash("sha256")
  .update(
    new X509Certificate(pem).publicKey.export({ format: "der", type: "spki" })
  )
  .digest("base64");
let submittedDigest = "";
let destinationHits = 0;
const destination = serve({
  fetch() {
    destinationHits += 1;
    return new Response("destination");
  },
  hostname: "127.0.0.1",
  port: 0,
});
const DESTINATION = `http://127.0.0.1:${destination.port}`;
const fixture = serve({
  async fetch(request) {
    const url = new URL(request.url);
    const html = (body: string, headers: Record<string, string> = {}) =>
      new Response(`<!doctype html>${body}`, {
        headers: { "content-type": "text/html", ...headers },
      });
    if (url.pathname === "/redirect") {
      return Response.redirect(DESTINATION);
    }
    if (url.pathname === "/tools") {
      return html(toolsPage);
    }
    if (url.pathname === "/download") {
      return new Response("file", {
        headers: { "Content-Disposition": "attachment" },
      });
    }
    if (url.pathname === "/submit" && request.method === "POST") {
      const part = (await request.formData()).get("file");
      if (part instanceof Blob) {
        submittedDigest = createHash("sha256")
          .update(new Uint8Array(await part.arrayBuffer()))
          .digest("hex");
      }
    }
    if (url.pathname === "/login") {
      return new Response(null, {
        headers: {
          location: "/",
          "set-cookie": "e2e_session=alice; Path=/; HttpOnly; SameSite=Lax",
        },
        status: 302,
      });
    }
    if (url.pathname === "/popup-page") {
      return html("<title>Popup</title><p>popup page</p>");
    }
    const user = SESSION_COOKIE.exec(request.headers.get("cookie") ?? "")?.[1];
    return html(
      `<title>Fixture</title><h1>${user ? `Signed in as ${user}` : "Signed out"}</h1>` +
        `<button id="popup" onclick="window.open('/popup-page','p','width=300,height=300')">Open popup</button>`
    );
  },
  hostname: "127.0.0.1",
  port: 0,
  tls: { cert: pem, key: pem },
});
const SITE = `https://127.0.0.1:${fixture.port}`;
const OTHER_SITE = `https://localhost:${fixture.port}`;

// ---- Fake Agentum server: enrolment and the computer relay socket ----
const fromDaemon: Json[] = [];
const replies = new Map<string, (reply: Json) => void>();
let relaySocket: ServerWebSocket<undefined> | undefined;
let requestCount = 0;
const relay = serve({
  async fetch(request, server) {
    const url = new URL(request.url);
    if (url.pathname === "/api/machines/enroll" && request.method === "POST") {
      const body = (await request.json()) as Json;
      if (body.code !== ENROL_CODE) {
        return new Response("bad code", { status: 403 });
      }
      return Response.json({
        credential: CREDENTIAL,
        machineId: "mach-e2e",
        machineName: "e2e",
        roles: ["computer"],
      });
    }
    if (
      url.pathname === "/api/machines/computer" &&
      request.headers.get("authorization") === `Bearer ${CREDENTIAL}` &&
      server.upgrade(request)
    ) {
      return;
    }
    return new Response("not found", { status: 404 });
  },
  hostname: "127.0.0.1",
  port: 0,
  websocket: {
    close() {
      relaySocket = undefined;
    },
    message(socket, raw) {
      const text = String(raw);
      if (text === "ping") {
        socket.send("pong");
        return;
      }
      const frame = JSON.parse(text) as Json;
      fromDaemon.push(frame);
      const id = typeof frame.id === "string" ? frame.id : "";
      replies.get(id)?.(frame);
      replies.delete(id);
    },
    open(socket) {
      relaySocket = socket;
    },
  },
});
const SERVER = `http://127.0.0.1:${relay.port}`;

/** Sends one op the way the Worker does, and returns the daemon's reply. */
async function op(
  name: string,
  epoch: number,
  payload: Json,
  operationId?: string,
  ms = 30_000
): Promise<Json> {
  const socket = await waitFor("relay socket", () => relaySocket);
  requestCount += 1;
  const id = `req-${requestCount}`;
  const answer = new Promise<Json>((resolveReply, reject) => {
    replies.set(id, resolveReply);
    setTimeout(() => reject(new Error(`${name} got no reply`)), ms + 5000);
  });
  const frame = ClientOpRequestSchema.parse({
    conversation_id: CONVERSATION,
    deadline_ms: Date.now() + ms,
    generation: 1,
    grant_epoch: epoch,
    op: name,
    operation_id: operationId ?? `op-${requestCount}`,
    payload,
    profile_id: PROFILE_ID,
    run_id: RUN,
  });
  socket.send(JSON.stringify({ ...frame, id }));
  return await answer;
}
function offer(epoch: number, requestId: string, code: string, ready: boolean) {
  return op("browser_grant", epoch, {
    allowed_origins: [],
    expires_ms: Date.now() + 600_000,
    pairing_code: code,
    ready,
    reason: "e2e check",
    request_id: requestId,
  });
}
async function command(epoch: number, tool: string, input: Json = {}) {
  const reply = await op("browser_command", epoch, {
    input,
    intent_id: null,
    tool,
  });
  return reply;
}
function outcomeOf(reply: Json): Json {
  const result = reply.result as Json | undefined;
  check(result, `expected a result, got ${JSON.stringify(reply)}`);
  return result.outcome as Json;
}
function events(kind: string): Json[] {
  return fromDaemon
    .filter((f) => f.type === "browser_event")
    .map((f) => f.event as Json)
    .filter((e) => e.kind === kind);
}

// ---- Processes this script owns ----
const started: Subprocess[] = [];
const agentumEnv = {
  ...process.env,
  AGENTUM_CONFIG_DIR: dirs.config,
  AGENTUM_NATIVE_HOSTS_DIR: hostsDir,
  AGENTUM_STATE_DIR: dirs.state,
};
async function run(cmd: string[], cwd: string, env = process.env) {
  const child = spawn(cmd, { cwd, env, stderr: "pipe", stdout: "pipe" });
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0) {
    throw new Error(`${cmd.join(" ")} failed (${code}): ${err || out}`);
  }
  return out;
}
function freeDisplay(): number {
  for (let n = 150; n < 250; n += 1) {
    if (
      !(existsSync(`/tmp/.X11-unix/X${n}`) || existsSync(`/tmp/.X${n}-lock`))
    ) {
      return n;
    }
  }
  throw new Error("no free X display between 150 and 249");
}

// ---- Chrome over CDP ----
let cdp: Cdp | undefined;
function browser(): Cdp {
  check(cdp, "Chrome is not connected");
  return cdp;
}
async function evaluate(sessionId: string, expression: string) {
  const reply = await browser().send(
    "Runtime.evaluate",
    { awaitPromise: true, expression, returnByValue: true },
    sessionId
  );
  if (reply.exceptionDetails) {
    throw new Error(
      `evaluate failed: ${JSON.stringify(reply.exceptionDetails).slice(0, 300)}`
    );
  }
  return (reply.result as { value?: unknown }).value;
}
async function pageTargets(): Promise<{ targetId: string; url: string }[]> {
  const { targetInfos } = (await browser().send("Target.getTargets")) as {
    targetInfos: { targetId: string; type: string; url: string }[];
  };
  return targetInfos.filter((t) => t.type === "page");
}
async function attach(targetId: string): Promise<string> {
  const { sessionId } = (await browser().send("Target.attachToTarget", {
    flatten: true,
    targetId,
  })) as { sessionId: string };
  return sessionId;
}
/** The person moves their own tab, as a click in the address bar would. */
async function personNavigates(session: string, url: string) {
  await browser().send("Page.navigate", { url }, session);
  await waitFor(`the tab to load ${url}`, async () => {
    const state = (await evaluate(
      session,
      "location.href + ' ' + document.readyState"
    )) as string;
    return state.startsWith(new URL(url).origin) && state.endsWith("complete")
      ? true
      : undefined;
  });
}

// The popup is opened as a background tab in the same window, so the
// person's fixture tab stays the active one, which is the tab Grant shares.
const popupJs = {
  button: (code: string, label: string) =>
    `(() => { const card = [...document.querySelectorAll('.offer')].find(c => c.querySelector('.code')?.textContent === ${JSON.stringify(code)}); const b = card && [...card.querySelectorAll('button')].find(x => x.textContent === ${JSON.stringify(label)}); return b ? { disabled: b.disabled, text: card.textContent } : null; })()`,
  click: (code: string) =>
    `(() => { const card = [...document.querySelectorAll('.offer')].find(c => c.querySelector('.code')?.textContent === ${JSON.stringify(code)}); card.querySelector('button').click(); return true; })()`,
  stop: `(() => { const b = [...document.querySelectorAll('#grant button')].find(x => x.textContent === 'Stop sharing'); if (!b) return false; b.click(); return true; })()`,
  text: "document.body.innerText",
};

async function main() {
  for (const dir of Object.values(dirs)) {
    rmSync(dir, { force: true, recursive: true });
    mkdirSync(dir, { mode: 0o700, recursive: true });
  }
  say("building the extension and agentum");
  await run(["bun", "run", "build"], join(REPO, "apps/browser-extension"));
  await run(
    ["cp", "-r", `${join(REPO, "apps/browser-extension/dist")}/.`, dirs.ext],
    REPO
  );
  await run(["cargo", "build"], join(REPO, "apps/agentum"), {
    ...process.env,
    CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_LINKER: "/usr/bin/cc",
    CC: "/usr/bin/cc",
  });

  say("enrolling against the fake server", SERVER);
  await run(
    [
      agentumBin,
      "enroll",
      "--url",
      SERVER,
      "--code",
      ENROL_CODE,
      "--name",
      INSTANCE,
    ],
    WORK,
    agentumEnv
  );
  const daemon = spawn(
    [
      agentumBin,
      "run",
      "--instance",
      INSTANCE,
      "--allow-browser",
      "shared-tab",
      "--browser-origin",
      SITE,
      "--browser-origin",
      DESTINATION,
    ],
    {
      cwd: WORK,
      env: agentumEnv,
      stderr: file(join(dirs.logs, "daemon.log")),
      stdout: "ignore",
    }
  );
  started.push(daemon);
  say("daemon pid", daemon.pid);
  const hello = await waitFor(
    "the daemon's computer hello",
    () => fromDaemon.find((f) => f.type === "hello"),
    30_000
  );
  const capabilities = hello.capabilities as { browser?: Json };
  check(
    capabilities.browser?.shared_tab === true,
    `hello has no shared_tab: ${JSON.stringify(capabilities.browser)}`
  );
  await waitFor("the native host manifest", () =>
    existsSync(join(hostsDir, "io.agentum.browser.json")) ? true : undefined
  );

  const display = freeDisplay();
  const xvfb = spawn(
    ["Xvfb", `:${display}`, "-screen", "0", "1280x1000x24", "-nolisten", "tcp"],
    { stderr: "ignore", stdout: "ignore" }
  );
  started.push(xvfb);
  await waitFor("Xvfb", () =>
    existsSync(`/tmp/.X11-unix/X${display}`) ? true : undefined
  );
  const chromium = pinnedChromium();
  const chrome = spawn(
    [
      chromium.executable,
      `--user-data-dir=${dirs.profile}`,
      `--load-extension=${dirs.ext}`,
      `--disable-extensions-except=${dirs.ext}`,
      "--disable-features=DisableLoadExtensionCommandLineSwitch",
      "--no-first-run",
      "--no-default-browser-check",
      "--password-store=basic",
      `--ignore-certificate-errors-spki-list=${pin}`,
      "--no-sandbox",
      "--remote-debugging-port=0",
      "--window-size=1200,900",
      `${SITE}/`,
    ],
    {
      env: { ...process.env, DISPLAY: `:${display}` },
      stderr: file(join(dirs.logs, "chrome.log")),
      stdout: "ignore",
    }
  );
  started.push(chrome);
  say(
    "xvfb pid",
    xvfb.pid,
    "display",
    display,
    "chrome pid",
    chrome.pid,
    chromium.version
  );
  const portFile = join(dirs.profile, "DevToolsActivePort");
  await waitFor("DevToolsActivePort", () =>
    existsSync(portFile) ? true : undefined
  );
  const [devPort, devPath] = readFileSync(portFile, "utf8").trim().split("\n");
  cdp = new Cdp(
    webSocketTransport(
      await openWebSocket(`ws://127.0.0.1:${devPort}${devPath}`)
    )
  );

  const site = await waitFor("the fixture tab", async () =>
    (await pageTargets()).find((t) => t.url.startsWith(SITE))
  );
  const tab = await attach(site.targetId);
  await browser().send("Page.enable", {}, tab);

  // Scenario 1, first half: the person signs in in their own profile.
  await personNavigates(tab, `${SITE}/login`);
  const personSees = (await evaluate(tab, "document.body.innerText")) as string;
  check(personSees.includes("Signed in as alice"), "fixture login failed");

  const { targetId: popupTarget } = (await browser().send(
    "Target.createTarget",
    {
      background: true,
      url: `chrome-extension://${EXTENSION_ID}/popup.html`,
    }
  )) as { targetId: string };
  const popup = await attach(popupTarget);
  await waitFor("the popup to render", async () =>
    ((await evaluate(popup, popupJs.text)) as string).includes("not paired")
      ? true
      : undefined
  );

  say("pairing with a code from agentum browser-pair");
  const pairOut = await run(
    [agentumBin, "browser-pair", "--instance", INSTANCE],
    WORK,
    agentumEnv
  );
  const pairCode = PAIR_CODE.exec(pairOut)?.[1];
  check(pairCode, `no code in: ${pairOut}`);
  await evaluate(
    popup,
    `(() => { document.getElementById('pair-code').value = ${JSON.stringify(pairCode)}; document.getElementById('pair-form').requestSubmit(); return true; })()`
  );
  await waitFor("the popup to say Connected", async () =>
    ((await evaluate(popup, popupJs.text)) as string).includes(
      "Connected to Agentum"
    )
      ? true
      : undefined
  );

  await scenario2(popup);
  await scenario1();
  await scenarioTools();
  await scenario5();
  await scenario3(popup);
  await scenario4(popup, tab);
  record(
    "6 approvals routed to the granting member",
    "NOT RUN",
    "needs a live deployment with members and Needs you; covered by packages/services/src/browser/grants.test.ts"
  );
}

let grantedEpoch1 = false;
async function scenario2(popup: string) {
  const name = "2 two-step grant with pairing code";
  try {
    const code = "E2E7Q1";
    check((await offer(1, "req-1", code, false)).result, "offer refused");
    const before = await waitFor(
      "the unready offer in the popup",
      async () =>
        ((await evaluate(popup, popupJs.button(code, "Grant this tab"))) ??
          undefined) as { disabled: boolean; text: string } | undefined
    );
    check(before.disabled, "Grant is enabled while ready=false");
    check(before.text.includes(code), "the popup does not show the code");
    // Even a forced request through the extension's own channel is refused.
    const forced = (await evaluate(
      popup,
      "chrome.tabs.query({active: true, currentWindow: true}).then(([t]) => chrome.runtime.sendMessage({type: 'grant', requestId: 'req-1', tabId: t.id}))"
    )) as { ok: boolean };
    check(!forced.ok, "the service worker granted an unready offer");
    await sleep(500);
    check(events("granted").length === 0, "granted sent for an unready offer");

    check((await offer(1, "req-1", code, true)).result, "ready offer refused");
    await waitFor("Grant to enable", async () => {
      const b = (await evaluate(
        popup,
        popupJs.button(code, "Grant this tab")
      )) as {
        disabled: boolean;
      } | null;
      return b && !b.disabled ? true : undefined;
    });
    await evaluate(popup, popupJs.click(code));
    const granted = await waitFor("the granted browser_event", () =>
      events("granted").find((e) => e.grant_epoch === 1)
    );
    check(
      granted.request_id === "req-1" &&
        granted.conversation_id === CONVERSATION &&
        granted.profile_id === PROFILE_ID &&
        granted.origin === SITE,
      `granted event: ${JSON.stringify(granted)}`
    );
    const open = await op("browser_open", 1, {
      allowed_origins: [],
      backend: "shared_tab",
    });
    check(
      (open.result as Json | undefined)?.resumed === true,
      `browser_open: ${JSON.stringify(open)}`
    );
    grantedEpoch1 = true;
    record(
      name,
      "PASS",
      `code ${code} shown, Grant disabled until ready, granted epoch 1 from ${granted.origin}`
    );
  } catch (error) {
    record(name, "FAIL", String(error));
  }
}

async function scenario1() {
  const name = "1 sign-in reuse on a fixture";
  try {
    check(grantedEpoch1, "no grant (scenario 2 failed)");
    const outcome = outcomeOf(
      await command(1, "browser_snapshot", { format: "text" })
    );
    const snapshot = outcome.snapshot as { text?: string } | undefined;
    check(
      outcome.ok === true && snapshot?.text?.includes("Signed in as alice"),
      `snapshot: ${JSON.stringify(outcome).slice(0, 400)}`
    );
    record(
      name,
      "PASS",
      "the agent's snapshot shows 'Signed in as alice' from the person's cookie"
    );
  } catch (error) {
    record(name, "FAIL", String(error));
  }
}

// Run the same tool assertions as the CDP pipe and Browser Run hosts.
const extensionCall: Call = async ({ input, tool, secret, upload }) => {
  const operationId = crypto.randomUUID();
  const payload: Json = { input, intent_id: null, secret, tool };
  if (upload) {
    const { bytes, ...metadata } = upload;
    const blob_id = crypto.randomUUID();
    const staged = await op(
      "browser_blob",
      1,
      {
        blob_id,
        data_b64: Buffer.from(bytes).toString("base64"),
        final: true,
        seq: 0,
        sha256: metadata.sha256,
      },
      operationId
    );
    // The daemon rejects a digest mismatch before the engine gets a command.
    if ((staged.error as Json | undefined)?.code === "bad_request") {
      return {
        newOrigins: [],
        outcome: {
          code: "denied",
          message: "Upload rejected by daemon",
          ok: false,
        },
      };
    }
    check((staged.result as Json | undefined)?.accepted, "blob not accepted");
    payload.upload = { ...metadata, blob_id };
  }
  const reply = await op("browser_command", 1, payload, operationId);
  const outcome = outcomeOf(reply);
  const result = reply.result as Json;
  const capture = result.capture as { bytes: string } | undefined;
  return {
    capture: capture && {
      ...capture,
      bytes: Buffer.from(capture.bytes, "base64"),
    },
    newOrigins: result.new_origins,
    outcome,
  } as EngineResult;
};

async function scenarioTools() {
  const name = "shared tab engine tools";
  try {
    await tools(extensionCall, SITE, `${SITE}/tools`, () => submittedDigest);
    const bytes = Buffer.from("unused");
    const missing = await extensionCall({
      input: { path: "/library/unused.txt", ref: "missing" },
      tool: "browser_upload",
      upload: {
        bytes,
        fileName: "unused.txt",
        mimeType: "text/plain",
        sha256: createHash("sha256").update(bytes).digest("hex"),
      },
    });
    check(
      !missing.outcome.ok && missing.outcome.code === "stale_ref",
      "missing file target accepted"
    );
    // Both the submitted file and the rejected file should be gone before Stop.
    const root = join(dirs.state, INSTANCE, "browser");
    check(
      !readdirSync(root).some((dir) => existsSync(join(root, dir, "upload"))),
      "upload left behind after navigation or refusal"
    );
    const late = outcomeOf(
      await op("browser_command", 1, {
        input: { url: `${SITE}/redirect` },
        intent_id: null,
        navigation_policy: {
          approvedOrigins: [],
          newDestinations: true,
          visitedOrigins: [SITE],
        },
        tool: "browser_navigate",
      })
    );
    check(
      late.code === "approval_required" &&
        late.origin === DESTINATION &&
        destinationHits === 0,
      `redirect: ${JSON.stringify(late)}`
    );
    record(
      name,
      "PASS",
      "input, history, diagnostics, uploads, evaluation, GIF, secret filling and late discovery"
    );
  } catch (error) {
    record(name, "FAIL", String(error));
    console.error(error);
  } finally {
    await command(1, "browser_navigate", { url: `${SITE}/` });
  }
}

async function scenario5() {
  const name = "5 window.open popup stays unattached";
  try {
    check(grantedEpoch1, "no grant (scenario 2 failed)");
    const click = outcomeOf(
      await command(1, "browser_click", { selector: "#popup" })
    );
    check(click.ok === true, `click: ${JSON.stringify(click)}`);
    await waitFor("the popup window to open in Chrome", async () =>
      (await pageTargets()).some((t) => t.url.endsWith("/popup-page"))
        ? true
        : undefined
    );
    const tabs = outcomeOf(await command(1, "browser_tabs"));
    const list = (tabs.tabs ?? []) as { title?: string }[];
    check(
      tabs.ok === true && list.length === 1 && list[0]?.title === "Fixture",
      `browser_tabs: ${JSON.stringify(tabs)}`
    );
    record(
      name,
      "PASS",
      "Chrome opened /popup-page, browser_tabs lists only the granted tab"
    );
  } catch (error) {
    record(name, "FAIL", String(error));
  }
}

async function scenario3(popup: string) {
  const name = "3 Stop ends the grant";
  try {
    check(grantedEpoch1, "no grant (scenario 2 failed)");
    check(await evaluate(popup, popupJs.stop), "no Stop sharing button");
    const ended = await waitFor("grant_ended", () =>
      events("grant_ended").find((e) => e.grant_epoch === 1)
    );
    check(ended.reason === "stop", `reason ${String(ended.reason)}`);
    const later = await command(1, "browser_snapshot");
    const fault = later.error as Json | undefined;
    check(
      fault?.code === "grant_missing",
      `later command: ${JSON.stringify(later)}`
    );
    record(
      name,
      "PASS",
      "grant_ended reason stop, a later command fails with grant_missing"
    );
  } catch (error) {
    record(name, "FAIL", String(error));
  }
}

async function scenario4(popup: string, tab: string) {
  const name = "4 the person's origin change ends the grant";
  try {
    const code = "E2E7Q2";
    check((await offer(2, "req-2", code, true)).result, "offer refused");
    await waitFor("Grant to enable", async () => {
      const b = (await evaluate(
        popup,
        popupJs.button(code, "Grant this tab")
      )) as {
        disabled: boolean;
      } | null;
      return b && !b.disabled ? true : undefined;
    });
    await evaluate(popup, popupJs.click(code));
    await waitFor("granted epoch 2", () =>
      events("granted").find((e) => e.grant_epoch === 2)
    );
    await personNavigates(tab, `${OTHER_SITE}/`);
    const ended = await waitFor("grant_ended epoch 2", () =>
      events("grant_ended").find((e) => e.grant_epoch === 2)
    );
    check(ended.reason === "navigation", `reason ${String(ended.reason)}`);
    const later = await command(2, "browser_snapshot");
    check(
      (later.error as Json | undefined)?.code === "grant_missing",
      `later command: ${JSON.stringify(later)}`
    );
    record(
      name,
      "PASS",
      `navigating to ${OTHER_SITE} ended epoch 2 with reason navigation`
    );
  } catch (error) {
    record(name, "FAIL", String(error));
  }
}

async function stopAll() {
  for (const child of started.reverse()) {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGTERM");
      // biome-ignore lint/performance/noAwaitInLoops: stopped one after another, newest first
      const done = await Promise.race([
        child.exited,
        sleep(5000).then(() => "timeout"),
      ]);
      if (done === "timeout") {
        child.kill("SIGKILL");
        await child.exited;
      }
    }
  }
  destination.stop(true);
  fixture.stop(true);
  relay.stop(true);
  // Anything still holding our work dir is an orphan this run left behind.
  // The shells that started this script name the work dir too; skip them.
  const ancestors = new Set<string>();
  for (let pid = String(process.pid); pid !== "0" && !ancestors.has(pid); ) {
    ancestors.add(pid);
    const stat = existsSync(`/proc/${pid}/stat`)
      ? readFileSync(`/proc/${pid}/stat`, "utf8")
      : "";
    // Field 4 (ppid) follows the parenthesised command name.
    pid = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1] ?? "0";
  }
  const left = spawn(["pgrep", "-af", WORK], { stdout: "pipe" });
  const orphans = (await new Response(left.stdout).text())
    .split("\n")
    .filter(
      (line) =>
        line.trim() &&
        !ancestors.has(line.split(" ")[0] ?? "") &&
        !line.includes("pgrep")
    );
  say(
    orphans.length ? `ORPHANS:\n${orphans.join("\n")}` : "no orphan processes"
  );
}

try {
  await main();
} catch (error) {
  record("setup", "FAIL", String(error));
} finally {
  await stopAll();
}
const failed = results.filter((r) => r.status === "FAIL").length;
say(`${results.length} results, ${failed} failed; logs in ${dirs.logs}`);
process.exit(failed ? 1 : 0);
