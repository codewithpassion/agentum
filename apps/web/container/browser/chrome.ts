import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { open, rm } from "node:fs/promises";
import type { Readable, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import {
  type CdpEvent,
  type CdpTransport,
  TRANSPORT_CLOSED,
} from "@repo/browser-engine";
import { listenProxy } from "./proxy.ts";

export const work = "/workspace/browser";
const home = "/home/agentum-browser";
const user = "agentum-browser";
const env = { HOME: home, PATH: "/usr/local/bin:/usr/bin:/bin" };
const identity = {
  // Worker type generation augments ProcessEnv. The VM never inherits Worker bindings.
  env: env as unknown as NodeJS.ProcessEnv,
  gid: Number(execFileSync("/usr/bin/id", ["-g", user])),
  uid: Number(execFileSync("/usr/bin/id", ["-u", user])),
};
const safeExtension = /\.[a-z0-9]{1,12}$/i;
/**
 * Stages an upload that Chromium reads when the form is submitted. The file is
 * mode 0600 and owned by the browser user before any byte is written, so no
 * other VM user (the agent's shell included) can read it.
 */
export async function stageUpload(bytes: Uint8Array, fileName: string) {
  const extension = safeExtension.exec(fileName)?.[0] ?? "";
  const path = `${work}/${randomUUID()}${extension}`;
  const file = await open(path, "wx", 0o600);
  try {
    await file.chown(identity.uid, identity.gid);
    await file.writeFile(bytes);
  } catch (error) {
    await rm(path, { force: true });
    throw error;
  } finally {
    await file.close();
  }
  return path;
}
export const ca = "/etc/cloudflare/certs/cloudflare-containers-ca.crt";
export function trustCa() {
  if (!existsSync(ca)) {
    return;
  }
  const db = `${home}/.pki/nssdb`;
  execFileSync("/bin/mkdir", ["-p", db], identity);
  if (!existsSync(`${db}/cert9.db`)) {
    execFileSync(
      "/usr/bin/certutil",
      ["-N", "--empty-password", "-d", `sql:${db}`],
      identity
    );
  }
  execFileSync(
    "/usr/bin/certutil",
    ["-A", "-d", `sql:${db}`, "-n", "egress", "-t", "C,,", "-i", ca],
    identity
  );
}
type Json = Record<string, unknown>;
function pipe(input: Writable, output: Readable) {
  let sequence = 0;
  const pending = new Map<
    number,
    { resolve: (value: Json) => void; reject: (error: Error) => void }
  >();
  const listeners = new Set<(event: CdpEvent) => void>();
  let closed = false;
  function close() {
    if (closed) {
      return;
    }
    closed = true;
    for (const waiter of pending.values()) {
      waiter.reject(new Error("Browser closed"));
    }
    pending.clear();
    for (const listener of listeners) {
      listener({ method: TRANSPORT_CLOSED, params: {} });
    }
  }
  input.on("error", close);
  output.on("error", close);
  output.on("close", close);
  let rest = "";
  output.setEncoding("utf8");
  output.on("data", (chunk: string) => {
    const messages = (rest + chunk).split("\0");
    rest = messages.pop() ?? "";
    for (const line of messages) {
      const msg = JSON.parse(line);
      if (msg.id) {
        const waiter = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) {
          waiter?.reject(new Error(msg.error.message));
        } else {
          waiter?.resolve(msg.result);
        }
      } else {
        for (const listener of listeners) {
          listener(msg);
        }
      }
    }
  });
  const transport: CdpTransport = {
    on(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    send(method, params, sessionId) {
      return new Promise((resolve, reject) => {
        if (closed) {
          throw new Error("Browser closed");
        }
        sequence += 1;
        const id = sequence;
        pending.set(id, { reject, resolve });
        input.write(`${JSON.stringify({ id, method, params, sessionId })}\0`);
      });
    },
  };
  return transport;
}

async function verify({ send }: CdpTransport) {
  const { targetId } = await send("Target.createTarget", {
    url: "chrome://sandbox",
  });
  const { sessionId } = await send("Target.attachToTarget", {
    flatten: true,
    targetId,
  });
  for (let i = 0; i < 60; i += 1) {
    // biome-ignore lint/performance/noAwaitInLoops: wait for the Chrome diagnostics page to load
    const { result } = await send(
      "Runtime.evaluate",
      { expression: "document.body?.innerText", returnByValue: true },
      String(sessionId)
    );
    if (
      String((result as Json).value).includes("You are adequately sandboxed")
    ) {
      await send("Target.closeTarget", { targetId });
      return;
    }
    await delay(100);
  }
  throw new Error("Chromium sandbox unavailable");
}

export async function launch() {
  if (!identity.uid) {
    throw new Error("Browser must run unprivileged");
  }
  trustCa();
  rmSync(work, { force: true, recursive: true });
  mkdirSync(work, { recursive: true });
  execFileSync("/bin/mkdir", ["-p", `${work}/profile`]);
  execFileSync("/bin/chown", [user, `${work}/profile`]);
  const root = "/opt/ms-playwright";
  const revision = readdirSync(root).find((name) =>
    name.startsWith("chromium-")
  );
  const binary = `${root}/${revision}/chrome-linux64/chrome`;
  const deny = await listenProxy(() => false);
  const chrome = spawn(
    binary,
    [
      "--headless=new",
      "--remote-debugging-pipe",
      `--user-data-dir=${work}/profile`,
      "--no-startup-window",
      "--no-first-run",
      "--disable-dev-shm-usage",
      "--disable-background-networking",
      "--disable-component-extensions-with-background-pages",
      "--disable-component-update",
      "--disable-sync",
      "--disable-field-trial-config",
      "--disable-quic",
      "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
      `--proxy-server=${deny.url}`,
      "--proxy-bypass-list=<-loopback>",
      "--site-per-process",
    ],
    { ...identity, stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] }
  );
  const transport = pipe(
    chrome.stdio[3] as Writable,
    chrome.stdio[4] as Readable
  );
  const stop = () => {
    chrome.kill("SIGKILL");
    deny.close();
    rmSync(work, { force: true, recursive: true });
  };
  chrome.on("error", stop);
  try {
    await verify(transport);
    await transport.send("Target.setDiscoverTargets", { discover: true });
    await transport.send("Target.setAutoAttach", {
      autoAttach: true,
      flatten: true,
      waitForDebuggerOnStart: true,
    });
    return { stop, transport };
  } catch (error) {
    stop();
    throw error;
  }
}
