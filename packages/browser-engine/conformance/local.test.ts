import { test } from "bun:test";
import type { CdpEvent, CdpTransport } from "../src/index.ts";
import { runConformance } from "./suite.test.ts";

const binary =
  globalThis.Bun.env.CHROMIUM_PATH ??
  `${globalThis.Bun.env.PLAYWRIGHT_BROWSERS_PATH ?? `${globalThis.Bun.env.HOME}/.cache/ms-playwright`}/chromium-1248/chrome-linux64/chrome`;

function launch() {
  const profile = `${globalThis.Bun.env.TMPDIR ?? "/tmp"}/bc-test-${crypto.randomUUID()}`;
  // Duplicate the two Bun streams onto Chromium's CDP descriptors before exec.
  const child = globalThis.Bun.spawn(
    [
      "sh",
      "-c",
      'exec "$@" 3<&0 4>&1 </dev/null >/dev/null',
      "chrome",
      binary,
      "--headless=new",
      "--no-sandbox",
      "--site-per-process",
      "--password-store=basic",
      "--disable-component-extensions-with-background-pages",
      "--no-first-run",
      "--no-default-browser-check",
      "--no-proxy-server",
      "--disable-background-networking",
      "--disable-popup-blocking",
      "--remote-debugging-pipe",
      `--user-data-dir=${profile}`,
      "about:blank",
    ],
    { stderr: "ignore", stdin: "pipe", stdout: "pipe" }
  );
  const listeners = new Set<(event: CdpEvent) => void>();
  const waiting = new Map<
    number,
    ReturnType<typeof Promise.withResolvers<Record<string, unknown>>>
  >();
  let sequence = 0;
  async function read() {
    let buffer = "";
    const decoder = new TextDecoder();
    for await (const bytes of child.stdout) {
      buffer += decoder.decode(bytes, { stream: true });
      const messages = buffer.split("\0");
      buffer = messages.pop() ?? "";
      for (const message of messages) {
        const reply = JSON.parse(message);
        if (reply.id) {
          const pending = waiting.get(reply.id);
          waiting.delete(reply.id);
          if (reply.error) {
            pending?.reject(new Error(reply.error.message));
          } else {
            pending?.resolve(reply.result);
          }
        } else {
          for (const listener of listeners) {
            listener(reply);
          }
        }
      }
    }
    for (const listener of listeners) {
      listener({ method: "Transport.closed", params: {} });
    }
    for (const pending of waiting.values()) {
      pending.reject(new Error("Chromium exited"));
    }
  }
  const done = read();
  const transport: CdpTransport = {
    on(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    send(method, params, sessionId) {
      sequence += 1;
      const id = sequence;
      const pending = Promise.withResolvers<Record<string, unknown>>();
      waiting.set(id, pending);
      child.stdin.write(
        `${JSON.stringify({ id, method, params, sessionId })}\0`
      );
      child.stdin.flush();
      return pending.promise;
    },
  };
  return {
    async dispose() {
      await transport.send("Browser.close").catch(() => child.kill());
      await child.exited;
      await done;
      await globalThis.Bun.$`rm -rf ${profile}`.quiet();
    },
    files: {
      remove: (path: string) => globalThis.Bun.file(path).delete(),
      async stage(bytes: Uint8Array) {
        const path = `${globalThis.Bun.env.TMPDIR ?? "/tmp"}/${crypto.randomUUID()}.txt`;
        await globalThis.Bun.write(path, bytes);
        return path;
      },
    },
    transport,
  };
}

test.skipIf(!globalThis.Bun.which(binary))(
  "browser engine conformance over Chromium CDP pipe",
  () => runConformance(() => Promise.resolve(launch())),
  60_000
);
