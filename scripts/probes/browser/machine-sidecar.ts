#!/usr/bin/env bun
// B1 machine probe: can a `bun build --compile` sidecar adopt the pipe
// descriptors its launcher inherited, the way Rust will hand them over?
//
//   bun scripts/probes/browser/machine-sidecar.ts
//
// This script plays the Rust daemon. It makes two anonymous pipes, launches
// Chromium with `--remote-debugging-pipe` on its fds 3 and 4, closes its own
// copies of Chromium's ends, then starts the compiled sidecar with the other
// two ends as the sidecar's fds 3 and 4. The sidecar drives Chromium through
// them, including a multi-megabyte screenshot reply. The question is only the
// descriptor hand-over, so if this host refuses the sandbox (see
// machine-sandbox.ts) Chromium runs with --no-sandbox here and the evidence
// says so.
import { closeSync, existsSync } from "node:fs";
import { join } from "node:path";
import { sleep, spawn } from "bun";
import {
  errorText,
  osPipe,
  pinnedChromium,
  report,
  withTimeout,
  workDir,
} from "./lib/probe.ts";

const ID = "machine-sidecar-adopts-pipe-fds";

async function buildSidecar(): Promise<string> {
  const outfile = join(workDir("machine-sidecar"), "sidecar");
  const build = spawn(
    [
      "bun",
      "build",
      "--compile",
      join(import.meta.dir, "sidecar/sidecar.ts"),
      "--outfile",
      outfile,
    ],
    { stderr: "pipe", stdout: "pipe" }
  );
  if ((await build.exited) !== 0) {
    throw new Error(
      `bun build --compile failed: ${await new Response(build.stderr).text()}`
    );
  }
  return outfile;
}

function launchChromium(executable: string, sandbox: boolean) {
  const [chromeIn, toChrome] = osPipe();
  const [fromChrome, chromeOut] = osPipe();
  const flags = [
    "--headless=new",
    "--remote-debugging-pipe",
    `--user-data-dir=${workDir("machine-sidecar", `profile-${Date.now()}`)}`,
    "--no-first-run",
    "about:blank",
  ];
  if (!sandbox) {
    flags.push("--no-sandbox");
  }
  const child = spawn([executable, ...flags], {
    stdio: ["ignore", "ignore", "ignore", chromeIn, chromeOut],
  });
  closeSync(chromeIn);
  closeSync(chromeOut);
  return { child, fromChrome, toChrome };
}

async function main(): Promise<void> {
  const chromium = pinnedChromium();
  if (!existsSync(chromium.executable)) {
    report({
      evidence: { revision: chromium.revision },
      id: ID,
      status: "unverified",
      summary: `Chromium ${chromium.revision} not installed; run \`bunx playwright install chromium\` in apps/web`,
    });
    return;
  }
  const sidecarPath = await buildSidecar();

  let sandbox = true;
  let browser = launchChromium(chromium.executable, sandbox);
  const diedEarly = await Promise.race([
    browser.child.exited.then(() => true),
    sleep(3000).then(() => false),
  ]);
  if (diedEarly) {
    closeSync(browser.toChrome);
    closeSync(browser.fromChrome);
    sandbox = false;
    browser = launchChromium(chromium.executable, sandbox);
  }

  const sidecar = spawn([sidecarPath], {
    stdio: ["ignore", "pipe", "pipe", browser.toChrome, browser.fromChrome],
  });
  closeSync(browser.toChrome);
  closeSync(browser.fromChrome);
  try {
    const code = await withTimeout(sidecar.exited, 60_000, "sidecar");
    const out = (await new Response(sidecar.stdout).text()).trim();
    const seen = JSON.parse(out.split("\n").at(-1) ?? "{}") as Record<
      string,
      unknown
    >;
    const passed = code === 0 && seen.ok === true;
    report({
      evidence: {
        ...seen,
        chromiumRevision: chromium.revision,
        sandbox,
        sidecarExit: code,
      },
      id: ID,
      status: passed ? "pass" : "fail",
      summary: passed
        ? `the compiled sidecar drove Chromium over inherited fds 3 and 4, including a ${seen.screenshotBase64Bytes} byte reply`
        : "the compiled sidecar could not drive Chromium over inherited fds 3 and 4",
    });
  } catch (error) {
    report({
      evidence: {
        chromiumRevision: chromium.revision,
        error: errorText(error),
        sandbox,
      },
      id: ID,
      status: "fail",
      summary:
        "the compiled sidecar could not drive Chromium over inherited fds 3 and 4",
    });
  } finally {
    sidecar.kill();
    browser.child.kill();
    await browser.child.exited;
  }
}

await main();
