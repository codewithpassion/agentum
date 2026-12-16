// Shared helpers for the B1 browser probes: where they write, how they report,
// which Chromium they run and how they hand pipe descriptors to children.

import { dlopen, FFIType, ptr } from "bun:ffi";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { which } from "bun";

export const REPO_ROOT = resolve(import.meta.dir, "../../../..");

/** Scratch space for profiles, builds and logs. Never inside the repo. */
export const WORK_DIR =
  process.env.PROBE_WORK_DIR ?? join(tmpdir(), "agentum-browser-probes");

export type Status = "pass" | "fail" | "unverified";

export interface ProbeResult {
  evidence: Record<string, unknown>;
  id: string;
  status: Status;
  summary: string;
}

/** Prints one line per probe and keeps the evidence as JSON in the work folder. */
export function report(result: ProbeResult): ProbeResult {
  const line =
    result.status === "unverified"
      ? `${result.id}: unverified: ${result.summary}`
      : `${result.id}: ${result.status}: ${result.summary}`;
  console.log(line);
  const folder = join(WORK_DIR, "results");
  mkdirSync(folder, { recursive: true });
  writeFileSync(
    join(folder, `${result.id}.json`),
    `${JSON.stringify(result, null, 2)}\n`
  );
  return result;
}

export function workDir(...parts: string[]): string {
  const folder = join(WORK_DIR, ...parts);
  mkdirSync(folder, { recursive: true });
  return folder;
}

/** The Chromium revision and executable pinned by the repo's Playwright. */
export function pinnedChromium(): {
  executable: string;
  revision: string;
  version: string;
} {
  const fromWeb = createRequire(join(REPO_ROOT, "apps/web/package.json"));
  const fromTest = createRequire(
    fromWeb.resolve("@playwright/test/package.json")
  );
  const fromPlaywright = createRequire(
    fromTest.resolve("playwright/package.json")
  );
  const browsersJson = join(
    dirname(fromPlaywright.resolve("playwright-core/package.json")),
    "browsers.json"
  );
  const { browsers } = JSON.parse(readFileSync(browsersJson, "utf8")) as {
    browsers: { browserVersion: string; name: string; revision: string }[];
  };
  const chromium = browsers.find((entry) => entry.name === "chromium");
  if (!chromium) {
    throw new Error("playwright-core lists no chromium");
  }
  const root =
    process.env.PLAYWRIGHT_BROWSERS_PATH ??
    join(homedir(), ".cache", "ms-playwright");
  return {
    executable: join(
      root,
      `chromium-${chromium.revision}`,
      "chrome-linux64",
      "chrome"
    ),
    revision: chromium.revision,
    version: chromium.browserVersion,
  };
}

export function hasCommand(name: string): boolean {
  return which(name) !== null;
}

export function freePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => {
        if (address && typeof address === "object") {
          resolvePort(address.port);
        } else {
          reject(new Error("no port"));
        }
      });
    });
  });
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  what: string
): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_, reject) =>
      setTimeout(
        () => reject(new Error(`${what} timed out after ${ms} ms`)),
        ms
      )
    ),
  ]);
}

// Anonymous pipes through libc, so a launcher can hand exact descriptors to a
// child the way the Rust daemon will.
const libc = dlopen("libc.so.6", {
  pipe2: { args: [FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
});
const O_CLOEXEC = 0o200_0000;

/** Returns `[readEnd, writeEnd]`, close-on-exec so only an explicit stdio slot inherits it. */
export function osPipe(): [number, number] {
  const fds = new Int32Array(2);
  if (libc.symbols.pipe2(ptr(fds), O_CLOEXEC) !== 0) {
    throw new Error("pipe2 failed");
  }
  return [fds[0] ?? -1, fds[1] ?? -1];
}
