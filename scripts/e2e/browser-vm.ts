#!/usr/bin/env bun
// The saved-state login flow (`browser/login-flow.ts`) against the real VM
// browser supervisor, in the VM image, driven the way `vm-browser.ts` drives
// it: one `node /opt/agentum-browser/helper.js` per call, JSON on stdin,
// chunked replies. Going idle saves the state as the Worker does, sleeps the
// supervisor and replaces the container, so nothing survives in memory or on
// disk; the next run opens with the saved state.
//
//   bun scripts/e2e/browser-vm.ts [--keep]
//
// Needs docker. It builds the VM image (apps/web/container/Dockerfile), makes
// a docker network on 11.22.0.0/24, an address range the egress proxy
// treats as public, and runs the login fixture there behind a test CA. The VM
// trusts that CA through the path the Cloudflare egress CA uses, so Chromium
// keeps certificate checks on. Chromium's sandbox needs
// `--security-opt seccomp=unconfined` on this host (tests only).
//
// Not covered: the Worker side (`vm-browser.ts`, the encrypted state store),
// which apps/web tests and browser-run-local.ts cover; and a real Cloudflare
// container, which needs a deployment.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { argv, sleep, spawnSync, write } from "bun";
import type {
  DriverScope,
  EngineCommand,
  EngineResult,
  NavigationPolicy,
  SavedBrowserState,
} from "../../packages/browser-engine/src/index.ts";
import type { FixtureState } from "./browser/login-fixture.ts";
import { runLoginFlow, type Step } from "./browser/login-flow.ts";

const REPO = resolve(import.meta.dir, "../..");
const IMAGE = "agentum-browser-conformance-vm:local";
const NETWORK = "agentum-bc10-vm";
const SUBNET = "11.22.0.0/24";
const FIXTURE_IP = "11.22.0.10";
const HOST = "login.bc10.test";
const VM = "agentum-bc10-vm-browser";
const SITE = "agentum-bc10-vm-site";
const CA_IN_VM = "/etc/cloudflare/certs/cloudflare-containers-ca.crt";
const keep = argv.includes("--keep");
const work = mkdtempSync(join(tmpdir(), "bc-vm-"));

function run(command: string[], input?: string) {
  const result = spawnSync(command, {
    stdin: input === undefined ? "ignore" : Buffer.from(input),
  });
  if (!result.success) {
    throw new Error(
      `${command.slice(0, 3).join(" ")} failed: ${result.stderr.toString().trim().slice(-400)}`
    );
  }
  return result.stdout.toString();
}

function certificates() {
  const at = (name: string) => join(work, name);
  run([
    "openssl",
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-days",
    "1",
    "-subj",
    "/CN=BC.10 test CA",
    "-keyout",
    at("ca.key"),
    "-out",
    at("ca.crt"),
  ]);
  run([
    "openssl",
    "req",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-subj",
    `/CN=${HOST}`,
    "-keyout",
    at("site.key"),
    "-out",
    at("site.csr"),
  ]);
  write(at("site.ext"), `subjectAltName=DNS:${HOST}\n`);
  run([
    "openssl",
    "x509",
    "-req",
    "-in",
    at("site.csr"),
    "-CA",
    at("ca.crt"),
    "-CAkey",
    at("ca.key"),
    "-CAcreateserial",
    "-days",
    "1",
    "-extfile",
    at("site.ext"),
    "-out",
    at("site.crt"),
  ]);
  spawnSync(["chmod", "a+r", at("site.key")]);
}

function cleanup() {
  spawnSync(["docker", "rm", "-f", VM, SITE]);
  spawnSync(["docker", "network", "rm", NETWORK]);
}

const password = `pw-${crypto.randomUUID()}`;

// A fresh container each time, as a VM that went to sleep comes back with
// nothing of the old one in memory or on disk.
function startVm() {
  spawnSync(["docker", "rm", "-f", VM]);
  run([
    "docker",
    "run",
    "-d",
    "--name",
    VM,
    "--network",
    NETWORK,
    "--add-host",
    `${HOST}:${FIXTURE_IP}`,
    "--security-opt",
    "seccomp=unconfined",
    "-v",
    `${join(work, "ca.crt")}:${CA_IN_VM}:ro`,
    IMAGE,
    "sleep",
    "infinity",
  ]);
}

function start() {
  cleanup();
  run([
    "docker",
    "build",
    "-q",
    "-f",
    "apps/web/container/Dockerfile",
    "-t",
    IMAGE,
    ".",
  ]);
  run(["docker", "network", "create", "--subnet", SUBNET, NETWORK]);
  run([
    "docker",
    "run",
    "-d",
    "--name",
    SITE,
    "--network",
    NETWORK,
    "--ip",
    FIXTURE_IP,
    "-v",
    `${REPO}:/repo:ro`,
    "-v",
    `${work}:/certs:ro`,
    "-e",
    "CERT=/certs/site.crt",
    "-e",
    "KEY=/certs/site.key",
    "-e",
    `PASSWORD=${password}`,
    IMAGE,
    "bun",
    "/repo/scripts/e2e/browser/login-fixture.ts",
  ]);
  startVm();
}

interface Chunk {
  data: string;
  next?: string;
}
interface Body {
  opened?: { resumed: boolean } | { code: string };
  restore?: string;
  result?: EngineResult;
  saved?: { reason: string; saved: boolean };
  state?: SavedBrowserState;
}

// The same loop as `invoke` in apps/web/src/server/linux-vm/vm-browser.ts.
function rpc(input: Record<string, unknown>): Body {
  const parts: string[] = [];
  let body: Record<string, unknown> = input;
  for (let count = 0; count < 128; count += 1) {
    const output = run(
      [
        "docker",
        "exec",
        "-i",
        VM,
        "/usr/local/bin/node",
        "/opt/agentum-browser/helper.js",
      ],
      JSON.stringify(body)
    );
    const chunk = JSON.parse(output) as Chunk;
    parts.push(chunk.data);
    if (!chunk.next) {
      return JSON.parse(parts.join("")) as Body;
    }
    body = { id: chunk.next, op: "chunk" };
  }
  throw new Error("VM browser reply too large");
}

function fixture(): Promise<FixtureState> {
  const output = run([
    "docker",
    "exec",
    VM,
    "curl",
    "-sf",
    "--cacert",
    CA_IN_VM,
    `https://${HOST}/state`,
  ]);
  return Promise.resolve(JSON.parse(output) as FixtureState);
}

async function waitForSite() {
  for (let tries = 0; tries < 50; tries += 1) {
    const ok = spawnSync([
      "docker",
      "exec",
      VM,
      "curl",
      "-sf",
      "--cacert",
      CA_IN_VM,
      `https://${HOST}/state`,
    ]).success;
    if (ok) {
      return;
    }
    // biome-ignore lint/performance/noAwaitInLoops: polling the fixture until it listens
    await sleep(200);
  }
  throw new Error("login fixture did not start");
}

// The VM image has no procps. Sleep returns once Chromium is told to stop,
// so give it a moment to exit.
async function chromiumProcesses() {
  const script =
    "for p in /proc/[0-9]*; do readlink $p/exe; done | grep -c chrome || true";
  for (let tries = 0; tries < 25; tries += 1) {
    const count = Number(
      run(["docker", "exec", VM, "sh", "-c", script]).trim()
    );
    if (count === 0) {
      return 0;
    }
    // biome-ignore lint/performance/noAwaitInLoops: waiting for Chromium to exit
    await sleep(200);
  }
  return Number(run(["docker", "exec", VM, "sh", "-c", script]).trim());
}

const policy: NavigationPolicy = {
  approvedOrigins: [],
  newDestinations: false,
  visitedOrigins: [],
};
let scope: DriverScope = {
  agentId: "a",
  allowedOrigins: [],
  backend: "vm",
  conversationId: "c",
  generation: 1,
  grantEpoch: 0,
  location: "vm",
  machineId: null,
  mode: "private",
  profileId: null,
  runId: "r",
  stateId: "state",
  workspaceId: "w",
};
let saved: SavedBrowserState | undefined;

if (!spawnSync(["docker", "info"]).success) {
  console.log("NOT RUN vm login flow: needs docker (`docker info` failed)");
  process.exit(2);
}
let steps: Step[] = [];
try {
  certificates();
  start();
  await waitForSite();
  const opened = rpc({ op: "open", origins: [], scope });
  if (!opened.opened || "code" in opened.opened) {
    throw new Error(`open: ${JSON.stringify(opened)}`);
  }
  steps = await runLoginFlow(
    {
      call(command) {
        const { result } = rpc({
          command: {
            ...command,
            deadlineMs: Date.now() + 20_000,
            operationId: crypto.randomUUID(),
            scope: {
              backend: "vm",
              conversationId: scope.conversationId,
              generation: scope.generation,
              grantEpoch: 0,
              runId: scope.runId,
            },
          } as EngineCommand,
          op: "execute",
          policy,
          scope,
        });
        if (!result) {
          throw new Error("execute answered no result");
        }
        return Promise.resolve(result.outcome);
      },
      async idle() {
        // As VmSession does when the run ends and the VM goes to sleep:
        // release, save, sleep the supervisor, then the VM stops.
        rpc({ op: "release", scope });
        const reply = rpc({ op: "save", scope });
        if (!reply.state) {
          throw new Error(`save: ${JSON.stringify(reply.saved)}`);
        }
        saved = reply.state;
        rpc({ op: "sleep" });
        const left = await chromiumProcesses();
        if (left !== 0) {
          throw new Error(`${left} Chromium processes survived sleep`);
        }
        startVm();
        return `saved ${saved.tabs.length} tabs and ${saved.origins.length} origins, supervisor slept, VM replaced`;
      },
      resume() {
        const state = saved;
        if (!state) {
          throw new Error("nothing saved");
        }
        scope = { ...scope, runId: "r2" };
        const reopened = rpc({
          op: "open",
          origins: state.visitedOrigins,
          scope,
          state,
        });
        const { restore } = rpc({ op: "capabilities", scope });
        if (
          !reopened.opened ||
          "code" in reopened.opened ||
          reopened.opened.resumed ||
          restore !== "restored"
        ) {
          throw new Error(
            `reopen ${JSON.stringify(reopened)}, restore ${restore}, saved trimmed ${state.trimmed}`
          );
        }
        return Promise.resolve(`new supervisor, restore ${restore}`);
      },
    },
    {
      base: `https://${HOST}`,
      fixture,
      secret: { allowedHosts: [HOST], name: "BC10_LOGIN", value: password },
    }
  );
} catch (error) {
  steps.push({
    detail: error instanceof Error ? error.message : String(error),
    name: "setup",
    status: "fail",
  });
} finally {
  if (!keep) {
    cleanup();
  }
  rmSync(work, { force: true, recursive: true });
}
for (const { name, status, detail } of steps) {
  console.log(`${status.toUpperCase()} vm ${name}: ${detail}`);
}
process.exit(
  steps.length > 0 && steps.every((s) => s.status === "pass") ? 0 : 1
);
