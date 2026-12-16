#!/usr/bin/env bun
// The engine conformance suite on the VM host, run inside the VM image as
// root (the supervisor's user). `browser-conformance.ts` starts it with the
// repository mounted read-only at /repo.
//
// Each launch starts the BC.6 bridge (`scripts/probes/browser/vm/conformance.ts`)
// under node, as the supervisor runs: sandboxed Chromium as agentum-browser
// (`chrome.ts`), a browser context behind its own loopback proxy and the
// conversation-scoped transport (`context.ts`). Bun's child_process cannot
// hand Chromium its fd 3 and 4 pipes, so the bridge runs on node and the
// engine talks to it over two OS pipes. Uploads are staged by the
// supervisor's `stageUpload`, and the runner checks that each staged file is
// 0600 and owned by agentum-browser, and that the staged path ran at all.
// Only this bridge lets the proxy reach the suite's loopback servers.
import { execFileSync } from "node:child_process";
import { closeSync } from "node:fs";
import { rm, stat } from "node:fs/promises";
import { build, spawn } from "bun";
import { pipe } from "../../../apps/browser-sidecar/src/pipe.ts";
import { stageUpload } from "../../../apps/web/container/browser/chrome.ts";
import { runConformance } from "../../../packages/browser-engine/conformance/suite.test.ts";
import { osPipe } from "../../probes/browser/lib/probe.ts";

const browserUid = Number(
  execFileSync("/usr/bin/id", ["-u", "agentum-browser"])
);
const built = await build({
  entrypoints: [`${import.meta.dir}/../../probes/browser/vm/conformance.ts`],
  outdir: "/tmp/bc-vm-bridge",
  target: "node",
});
const bridge = built.outputs[0]?.path;
if (!(built.success && bridge)) {
  throw new Error("Building the VM bridge failed");
}
let staged = 0;

await runConformance(() => {
  const [childReads, parentWrites] = osPipe();
  const [parentReads, childWrites] = osPipe();
  const child = spawn(["node", bridge], {
    stdio: ["ignore", "inherit", "inherit", childReads, childWrites],
  });
  closeSync(childReads);
  closeSync(childWrites);
  const transport = pipe(parentWrites, parentReads);
  return Promise.resolve({
    async dispose() {
      await transport.send("Browser.close").catch(() => child.kill());
      await child.exited;
      closeSync(parentWrites);
    },
    files: {
      remove: (path: string) => rm(path, { force: true }),
      async stage(bytes: Uint8Array, fileName: string) {
        const path = await stageUpload(bytes, fileName);
        const info = await stat(path);
        // biome-ignore lint/suspicious/noBitwiseOperators: file mode bits
        const mode = info.mode & 0o777;
        if (mode !== 0o600 || info.uid !== browserUid) {
          throw new Error(
            `Staged upload is ${mode.toString(8)} uid ${info.uid}`
          );
        }
        staged += 1;
        return path;
      },
    },
    transport,
  });
});
if (staged === 0) {
  throw new Error("The suite never staged an upload on the VM host");
}
console.log(`vm: pass (${staged} staged uploads, all 0600 agentum-browser)`);
