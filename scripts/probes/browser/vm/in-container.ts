// Runs inside the B1 VM probe image as root, in the role of the browser
// supervisor. It prints one JSON line per probe for vm.ts to collect.
//
//   bun /opt/agentum-browser-probe/vm/in-container.ts [sandbox|nss|proxy|memory]...
//
// Chromium always runs as `agentum-browser` with its sandbox on and CDP over
// `--remote-debugging-pipe`. Fixture servers and proxies run on loopback, so
// the probes need no network.
import { spawnSync } from "node:child_process";
import {
  closeSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { connect, createServer, type Socket } from "node:net";
import { join } from "node:path";
import { type Subprocess, serve, sleep, spawn } from "bun";
import { Cdp } from "../lib/cdp.ts";
import { pipeTransport } from "../lib/pipe.ts";
import { osPipe } from "../lib/probe.ts";

const USER = "agentum-browser";
const HOME = "/home/agentum-browser";
const NSS_DB = `sql:${HOME}/.pki/nssdb`;
const WORK = "/tmp/agentum-browser-probe";
const CHROMIUM_FOLDER = /^chromium-(\d+)$/;
const SECCOMP = /^Seccomp:\s+(\d+)/m;
const PPID = /^PPid:\s+(\d+)/m;
const UID = /^Uid:\s+(\d+)/m;
const MEM_TOTAL = /^MemTotal:\s+(\d+)/m;
const VM_RSS = /^VmRSS:\s+(\d+)/m;
const ADEQUATE = /You are adequately sandboxed/i;
const WHITESPACE = /\s+/g;
const STDERR_INTEREST = /FATAL|ERROR|sandbox/i;

type Json = Record<string, unknown>;

function emit(
  id: string,
  status: "pass" | "fail",
  summary: string,
  evidence: Json
): void {
  console.log(JSON.stringify({ evidence, id, status, summary }));
}

function chromiumExecutable(): { executable: string; revision: string } {
  const root = process.env.PLAYWRIGHT_BROWSERS_PATH ?? "/opt/ms-playwright";
  for (const name of readdirSync(root)) {
    const revision = CHROMIUM_FOLDER.exec(name)?.[1];
    if (revision) {
      return {
        executable: join(root, name, "chrome-linux64", "chrome"),
        revision,
      };
    }
  }
  throw new Error(`no Chromium under ${root}`);
}

function idOf(name: string, flag: "-u" | "-g"): string {
  return spawnSync("id", [flag, name], { encoding: "utf8" }).stdout.trim();
}

function asBrowserUser(command: string[]): string[] {
  return [
    "setpriv",
    `--reuid=${idOf(USER, "-u")}`,
    `--regid=${idOf(USER, "-g")}`,
    "--init-groups",
    ...command,
  ];
}

interface Browser {
  cdp: Cdp;
  child: Subprocess;
  stderr: Promise<string>;
}

async function launch(extra: string[] = []): Promise<Browser> {
  const { executable } = chromiumExecutable();
  const profile = join(
    WORK,
    `profile-${Date.now()}-${Math.random().toString(36).slice(2)}`
  );
  mkdirSync(profile, { recursive: true });
  spawnSync("chown", ["-R", `${USER}:${USER}`, WORK]);
  const [chromeIn, toChrome] = osPipe();
  const [fromChrome, chromeOut] = osPipe();
  const child = spawn(
    asBrowserUser([
      executable,
      "--headless=new",
      "--remote-debugging-pipe",
      `--user-data-dir=${profile}`,
      "--no-first-run",
      "--disable-dev-shm-usage",
      ...extra,
      "about:blank",
    ]),
    {
      env: { HOME, PATH: process.env.PATH ?? "/usr/bin:/bin" },
      stdio: ["ignore", "ignore", "pipe", chromeIn, chromeOut],
    }
  );
  closeSync(chromeIn);
  closeSync(chromeOut);
  const stderr = new Response(child.stderr as ReadableStream).text();
  const cdp = new Cdp(pipeTransport(toChrome, fromChrome));
  try {
    await Promise.race([
      cdp.send("Browser.getVersion"),
      child.exited.then((code) => {
        throw new Error(`Chromium exited with code ${code}`);
      }),
      sleep(20_000).then(() => {
        throw new Error("Chromium did not answer within 20 s");
      }),
    ]);
  } catch (error) {
    child.kill();
    const lines = (await stderr)
      .split("\n")
      .filter((line) => STDERR_INTEREST.test(line));
    throw new Error(
      `${error instanceof Error ? error.message : String(error)}: ${lines.slice(0, 4).join(" | ")}`,
      { cause: error }
    );
  }
  return { cdp, child, stderr };
}

async function stop(browser: Browser): Promise<void> {
  browser.cdp.close();
  browser.child.kill();
  await browser.child.exited;
}

async function openPage(cdp: Cdp, browserContextId?: string): Promise<string> {
  const params: Json = { url: "about:blank" };
  if (browserContextId) {
    params.browserContextId = browserContextId;
  }
  const { targetId } = (await cdp.send("Target.createTarget", params)) as {
    targetId: string;
  };
  const { sessionId } = (await cdp.send("Target.attachToTarget", {
    flatten: true,
    targetId,
  })) as {
    sessionId: string;
  };
  await cdp.send("Page.enable", {}, sessionId);
  return sessionId;
}

async function navigate(
  cdp: Cdp,
  sessionId: string,
  url: string
): Promise<string | undefined> {
  const loaded = cdp.waitFor(
    "Page.loadEventFired",
    20_000,
    (_, id) => id === sessionId
  );
  const result = (await cdp.send("Page.navigate", { url }, sessionId)) as {
    errorText?: string;
  };
  if (result.errorText) {
    loaded.catch(() => undefined);
    return result.errorText;
  }
  await loaded;
}

async function evaluate(
  cdp: Cdp,
  sessionId: string,
  expression: string
): Promise<unknown> {
  const reply = (await cdp.send(
    "Runtime.evaluate",
    { awaitPromise: true, expression, returnByValue: true },
    sessionId
  )) as { result: { value?: unknown } };
  return reply.result.value;
}

function readOr(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
}

/** Every process below `root`, root included. */
function processTree(root: number): number[] {
  const children = new Map<number, number[]>();
  for (const entry of readdirSync("/proc")) {
    const pid = Number(entry);
    if (!Number.isInteger(pid)) {
      continue;
    }
    const ppid = Number(PPID.exec(readOr(`/proc/${pid}/status`))?.[1]);
    children.set(ppid, [...(children.get(ppid) ?? []), pid]);
  }
  const all: number[] = [];
  const queue = [root];
  while (queue.length > 0) {
    const pid = queue.shift() as number;
    all.push(pid);
    queue.push(...(children.get(pid) ?? []));
  }
  return all;
}

// --- sandbox as agentum-browser -------------------------------------------

async function probeSandbox(): Promise<void> {
  const id = "vm-sandbox-as-agentum-browser";
  const { revision } = chromiumExecutable();
  let browser: Browser;
  try {
    browser = await launch();
  } catch (error) {
    emit(
      id,
      "fail",
      "Chromium did not start as agentum-browser with the sandbox on",
      {
        chromiumRevision: revision,
        error: error instanceof Error ? error.message : String(error),
      }
    );
    return;
  }
  try {
    const sessionId = await openPage(browser.cdp);
    await navigate(browser.cdp, sessionId, "chrome://sandbox");
    await sleep(1000);
    const page = String(
      await evaluate(browser.cdp, sessionId, "document.body.innerText")
    )
      .replace(WHITESPACE, " ")
      .slice(0, 600);
    const ownUserNs = readlinkSync("/proc/self/ns/user");
    const renderers = processTree(browser.child.pid)
      .filter((pid) =>
        readOr(`/proc/${pid}/cmdline`).includes("--type=renderer")
      )
      .map((pid) => {
        let userNs = "unreadable";
        try {
          userNs = readlinkSync(`/proc/${pid}/ns/user`);
        } catch {
          // hidden by the namespace
        }
        return {
          newUserNamespace: userNs !== ownUserNs,
          pid,
          seccomp: SECCOMP.exec(readOr(`/proc/${pid}/status`))?.[1],
          uid: UID.exec(readOr(`/proc/${pid}/status`))?.[1],
        };
      });
    const ok =
      ADEQUATE.test(page) &&
      renderers.length > 0 &&
      renderers.every((renderer) => renderer.seccomp === "2");
    emit(
      id,
      ok ? "pass" : "fail",
      ok
        ? "Chromium runs as agentum-browser with the sandbox on"
        : "Chromium started as agentum-browser but the sandbox is not fully on",
      { chromiumRevision: revision, renderers, sandboxPage: page }
    );
  } finally {
    await stop(browser);
  }
}

// --- NSS trust via certutil -------------------------------------------------

function run(command: string[], asUser = false): void {
  const argv = asUser ? asBrowserUser(command) : command;
  const result = spawnSync(argv[0] as string, argv.slice(1), {
    encoding: "utf8",
    env: { HOME, PATH: process.env.PATH ?? "/usr/bin:/bin" },
  });
  if (result.status !== 0) {
    throw new Error(`${command.join(" ")}: ${result.stderr || result.stdout}`);
  }
}

function makeCertificates(folder: string): void {
  mkdirSync(folder, { recursive: true });
  writeFileSync(
    join(folder, "leaf.ext"),
    "basicConstraints=CA:FALSE\nkeyUsage=digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\nsubjectAltName=DNS:credentialed.probe.test\n"
  );
  const at = (name: string) => join(folder, name);
  run(
    [
      "openssl",
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-days",
      "2",
    ].concat(
      [
        "-subj",
        "/CN=Agentum egress probe CA",
        "-keyout",
        at("ca.key"),
        "-out",
        at("ca.pem"),
      ],
      [
        "-addext",
        "basicConstraints=critical,CA:TRUE",
        "-addext",
        "keyUsage=critical,keyCertSign",
      ]
    )
  );
  run(
    [
      "openssl",
      "req",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-subj",
      "/CN=credentialed.probe.test",
    ].concat(["-keyout", at("leaf.key"), "-out", at("leaf.csr")])
  );
  run(
    [
      "openssl",
      "x509",
      "-req",
      "-in",
      at("leaf.csr"),
      "-CA",
      at("ca.pem"),
    ].concat(
      [
        "-CAkey",
        at("ca.key"),
        "-CAcreateserial",
        "-days",
        "2",
        "-out",
        at("leaf.pem"),
      ],
      ["-extfile", at("leaf.ext")]
    )
  );
}

async function probeNss(): Promise<void> {
  const id = "vm-nss-trust-certutil";
  const folder = join(WORK, "certs");
  makeCertificates(folder);
  const server = serve({
    fetch: () =>
      new Response("<title>nss-ok</title>nss-ok", {
        headers: { "content-type": "text/html" },
      }),
    hostname: "127.0.0.1",
    port: 0,
    tls: {
      cert: readFileSync(join(folder, "leaf.pem"), "utf8"),
      key: readFileSync(join(folder, "leaf.key"), "utf8"),
    },
  });
  const url = `https://credentialed.probe.test:${server.port}/`;
  const resolver =
    "--host-resolver-rules=MAP credentialed.probe.test 127.0.0.1";
  rmSync(`${HOME}/.pki`, { force: true, recursive: true });
  mkdirSync(`${HOME}/.pki/nssdb`, { recursive: true });
  spawnSync("chown", ["-R", `${USER}:${USER}`, `${HOME}/.pki`]);
  run(["certutil", "-d", NSS_DB, "-N", "--empty-password"], true);
  const evidence: Json = {};
  let browser: Browser | undefined;
  try {
    browser = await launch([resolver]);
    const before = await openPage(browser.cdp);
    evidence.beforeTrust =
      (await navigate(browser.cdp, before, url)) ?? "loaded";

    // The CA appears while Chromium runs, as trustCa() would see it.
    spawnSync("cp", [join(folder, "ca.pem"), "/tmp/egress-ca.pem"]);
    spawnSync("chmod", ["a+r", "/tmp/egress-ca.pem"]);
    run(
      [
        "certutil",
        "-d",
        NSS_DB,
        "-A",
        "-t",
        "C,,",
        "-n",
        "agentum-egress",
        "-i",
        "/tmp/egress-ca.pem",
      ],
      true
    );
    const { browserContextId } = (await browser.cdp.send(
      "Target.createBrowserContext"
    )) as {
      browserContextId: string;
    };
    const live = await openPage(browser.cdp, browserContextId);
    const liveError = await navigate(browser.cdp, live, url);
    evidence.addedWhileRunning =
      liveError ?? (await evaluate(browser.cdp, live, "document.title"));
    await stop(browser);
    browser = undefined;

    browser = await launch([resolver]);
    const after = await openPage(browser.cdp);
    const afterError = await navigate(browser.cdp, after, url);
    evidence.afterRestart =
      afterError ?? (await evaluate(browser.cdp, after, "document.title"));
    const ok =
      evidence.beforeTrust === "net::ERR_CERT_AUTHORITY_INVALID" &&
      evidence.afterRestart === "nss-ok";
    emit(
      id,
      ok ? "pass" : "fail",
      ok
        ? `certutil trust in agentum-browser's NSS database makes Chromium accept the egress CA (added while running: ${evidence.addedWhileRunning === "nss-ok" ? "picked up without restart" : "needs a restart"})`
        : "Chromium did not trust the egress CA from agentum-browser's NSS database",
      evidence
    );
  } finally {
    if (browser) {
      await stop(browser);
    }
    server.stop(true);
  }
}

// --- per-context proxy with WebSocket --------------------------------------

interface ProxyLog {
  entries: string[];
  port: number;
  stop: () => void;
}

/** A forward proxy that logs what each listener carried. */
function forwardProxy(): Promise<ProxyLog> {
  const entries: string[] = [];
  const sockets = new Set<Socket>();
  const server = createServer((client) => {
    sockets.add(client);
    client.once("data", (head) => {
      const text = head.toString("latin1");
      const [requestLine = ""] = text.split("\r\n");
      const [method = "", target = ""] = requestLine.split(" ");
      entries.push(`${method} ${target}`);
      let host: string;
      let port: number;
      let replay: Buffer | undefined;
      if (method === "CONNECT") {
        const [name = "", portText = "443"] = target.split(":");
        host = name;
        port = Number(portText);
      } else {
        const url = new URL(target);
        host = url.hostname;
        port = Number(url.port || 80);
        replay = Buffer.from(
          text.replace(target, `${url.pathname}${url.search}`),
          "latin1"
        );
      }
      const upstream = connect(port, host, () => {
        if (replay) {
          upstream.write(replay);
        } else {
          client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        }
        client.pipe(upstream);
        upstream.pipe(client);
      });
      sockets.add(upstream);
      upstream.on("error", () => client.destroy());
      client.on("error", () => upstream.destroy());
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      resolve({
        entries,
        port: typeof address === "object" && address ? address.port : 0,
        stop: () => {
          for (const socket of sockets) {
            socket.destroy();
          }
          server.close();
        },
      });
    });
  });
}

function fixtureServers() {
  const ws = serve({
    fetch(request, server) {
      if (server.upgrade(request)) {
        return;
      }
      return new Response("no upgrade", { status: 400 });
    },
    hostname: "127.0.0.1",
    port: 0,
    websocket: {
      message(socket, message) {
        socket.send(`echo:${message}`);
      },
    },
  });
  const pages = serve({
    fetch(request) {
      const n = new URL(request.url).searchParams.get("n") ?? "0";
      const html = `<script>
        window.result = new Promise((done) => {
          const s = new WebSocket("ws://127.0.0.1:${ws.port}/ws?n=${n}");
          s.onopen = () => s.send("ctx${n}");
          s.onmessage = (e) => done(e.data);
          s.onerror = () => done("error");
          setTimeout(() => done("timeout"), 8000);
        });
      </script>context ${n}`;
      return new Response(html, { headers: { "content-type": "text/html" } });
    },
    hostname: "127.0.0.1",
    port: 0,
  });
  return { pages, ws };
}

async function probeProxy(): Promise<void> {
  const id = "vm-per-context-proxy-websocket";
  const { pages, ws } = fixtureServers();
  const proxies = [await forwardProxy(), await forwardProxy()];
  let browser: Browser | undefined;
  try {
    browser = await launch();
    const echoes: unknown[] = [];
    for (const [index, proxy] of proxies.entries()) {
      // biome-ignore lint/performance/noAwaitInLoops: contexts are opened one after another on purpose
      const { browserContextId } = (await browser.cdp.send(
        "Target.createBrowserContext",
        {
          proxyBypassList: "<-loopback>",
          proxyServer: `http://127.0.0.1:${proxy.port}`,
        }
      )) as { browserContextId: string };
      const sessionId = await openPage(browser.cdp, browserContextId);
      const error = await navigate(
        browser.cdp,
        sessionId,
        `http://127.0.0.1:${pages.port}/?n=${index + 1}`
      );
      echoes.push(
        error ?? (await evaluate(browser.cdp, sessionId, "window.result"))
      );
    }
    const logs = proxies.map((proxy) => [...proxy.entries]);
    const wsTarget = `127.0.0.1:${ws.port}`;
    const ok = [0, 1].every((index) => {
      const own = logs[index] ?? [];
      const other = logs[1 - index] ?? [];
      return (
        echoes[index] === `echo:ctx${index + 1}` &&
        own.some((entry) => entry.includes(`?n=${index + 1}`)) &&
        own.includes(`CONNECT ${wsTarget}`) &&
        !other.some((entry) => entry.includes(`?n=${index + 1}`))
      );
    });
    emit(
      id,
      ok ? "pass" : "fail",
      ok
        ? "each browser context used its own proxy listener for pages and its WebSocket"
        : "per-context proxies did not carry each context's own traffic",
      { echoes, proxyLogs: logs, wsTarget }
    );
  } finally {
    if (browser) {
      await stop(browser);
    }
    for (const proxy of proxies) {
      proxy.stop();
    }
    pages.stop(true);
    ws.stop(true);
  }
}

// --- memory per context ---------------------------------------------------

/** Container memory from cgroup v2, plus the summed RSS of the browser's processes. */
function memoryKb(root: number): { cgroupKb: number; rssKb: number } {
  let rssKb = 0;
  for (const pid of processTree(root)) {
    rssKb += Number(VM_RSS.exec(readOr(`/proc/${pid}/status`))?.[1] ?? 0);
  }
  const cgroupKb = Math.round(
    Number(readOr("/sys/fs/cgroup/memory.current").trim() || 0) / 1024
  );
  return { cgroupKb, rssKb };
}

const HEAVY_PAGE = `<!doctype html><title>fixture</title><body><script>
  const rows = [];
  for (let i = 0; i < 4000; i++) rows.push('<div class="r"><a href="#'+i+'">row '+i+'</a> <input value="'+i+'"> <button>go</button></div>');
  document.body.innerHTML = rows.join('');
  window.data = Array.from({ length: 20000 }, (_, i) => ({ i, s: 'item ' + i }));
</script>`;

async function probeMemory(): Promise<void> {
  const id = "vm-memory-per-context";
  const page = serve({
    fetch: () =>
      new Response(HEAVY_PAGE, { headers: { "content-type": "text/html" } }),
    hostname: "127.0.0.1",
    port: 0,
  });
  let browser: Browser | undefined;
  try {
    browser = await launch();
    await sleep(2000);
    const samples = [{ contexts: 0, ...memoryKb(browser.child.pid) }];
    const contexts = 6;
    for (let index = 1; index <= contexts; index += 1) {
      // biome-ignore lint/performance/noAwaitInLoops: memory is sampled after each context
      const { browserContextId } = (await browser.cdp.send(
        "Target.createBrowserContext"
      )) as {
        browserContextId: string;
      };
      const sessionId = await openPage(browser.cdp, browserContextId);
      await navigate(
        browser.cdp,
        sessionId,
        `http://127.0.0.1:${page.port}/?c=${index}`
      );
      await sleep(1500);
      samples.push({ contexts: index, ...memoryKb(browser.child.pid) });
    }
    const first = samples[0] as { cgroupKb: number };
    const last = samples.at(-1) as { cgroupKb: number };
    const perContextMb = Math.round(
      (last.cgroupKb - first.cgroupKb) / contexts / 1024
    );
    const memTotalKb = Number(
      MEM_TOTAL.exec(readOr("/proc/meminfo"))?.[1] ?? 0
    );
    emit(
      id,
      "pass",
      `about ${perContextMb} MiB of container memory per context with one fixture page each (browser with no context: ${Math.round(first.cgroupKb / 1024)} MiB)`,
      { memTotalMb: Math.round(memTotalKb / 1024), perContextMb, samples }
    );
  } finally {
    if (browser) {
      await stop(browser);
    }
    page.stop(true);
  }
}

const probes: Record<string, { id: string; run: () => Promise<void> }> = {
  memory: { id: "vm-memory-per-context", run: probeMemory },
  nss: { id: "vm-nss-trust-certutil", run: probeNss },
  proxy: { id: "vm-per-context-proxy-websocket", run: probeProxy },
  sandbox: { id: "vm-sandbox-as-agentum-browser", run: probeSandbox },
};

mkdirSync(WORK, { recursive: true });
const wanted = process.argv.slice(2);
for (const name of wanted.length > 0 ? wanted : Object.keys(probes)) {
  const probe = probes[name];
  if (!probe) {
    continue;
  }
  try {
    // biome-ignore lint/performance/noAwaitInLoops: probes share the container and run one at a time
    await probe.run();
  } catch (error) {
    emit(probe.id, "fail", "probe crashed", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
process.exit(0);
