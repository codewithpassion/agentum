#!/usr/bin/env bun
// B1 machine probe: does the Playwright-pinned Chromium start with
// `--remote-debugging-pipe` and its sandbox on, on this Linux host?
//
//   bun scripts/probes/browser/machine-sandbox.ts
//
// It launches the binary directly (Playwright would add --no-sandbox), talks
// CDP over descriptors 3 and 4, and proves the sandbox from the renderer's
// /proc entry and chrome://sandbox. On Ubuntu 24.04 the kernel refuses
// unprivileged user namespaces to binaries without an AppArmor profile
// (kernel.apparmor_restrict_unprivileged_userns=1). The spec answers that
// with a profile installed by `agentum setup`, which needs sudo, so this
// script never installs one. It reports whether a profile already covers the
// binary and prints the commands to add one.
import {
  closeSync,
  existsSync,
  readdirSync,
  readFileSync,
  readlinkSync,
} from "node:fs";
import { join } from "node:path";
import { sleep, spawn } from "bun";
import { Cdp } from "./lib/cdp.ts";
import { pipeTransport } from "./lib/pipe.ts";
import {
  errorText,
  osPipe,
  pinnedChromium,
  report,
  withTimeout,
  workDir,
} from "./lib/probe.ts";

const ID = "machine-pinned-chromium-pipe-sandbox";
const PRETTY_NAME = /^PRETTY_NAME="?([^"\n]*)"?/m;
const PPID = /^PPid:\s+(\d+)/m;
const SECCOMP = /^Seccomp:\s+(\d+)/m;
const WHITESPACE = /\s+/g;
const ADEQUATE = /You are adequately sandboxed/i;
const STDERR_INTEREST = /FATAL|ERROR|sandbox/i;
const SANDBOX_WORD = /sandbox/i;

function readOr(path: string, fallback: string): string {
  try {
    return readFileSync(path, "utf8").trim();
  } catch {
    return fallback;
  }
}

function osName(): string {
  const release = readOr("/etc/os-release", "");
  return PRETTY_NAME.exec(release)?.[1] ?? "unknown";
}

function profileCovers(executable: string): string[] {
  const folder = "/etc/apparmor.d";
  if (!existsSync(folder)) {
    return [];
  }
  const hits: string[] = [];
  for (const name of readdirSync(folder)) {
    const text = readOr(join(folder, name), "");
    if (text.includes(executable) || text.includes("ms-playwright")) {
      hits.push(name);
    }
  }
  return hits;
}

/** Child processes of `root` whose command line has `--type=<type>`. */
function processesOfType(root: number, type: string): number[] {
  const found: number[] = [];
  for (const entry of readdirSync("/proc")) {
    const pid = Number(entry);
    if (!Number.isInteger(pid)) {
      continue;
    }
    const cmdline = readOr(`/proc/${pid}/cmdline`, "").split("\0");
    if (!cmdline.includes(`--type=${type}`)) {
      continue;
    }
    let parent = pid;
    for (let hops = 0; hops < 6 && parent > 1; hops += 1) {
      const ppid = Number(PPID.exec(readOr(`/proc/${parent}/status`, ""))?.[1]);
      if (ppid === root) {
        found.push(pid);
        break;
      }
      parent = ppid;
    }
  }
  return found;
}

function sandboxFacts(pid: number): Record<string, unknown> {
  const status = readOr(`/proc/${pid}/status`, "");
  const ownUserNs = readlinkSync("/proc/self/ns/user");
  let userNs = "unreadable";
  let pidNs = "unreadable";
  try {
    userNs = readlinkSync(`/proc/${pid}/ns/user`);
    pidNs = readlinkSync(`/proc/${pid}/ns/pid`);
  } catch {
    // a process in its own user namespace can hide these from us
  }
  return {
    newPidNamespace: pidNs !== readlinkSync("/proc/self/ns/pid"),
    newUserNamespace: userNs !== ownUserNs,
    pid,
    seccomp: SECCOMP.exec(status)?.[1],
  };
}

async function main(): Promise<void> {
  const chromium = pinnedChromium();
  const host = {
    apparmorRestrictUserns: readOr(
      "/proc/sys/kernel/apparmor_restrict_unprivileged_userns",
      "n/a"
    ),
    chromiumRevision: chromium.revision,
    chromiumVersion: chromium.version,
    os: osName(),
    profilesMentioningBinary: profileCovers(chromium.executable),
  };
  if (process.platform !== "linux") {
    report({
      evidence: host,
      id: ID,
      status: "unverified",
      summary: "not a Linux host",
    });
    return;
  }
  if (!existsSync(chromium.executable)) {
    report({
      evidence: host,
      id: ID,
      status: "unverified",
      summary: `Chromium ${chromium.revision} not installed; run \`bunx playwright install chromium\` in apps/web`,
    });
    return;
  }

  // Chromium reads commands on its fd 3 and writes replies on its fd 4.
  const [chromeIn, toChrome] = osPipe();
  const [fromChrome, chromeOut] = osPipe();
  const profile = workDir("machine-sandbox", `profile-${Date.now()}`);
  const child = spawn(
    [
      chromium.executable,
      "--headless=new",
      "--remote-debugging-pipe",
      `--user-data-dir=${profile}`,
      "--no-first-run",
      "--no-default-browser-check",
      "about:blank",
    ],
    { stdio: ["ignore", "ignore", "pipe", chromeIn, chromeOut] }
  );
  closeSync(chromeIn);
  closeSync(chromeOut);
  const stderrText = new Response(child.stderr).text();
  const cdp = new Cdp(pipeTransport(toChrome, fromChrome));
  try {
    const version = await withTimeout(
      Promise.race([
        cdp.send("Browser.getVersion"),
        child.exited.then((code) => {
          throw new Error(`Chromium exited with code ${code} before answering`);
        }),
      ]),
      20_000,
      "Browser.getVersion"
    );
    const { targetId } = (await cdp.send("Target.createTarget", {
      url: "chrome://sandbox",
    })) as {
      targetId: string;
    };
    const { sessionId } = (await cdp.send("Target.attachToTarget", {
      flatten: true,
      targetId,
    })) as { sessionId: string };
    await sleep(1500);
    const page = (await cdp.send(
      "Runtime.evaluate",
      { expression: "document.body.innerText", returnByValue: true },
      sessionId
    )) as { result: { value?: string } };
    const sandboxPage = (page.result.value ?? "")
      .replace(WHITESPACE, " ")
      .slice(0, 600);
    const renderers = processesOfType(child.pid, "renderer").map(sandboxFacts);
    const sandboxed =
      renderers.length > 0 &&
      renderers.every(
        (facts) =>
          facts.seccomp === "2" &&
          (facts.newUserNamespace || facts.newPidNamespace)
      ) &&
      ADEQUATE.test(sandboxPage);
    report({
      evidence: { ...host, browser: version.product, renderers, sandboxPage },
      id: ID,
      status: sandboxed ? "pass" : "fail",
      summary: sandboxed
        ? `Chromium ${chromium.revision} runs over the pipe with the sandbox on (seccomp-bpf and namespaces in every renderer)`
        : "Chromium started over the pipe but the sandbox is not fully on",
    });
  } catch (error) {
    child.kill();
    const stderr = (await stderrText)
      .split("\n")
      .filter((line) => STDERR_INTEREST.test(line))
      .slice(0, 6);
    const denied = stderr.some((line) => SANDBOX_WORD.test(line));
    report({
      evidence: {
        ...host,
        error: errorText(error),
        stderr,
        toAddAProfile: [
          `sudo tee /etc/apparmor.d/agentum-chromium <<'EOF'\nabi <abi/4.0>,\ninclude <tunables/global>\nprofile agentum-chromium ${chromium.executable} flags=(unconfined) {\n  userns,\n  include if exists <local/agentum-chromium>\n}\nEOF`,
          "sudo apparmor_parser -r /etc/apparmor.d/agentum-chromium",
        ],
      },
      id: ID,
      status:
        denied && host.profilesMentioningBinary.length === 0
          ? "unverified"
          : "fail",
      summary:
        denied && host.profilesMentioningBinary.length === 0
          ? "without an AppArmor profile the kernel refuses the sandbox (expected on Ubuntu 24.04); the profiled case needs sudo and was not run"
          : "Chromium did not start over the pipe with the sandbox on",
    });
  } finally {
    cdp.close();
    child.kill();
    await child.exited;
  }
}

await main();
