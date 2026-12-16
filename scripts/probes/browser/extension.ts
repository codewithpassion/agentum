#!/usr/bin/env bun
// B1 shared-tab probes: a real MV3 extension in Chrome for Testing.
//
//   bun scripts/probes/browser/extension.ts
//
// Chrome for Testing (the Playwright-pinned build) runs headed on a private
// Xvfb display with a throwaway profile, because branded Chrome ignores
// --load-extension. The extension has a fixed `key`, so its ID is known, and
// a compiled native host is registered in the profile's own
// NativeMessagingHosts folder. A second host manifest lists a different
// extension ID. The extension's service worker (extension/background.ts) runs
// the probes and hands its results to the host, which writes them to a file.
import { generateKeyPairSync } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  build,
  CryptoHasher,
  file,
  type Subprocess,
  serve,
  sleep,
  spawn,
} from "bun";
import {
  errorText,
  hasCommand,
  pinnedChromium,
  report,
  workDir,
} from "./lib/probe.ts";

const IDS = {
  download: "extension-response-stage-download-blocking",
  framing: "extension-native-messaging-framing",
  hidden: "extension-hidden-tab-capture",
  upload: "extension-dom-setfileinputfiles",
  wrongId: "extension-wrong-extension-id-rejected",
} as const;
const HOST_NAME = "io.agentum.browser_probe";
const WRONG_HOST_NAME = "io.agentum.browser_probe_wrong";
const CAPTURE_COLOR: [number, number, number] = [255, 0, 128];
const HOST_TO_CHROME_LIMIT = 1024 * 1024;

function extensionKey(): { id: string; key: string } {
  const { publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const der = publicKey.export({ format: "der", type: "spki" });
  const hex = new CryptoHasher("sha256").update(der).digest("hex").slice(0, 32);
  const id = [...hex]
    .map((digit) => String.fromCharCode(97 + Number.parseInt(digit, 16)))
    .join("");
  return { id, key: der.toString("base64") };
}

function freeDisplay(): number {
  for (let display = 140; display < 200; display += 1) {
    if (
      !(
        existsSync(`/tmp/.X${display}-lock`) ||
        existsSync(`/tmp/.X11-unix/X${display}`)
      )
    ) {
      return display;
    }
  }
  throw new Error("no free X display between :140 and :199");
}

function fixtures(uploadName: string) {
  const html = (body: string) =>
    new Response(body, { headers: { "content-type": "text/html" } });
  return serve({
    fetch(request) {
      const url = new URL(request.url);
      switch (url.pathname) {
        case "/upload":
          return html(
            `<title>waiting</title><input type=file id=file onchange="document.title=this.files[0].name+':'+this.files[0].size">`
          );
        case "/download":
          return html(
            `<a id=blocked href="/file.bin?n=blocked">blocked</a> <a id=control href="/file.bin?n=control">control</a>`
          );
        case "/file.bin":
          return new Response("probe download body", {
            headers: {
              "content-disposition": `attachment; filename="probe-${url.searchParams.get("n")}.bin"`,
              "content-type": "application/octet-stream",
            },
          });
        case "/capture":
          return html(
            "<style>html,body{margin:0;height:100%;background:rgb(0,128,255)}</style>hidden tab"
          );
        case "/front":
          return html(
            "<style>html,body{margin:0;height:100%;background:rgb(240,240,240)}</style>front tab"
          );
        default:
          return new Response(`not found: ${uploadName}`, { status: 404 });
      }
    },
    hostname: "127.0.0.1",
    port: 0,
  });
}

async function prepare(
  folder: string,
  base: string,
  extension: { id: string; key: string }
) {
  const extDir = join(folder, "ext");
  const profile = join(folder, "profile");
  const downloads = join(folder, "downloads");
  for (const path of [extDir, profile, downloads]) {
    rmSync(path, { force: true, recursive: true });
    mkdirSync(path, { recursive: true });
  }
  const bundled = await build({
    entrypoints: [join(import.meta.dir, "extension/background.ts")],
    outdir: extDir,
    target: "browser",
  });
  if (!bundled.success) {
    throw new Error("could not bundle the extension");
  }
  const uploadPath = join(folder, "upload.txt");
  writeFileSync(uploadPath, "upload probe body\n");
  writeFileSync(
    join(extDir, "manifest.json"),
    JSON.stringify({
      background: { service_worker: "background.js" },
      host_permissions: ["http://127.0.0.1/*"],
      key: extension.key,
      manifest_version: 3,
      name: "Agentum B1 probe",
      permissions: ["debugger", "downloads", "nativeMessaging", "tabs"],
      version: "0.0.1",
    })
  );
  writeFileSync(
    join(extDir, "config.json"),
    JSON.stringify({
      base,
      captureColor: CAPTURE_COLOR,
      hostName: HOST_NAME,
      uploadPath,
      wrongHostName: WRONG_HOST_NAME,
    })
  );

  const hostBinary = join(folder, "host-ok");
  const compiled = spawn(
    [
      "bun",
      "build",
      "--compile",
      join(import.meta.dir, "extension/host.ts"),
      "--outfile",
      hostBinary,
    ],
    { stderr: "pipe", stdout: "pipe" }
  );
  if ((await compiled.exited) !== 0) {
    throw new Error(
      `could not compile the native host: ${await new Response(compiled.stderr).text()}`
    );
  }
  const wrongBinary = join(folder, "host-wrong");
  copyFileSync(hostBinary, wrongBinary);
  spawn(["chmod", "+x", wrongBinary]);
  const hosts = join(profile, "NativeMessagingHosts");
  mkdirSync(hosts, { recursive: true });
  const manifest = (name: string, path: string, origin: string) =>
    JSON.stringify({
      allowed_origins: [`chrome-extension://${origin}/`],
      description: "probe",
      name,
      path,
      type: "stdio",
    });
  writeFileSync(
    join(hosts, `${HOST_NAME}.json`),
    manifest(HOST_NAME, hostBinary, extension.id)
  );
  writeFileSync(
    join(hosts, `${WRONG_HOST_NAME}.json`),
    manifest(WRONG_HOST_NAME, wrongBinary, extensionKey().id)
  );
  mkdirSync(join(profile, "Default"), { recursive: true });
  writeFileSync(
    join(profile, "Default", "Preferences"),
    JSON.stringify({
      download: { default_directory: downloads, prompt_for_download: false },
    })
  );
  return { downloads, extDir, profile, uploadPath };
}

function launchChrome(
  executable: string,
  display: number,
  paths: { extDir: string; profile: string },
  folder: string,
  sandbox: boolean
): Subprocess {
  const flags = [
    `--user-data-dir=${paths.profile}`,
    `--load-extension=${paths.extDir}`,
    `--disable-extensions-except=${paths.extDir}`,
    "--disable-features=DisableLoadExtensionCommandLineSwitch",
    "--no-first-run",
    "--no-default-browser-check",
    // A locked desktop keyring stalls the network stack on cookie encryption.
    "--password-store=basic",
    "--window-size=1200,900",
    "about:blank",
  ];
  if (!sandbox) {
    flags.push("--no-sandbox");
  }
  return spawn([executable, ...flags], {
    env: {
      ...process.env,
      DISPLAY: `:${display}`,
      PROBE_EXTENSION_DIR: folder,
    },
    stderr: file(
      join(folder, `chrome-${sandbox ? "sandbox" : "nosandbox"}.log`)
    ),
    stdout: "ignore",
  });
}

async function waitForFile(path: string, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(path)) {
      return true;
    }
    // biome-ignore lint/performance/noAwaitInLoops: polling a file
    await sleep(500);
  }
  return false;
}

type Result = Record<string, unknown>;
type Results = Record<string, Result>;

interface Verdict {
  evidence?: Result;
  failed: string;
  ok: boolean;
  passed: string;
}

interface Context {
  downloaded: string[];
  spawns: string[];
  uploadPath: string;
}

const CHECKS: [
  string,
  string,
  (result: Result, context: Context) => Verdict,
][] = [
  [
    "framing",
    IDS.framing,
    (result) => {
      const toHost = (result.toHost ?? []) as {
        reply?: { length?: number };
        sent: number;
      }[];
      const under = result.fromHostUnder as
        | { reply?: { payload?: number } }
        | undefined;
      const over = result.fromHostOver as { disconnected?: string } | undefined;
      return {
        failed: "native messaging framing did not behave as documented",
        ok:
          toHost.length > 0 &&
          toHost.every((entry) => entry.reply?.length === entry.sent) &&
          under?.reply?.payload === HOST_TO_CHROME_LIMIT - 64 &&
          typeof over?.disconnected === "string",
        passed:
          "length-prefixed JSON round-trips both ways (up to 4 MiB to the host); a host message over 1 MiB drops the port",
      };
    },
  ],
  [
    "wrongId",
    IDS.wrongId,
    (result, { spawns }) => {
      const spawned = spawns.some((line) => line.includes("host-wrong"));
      return {
        evidence: { wrongHostSpawned: spawned },
        failed:
          "a host manifest with another extension ID was not refused cleanly",
        ok: typeof result.disconnected === "string" && !spawned,
        passed:
          "Chrome refuses a host whose manifest lists another extension ID and never starts it",
      };
    },
  ],
  [
    "setFileInputFiles",
    IDS.upload,
    (result, { uploadPath }) => {
      const expected = `upload.txt:${readFileSync(uploadPath).length}`;
      return {
        evidence: { expected },
        failed:
          "DOM.setFileInputFiles through chrome.debugger did not set the file",
        ok: result.pageSaw === expected,
        passed:
          "DOM.setFileInputFiles through chrome.debugger sets a local file on the page's input",
      };
    },
  ],
  [
    "downloadBlocking",
    IDS.download,
    (result, { downloaded }) => {
      const paused = (result.paused ?? []) as { action: string; url: string }[];
      return {
        evidence: { downloadFolder: downloaded },
        failed:
          "Response-stage failing did not stop the download, or the control did not download",
        ok:
          paused.some(
            (entry) =>
              entry.action === "failed" && entry.url.includes("n=blocked")
          ) &&
          !downloaded.includes("probe-blocked.bin") &&
          downloaded.includes("probe-control.bin"),
        passed:
          "failing an attachment at the Response stage stops the download; the control link downloads",
      };
    },
  ],
  [
    "hiddenTabCapture",
    IDS.hidden,
    (result) => {
      const pixel = (result.centerPixel ?? []) as number[];
      const colorMatches = CAPTURE_COLOR.every(
        (value, index) => Math.abs((pixel[index] ?? -999) - value) <= 8
      );
      return {
        failed:
          "a background tab could not be captured through chrome.debugger",
        ok:
          result.visibilityState === "hidden" &&
          colorMatches &&
          !result.timedOut,
        passed:
          "Page.captureScreenshot through chrome.debugger captures a background tab, including a repaint made while hidden",
      };
    },
  ],
];

function judge(results: Results, context: Context, sandbox: boolean): void {
  for (const [name, id, check] of CHECKS) {
    const result = results[name];
    if (!result || typeof result.crashed === "string") {
      report({
        evidence: { chromeSandbox: sandbox },
        id,
        status: "unverified",
        summary: `the probe harness failed: ${String(result?.crashed ?? "no result")}`,
      });
      continue;
    }
    const verdict = check(result, context);
    report({
      evidence: { chromeSandbox: sandbox, ...result, ...verdict.evidence },
      id,
      status: verdict.ok ? "pass" : "fail",
      summary: verdict.ok ? verdict.passed : verdict.failed,
    });
  }
}

function unverifiedAll(reason: string): void {
  for (const id of Object.values(IDS)) {
    report({ evidence: {}, id, status: "unverified", summary: reason });
  }
}

async function main(): Promise<void> {
  const chromium = pinnedChromium();
  if (!existsSync(chromium.executable)) {
    unverifiedAll(
      `Chrome for Testing ${chromium.revision} not installed; run \`bunx playwright install chromium\` in apps/web`
    );
    return;
  }
  if (!hasCommand("Xvfb")) {
    unverifiedAll(
      "Xvfb is not installed, and the extension needs a headed Chrome"
    );
    return;
  }
  const folder = workDir("extension");
  for (const name of ["result.json", "spawns.log"]) {
    rmSync(join(folder, name), { force: true });
  }
  const extension = extensionKey();
  const server = fixtures("upload.txt");
  const paths = await prepare(
    folder,
    `http://127.0.0.1:${server.port}`,
    extension
  );
  const display = freeDisplay();
  const xvfb = spawn(
    ["Xvfb", `:${display}`, "-screen", "0", "1280x1000x24", "-nolisten", "tcp"],
    {
      stderr: "ignore",
      stdout: "ignore",
    }
  );
  await sleep(1000);
  let sandbox = true;
  let chrome = launchChrome(
    chromium.executable,
    display,
    paths,
    folder,
    sandbox
  );
  try {
    const diedEarly = await Promise.race([
      chrome.exited.then(() => true),
      sleep(4000).then(() => false),
    ]);
    if (diedEarly) {
      sandbox = false;
      chrome = launchChrome(
        chromium.executable,
        display,
        paths,
        folder,
        sandbox
      );
    }
    const resultPath = join(folder, "result.json");
    if (!(await waitForFile(resultPath, 150_000))) {
      unverifiedAll(
        "the probe extension never reported; check that Chrome for Testing loads --load-extension here"
      );
      return;
    }
    const results = JSON.parse(readFileSync(resultPath, "utf8")) as Results;
    const spawns = readFileSync(join(folder, "spawns.log"), "utf8")
      .split("\n")
      .filter(Boolean);
    judge(
      results,
      {
        downloaded: readdirSync(paths.downloads),
        spawns,
        uploadPath: paths.uploadPath,
      },
      sandbox
    );
  } finally {
    chrome.kill();
    await chrome.exited;
    xvfb.kill();
    server.stop(true);
  }
}

try {
  await main();
} catch (error) {
  unverifiedAll(`the extension probe harness failed: ${errorText(error)}`);
}
