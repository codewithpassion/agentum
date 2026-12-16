import { spawn } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import { request } from "node:http";
import { text } from "node:stream/consumers";
import { setTimeout as delay } from "node:timers/promises";
import { socketPath } from "./rpc.ts";

function send(body: string) {
  return new Promise<string>((resolve, reject) => {
    const req = request({ agent: false, method: "POST", socketPath }, (res) => {
      if (res.statusCode !== 200) {
        reject(new Error("Browser refused request"));
        return;
      }
      text(res).then(resolve, reject);
    });
    req.on("error", reject);
    req.end(body);
  });
}
// VmSession serializes opens. A connection failure before the first open
// is the only case that may launch the daemon. Never replay commands.
async function main() {
  const body = await text(process.stdin);
  try {
    return await send(body);
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (
      (code !== "ENOENT" && code !== "ECONNREFUSED") ||
      JSON.parse(body).op !== "open"
    ) {
      throw error;
    }
  }
  mkdirSync("/run/agentum-browser", { mode: 0o700, recursive: true });
  rmSync(socketPath, { force: true });
  const child = spawn(
    process.execPath,
    ["/opt/agentum-browser/supervisor.js"],
    { detached: true, stdio: ["ignore", "ignore", "ignore", "ipc"] }
  );
  await Promise.race([
    new Promise<void>((resolve, reject) => {
      child.once("message", () => resolve());
      child.once("exit", () => reject(new Error("Supervisor exited")));
    }),
    delay(20_000, undefined, { ref: false }).then(() => {
      throw new Error("Supervisor timeout");
    }),
  ]);
  child.disconnect();
  child.unref();
  return await send(body);
}
main()
  .then((output) => process.stdout.write(output))
  .catch(() => {
    process.exitCode = 1;
  });
