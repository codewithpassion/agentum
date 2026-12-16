// The engine conformance suite over the Browser Run host's WebSocket
// transport (`cdp-websocket.ts`), against a local Chromium on
// `--remote-debugging-port`. Skips when the binary is absent.
import { test } from "bun:test";
import { runConformance } from "../../../../../packages/browser-engine/conformance/suite.test.ts";
import { trackStorage } from "./browser-run-core.ts";
import { cdpWebSocket } from "./cdp-websocket.ts";

const binary =
  globalThis.Bun.env.CHROMIUM_PATH ??
  `${globalThis.Bun.env.PLAYWRIGHT_BROWSERS_PATH ?? `${globalThis.Bun.env.HOME}/.cache/ms-playwright`}/chromium-1248/chrome-linux64/chrome`;
const LISTENING = /DevTools listening on (ws:\/\/\S+)/;

async function devtoolsUrl(stderr: ReadableStream<Uint8Array>) {
  const decoder = new TextDecoder();
  let output = "";
  const reader = stderr.getReader();
  for (;;) {
    // biome-ignore lint/performance/noAwaitInLoops: one stream, read in order
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    output += decoder.decode(value, { stream: true });
    const match = LISTENING.exec(output);
    if (match?.[1]) {
      reader.releaseLock();
      return match[1];
    }
  }
  throw new Error("Chromium exited before it listened");
}

async function launch() {
  const profile = `${globalThis.Bun.env.TMPDIR ?? "/tmp"}/bc-test-${crypto.randomUUID()}`;
  const child = globalThis.Bun.spawn(
    [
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
      "--remote-debugging-port=0",
      `--user-data-dir=${profile}`,
      "about:blank",
    ],
    { stderr: "pipe", stdin: "ignore", stdout: "ignore" }
  );
  const socket = new WebSocket(await devtoolsUrl(child.stderr));
  await new Promise<void>((resolve, reject) => {
    socket.addEventListener("open", () => resolve());
    socket.addEventListener("error", () =>
      reject(new Error("CDP WebSocket failed"))
    );
  });
  const connection = cdpWebSocket(socket);
  const { close } = connection;
  // The same wrapper the Durable Object puts around the socket.
  const { transport } = trackStorage(connection.transport);
  return {
    async dispose() {
      await transport.send("Browser.close").catch(() => child.kill());
      close();
      await child.exited;
      await globalThis.Bun.$`rm -rf ${profile}`.quiet();
    },
    transport,
  };
}

test.skipIf(!globalThis.Bun.which(binary))(
  "browser engine conformance over the Browser Run WebSocket transport",
  () => runConformance(launch),
  60_000
);
