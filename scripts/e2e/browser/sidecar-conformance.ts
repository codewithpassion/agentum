#!/usr/bin/env bun
// The engine conformance suite on the machine host: Chromium launched with
// the daemon's flags (`apps/agentum/src/computer/browser/process.rs`) on
// descriptors 3 and 4, driven through the sidecar's own pipe transport and
// upload staging (`apps/browser-sidecar/src/{pipe,files}.ts`).
//
// Two differences from a real machine, both because this is a test on an
// Ubuntu 24.04 host without the AppArmor profile: `--no-sandbox`, and no
// sidecar proxy, so the suite's loopback fixtures are reachable. Headless,
// because there is no display. `CHROMIUM_PATH` overrides the binary.
import { closeSync, mkdtempSync, rmSync } from "node:fs";
import { rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { env, spawn } from "bun";
import { files } from "../../../apps/browser-sidecar/src/files.ts";
import { pipe } from "../../../apps/browser-sidecar/src/pipe.ts";
import { runConformance } from "../../../packages/browser-engine/conformance/suite.test.ts";
import { osPipe, pinnedChromium } from "../../probes/browser/lib/probe.ts";

const binary = env.CHROMIUM_PATH ?? pinnedChromium().executable;
const work = mkdtempSync(join(tmpdir(), "bc-sidecar-"));
process.chdir(work);
let staged = 0;

try {
  await runConformance(() => {
    const profile = mkdtempSync(join(work, "profile-"));
    const [childReads, parentWrites] = osPipe();
    const [parentReads, childWrites] = osPipe();
    const child = spawn(
      [
        binary,
        "--headless=new",
        "--no-sandbox",
        "--no-proxy-server",
        "--remote-debugging-pipe",
        "--password-store=basic",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-background-networking",
        "--disable-component-extensions-with-background-pages",
        "--site-per-process",
        "--disable-popup-blocking",
        "--disable-quic",
        "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
        "--window-size=1280,800",
        `--user-data-dir=${profile}`,
        "about:blank",
      ],
      {
        env: { HOME: profile },
        stdio: ["ignore", "ignore", "ignore", childReads, childWrites],
      }
    );
    closeSync(childReads);
    closeSync(childWrites);
    const transport = pipe(parentWrites, parentReads);
    return Promise.resolve({
      async dispose() {
        await transport.send("Browser.close").catch(() => child.kill());
        await child.exited;
        closeSync(parentWrites);
        await rm(profile, { force: true, recursive: true });
      },
      files: {
        remove: files.remove,
        async stage(bytes: Uint8Array, fileName: string) {
          const path = await files.stage(bytes, fileName);
          // biome-ignore lint/suspicious/noBitwiseOperators: file mode bits
          const mode = (await stat(path)).mode & 0o777;
          if (mode !== 0o600) {
            throw new Error(`Staged upload is ${mode.toString(8)}`);
          }
          staged += 1;
          return path;
        },
      },
      transport,
    });
  });
} finally {
  rmSync(work, { force: true, recursive: true });
}
if (staged === 0) {
  throw new Error("The suite never staged an upload on the machine host");
}
console.log(`machine-sidecar: pass (${staged} staged uploads, all 0600)`);
