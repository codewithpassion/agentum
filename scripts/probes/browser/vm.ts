#!/usr/bin/env bun
// B1 VM probes, run in a local docker build of the VM image.
//
//   bun scripts/probes/browser/vm.ts
//
// It builds apps/web/container/Dockerfile unchanged, then vm/Dockerfile on
// top (libnss3-tools, /opt/ms-playwright, the agentum-browser user), and runs
// vm/in-container.ts in a fresh container: sandbox as agentum-browser, NSS
// trust with certutil, a proxy per browser context with a WebSocket, and
// memory per context. Local docker is not Cloudflare's container runtime. If
// docker's default seccomp filter stops the sandbox, the script reruns with
// only that filter off and says so; it never uses --privileged or
// --no-sandbox. The intercepted-hosts probe needs Cloudflare's outbound
// intercept and is always unverified here.
import { join } from "node:path";
import { spawn, write } from "bun";
import {
  errorText,
  hasCommand,
  REPO_ROOT,
  report,
  workDir,
} from "./lib/probe.ts";

const BASE_TAG = "agentum-bc0-vm-base:probe";
const PROBE_TAG = "agentum-bc0-vm:probe";
const IDS = {
  intercept: "vm-intercepted-hosts-through-proxy",
  memory: "vm-memory-per-context",
  nss: "vm-nss-trust-certutil",
  proxy: "vm-per-context-proxy-websocket",
  sandbox: "vm-sandbox-as-agentum-browser",
} as const;

interface Line {
  evidence: Record<string, unknown>;
  id: string;
  status: "pass" | "fail";
  summary: string;
}

async function docker(
  args: string[],
  log: string
): Promise<{ code: number; out: string }> {
  const child = spawn(["docker", ...args], { stderr: "pipe", stdout: "pipe" });
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  await write(join(workDir("vm", "logs"), log), `${out}\n${err}`);
  return { code, out };
}

async function runProbes(securityOpts: string[]): Promise<Map<string, Line>> {
  const name = `agentum-bc0-vm-probe-${Date.now()}`;
  const { out } = await docker(
    [
      "run",
      "--rm",
      "--name",
      name,
      ...securityOpts,
      PROBE_TAG,
      "bun",
      "/opt/agentum-browser-probe/vm/in-container.ts",
    ],
    `${name}.log`
  );
  const lines = new Map<string, Line>();
  for (const raw of out.split("\n")) {
    if (raw.startsWith("{")) {
      const line = JSON.parse(raw) as Line;
      lines.set(line.id, line);
    }
  }
  return lines;
}

function unverifiedAll(reason: string): void {
  for (const id of Object.values(IDS)) {
    report({ evidence: {}, id, status: "unverified", summary: reason });
  }
}

async function main(): Promise<void> {
  if (!hasCommand("docker")) {
    unverifiedAll("docker is not installed on this host");
    return;
  }
  if ((await docker(["info"], "docker-info.log")).code !== 0) {
    unverifiedAll("docker is installed but its daemon is not reachable");
    return;
  }
  const base = await docker(
    [
      "build",
      "-t",
      BASE_TAG,
      "-f",
      join(REPO_ROOT, "apps/web/container/Dockerfile"),
      REPO_ROOT,
    ],
    "build-base.log"
  );
  const probe = await docker(
    [
      "build",
      "--build-arg",
      `BASE=${BASE_TAG}`,
      "-t",
      PROBE_TAG,
      "-f",
      join(import.meta.dir, "vm/Dockerfile"),
      import.meta.dir,
    ],
    "build-probe.log"
  );
  if (base.code !== 0 || probe.code !== 0) {
    unverifiedAll(
      `the VM image did not build here (see ${workDir("vm", "logs")})`
    );
    return;
  }

  const strict = await runProbes([]);
  let lines = strict;
  let relaxed = false;
  const strictSandbox = strict.get(IDS.sandbox);
  if (strictSandbox?.status !== "pass") {
    relaxed = true;
    lines = await runProbes(["--security-opt", "seccomp=unconfined"]);
  }

  const sandbox = lines.get(IDS.sandbox);
  if (relaxed && sandbox?.status === "pass") {
    report({
      evidence: {
        defaultDocker: strictSandbox?.evidence,
        seccompUnconfined: sandbox.evidence,
      },
      id: IDS.sandbox,
      status: "unverified",
      summary:
        "docker's default seccomp filter refuses the sandbox's namespaces; with only that filter off Chromium runs as agentum-browser fully sandboxed. Cloudflare's container runtime not tested",
    });
  } else {
    report(
      sandbox
        ? {
            ...sandbox,
            evidence: { ...sandbox.evidence, seccompUnconfined: relaxed },
          }
        : {
            evidence: {},
            id: IDS.sandbox,
            status: "fail",
            summary: "no result from the container",
          }
    );
  }
  for (const id of [IDS.nss, IDS.proxy, IDS.memory]) {
    const line = lines.get(id);
    report(
      line
        ? {
            ...line,
            evidence: { ...line.evidence, seccompUnconfined: relaxed },
          }
        : {
            evidence: {},
            id,
            status: "fail",
            summary: "no result from the container",
          }
    );
  }
  report({
    evidence: {},
    id: IDS.intercept,
    status: "unverified",
    summary:
      "needs Cloudflare's container outbound intercept, which local docker does not have; run it in a deployed VM",
  });
}

try {
  await main();
} catch (error) {
  unverifiedAll(`the VM probe harness failed: ${errorText(error)}`);
}
