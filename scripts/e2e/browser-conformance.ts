#!/usr/bin/env bun
// The browser engine conformance suite (`packages/browser-engine/conformance`)
// on every host this computer can reach. Prints one line per host:
// `<host>: pass`, `<host>: fail: <reason>` or `<host>: not run: <what is
// missing>`, then exits 1 if any host failed.
//
// Hosts:
//   local           engine over a Chromium CDP pipe (bun test)
//   browser-run     engine over the Durable Object's WebSocket transport and
//                   storage tracker, against a local Chromium. The live
//                   Browser Run binding needs a deployed Worker (see below).
//   machine         Chromium with the daemon's flags, the sidecar's pipe and
//                   upload staging (scripts/e2e/browser/sidecar-conformance.ts)
//   vm              the VM image built from apps/web/container/Dockerfile,
//                   sandboxed Chromium as agentum-browser, the supervisor's
//                   context, proxy and staging (scripts/e2e/browser/vm-conformance.ts)
//   extension       the real extension in Chrome for Testing with the real
//                   agentum native host (scripts/e2e/browser-extension.ts)
//
// Needs: Playwright's pinned Chromium (`bunx playwright install chromium` in
// apps/web), OpenSSL, docker for `vm`, Xvfb and cargo for `extension`.
// The VM container runs with `--security-opt seccomp=unconfined`, which
// Chromium's sandbox needs under docker's default profile (BC.0); that is a
// test setting only. Downloads nothing beyond `docker build`'s base images.
//
// Run from the repo root:
//   bun scripts/e2e/browser-conformance.ts [--only local,vm] [--work <dir>]
import { existsSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { env, spawn, spawnSync, which, write } from "bun";
import { pinnedChromium } from "./../probes/browser/lib/probe.ts";

const REPO = resolve(import.meta.dir, "../..");
const IMAGE = "agentum-browser-conformance-vm:local";
const HOSTS = ["local", "browser-run", "machine", "vm", "extension"] as const;
type Host = (typeof HOSTS)[number];

const { values } = parseArgs({
  options: {
    only: { type: "string" },
    work: {
      default: join(env.TMPDIR ?? "/tmp", "agentum-browser-conformance"),
      type: "string",
    },
  },
});
const only = values.only?.split(",") ?? [...HOSTS];
const { work } = values;
mkdirSync(work, { recursive: true });

interface Verdict {
  detail?: string;
  status: "pass" | "fail" | "not run";
}
// bun test's summary lines for a host that skipped or ran nothing.
const NOTHING_RAN = /^\s*0 pass$|^\s*[1-9]\d* skip$/m;

async function run(
  host: Host,
  command: string[],
  options: { cwd?: string; env?: Record<string, string> } = {}
): Promise<Verdict> {
  const log = join(work, `${host}.log`);
  const child = spawn(command, {
    cwd: options.cwd ?? REPO,
    env: { ...env, ...options.env },
    stderr: "pipe",
    stdout: "pipe",
  });
  const [out, err] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  const code = await child.exited;
  await write(log, `${out}\n${err}`);
  const text = `${out}\n${err}`;
  if (code !== 0) {
    return { detail: `exit ${code}, log ${log}`, status: "fail" };
  }
  // bun test reports a skipped host as passing; never count that.
  if (NOTHING_RAN.test(text)) {
    return { detail: `skipped, log ${log}`, status: "fail" };
  }
  return { detail: `log ${log}`, status: "pass" };
}

function has(command: string) {
  return which(command) !== null;
}

function chromium(): string | null {
  try {
    const path = env.CHROMIUM_PATH ?? pinnedChromium().executable;
    return existsSync(path) ? path : null;
  } catch {
    return null;
  }
}

async function vm(): Promise<Verdict> {
  if (!(has("docker") && spawnSync(["docker", "info"]).success)) {
    return { detail: "docker is not available", status: "not run" };
  }
  const build = spawnSync(
    [
      "docker",
      "build",
      "-f",
      "apps/web/container/Dockerfile",
      "-t",
      IMAGE,
      ".",
    ],
    { cwd: REPO, stderr: "pipe", stdout: "pipe" }
  );
  await write(
    join(work, "vm-build.log"),
    `${build.stdout.toString()}\n${build.stderr.toString()}`
  );
  if (!build.success) {
    return {
      detail: `docker build failed, log ${join(work, "vm-build.log")}`,
      status: "fail",
    };
  }
  return run("vm", [
    "docker",
    "run",
    "--rm",
    "--security-opt",
    "seccomp=unconfined",
    "-v",
    `${REPO}:/repo:ro`,
    "-w",
    "/repo",
    IMAGE,
    "bun",
    "scripts/e2e/browser/vm-conformance.ts",
  ]);
}

async function check(host: Host): Promise<Verdict> {
  const binary = chromium();
  const needsChromium = host !== "vm";
  if (needsChromium && !binary) {
    return {
      detail:
        "Playwright's pinned Chromium is missing (bunx playwright install chromium in apps/web)",
      status: "not run",
    };
  }
  if (!has("openssl")) {
    return { detail: "openssl is missing", status: "not run" };
  }
  const chromiumEnv = binary ? { CHROMIUM_PATH: binary } : {};
  switch (host) {
    case "local":
      return await run(
        host,
        ["bun", "test", "conformance/local.test.ts", "--timeout", "120000"],
        { cwd: join(REPO, "packages/browser-engine"), env: chromiumEnv }
      );
    case "browser-run":
      return await run(
        host,
        [
          "bun",
          "test",
          "src/server/browser/browser-run-conformance.test.ts",
          "--timeout",
          "120000",
        ],
        { cwd: join(REPO, "apps/web"), env: chromiumEnv }
      );
    case "machine":
      return await run(
        host,
        ["bun", "scripts/e2e/browser/sidecar-conformance.ts"],
        { env: chromiumEnv }
      );
    case "vm":
      return await vm();
    case "extension":
      if (!(has("Xvfb") && has("cargo"))) {
        return { detail: "needs Xvfb and cargo", status: "not run" };
      }
      return await run(host, [
        "bun",
        "scripts/e2e/browser-extension.ts",
        // A short path: the daemon's Unix socket lives under it (SUN_LEN).
        "--work",
        join(env.TMPDIR ?? "/tmp", "agentum-browser-ext"),
      ]);
    default:
      return { detail: "unknown host", status: "fail" };
  }
}

let failed = false;
for (const host of HOSTS) {
  if (!only.includes(host)) {
    continue;
  }
  // biome-ignore lint/performance/noAwaitInLoops: hosts share ports and CPU; one at a time
  const verdict = await check(host);
  failed ||= verdict.status === "fail";
  console.log(
    `${host}: ${verdict.status}${verdict.detail ? `: ${verdict.detail}` : ""}`
  );
}
console.log(
  "browser-run-live: not run: needs a deployed Worker with the BROWSER binding and the BROWSER_RUN_CONVERSATION Durable Object. Run the end-to-end flow against staging (docs/reviews/tasks/BC.10.md)."
);
process.exit(failed ? 1 : 0);
