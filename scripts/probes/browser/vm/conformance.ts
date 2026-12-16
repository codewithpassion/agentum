// Test-only pipe adapter for the engine's existing CHROMIUM_PATH harness.
// Run inside the image. Only this fixture allows the two local test hosts.
import { createReadStream, createWriteStream } from "node:fs";
import { launch } from "../../../../apps/web/container/browser/chrome.ts";
import { scopedTransport } from "../../../../apps/web/container/browser/context.ts";
import { listenProxy } from "../../../../apps/web/container/browser/proxy.ts";

const chrome = await launch();
const proxy = await listenProxy(
  (url) => ["127.0.0.1", "localhost"].includes(url.hostname),
  (address) => address === "127.0.0.1"
);
const { browserContextId } = await chrome.transport.send(
  "Target.createBrowserContext",
  { proxyBypassList: "<-loopback>", proxyServer: proxy.url }
);
const { transport } = scopedTransport(
  chrome.transport,
  String(browserContextId)
);
const output = createWriteStream("", { fd: 4 });
const write = (msg: unknown) => output.write(`${JSON.stringify(msg)}\0`);
transport.on(write);
let rest = "";
createReadStream("", { encoding: "utf8", fd: 3 }).on("data", (chunk) => {
  const lines = (rest + chunk).split("\0");
  rest = lines.pop() ?? "";
  for (const line of lines) {
    const { id, method, params, sessionId } = JSON.parse(line);
    if (method === "Browser.close") {
      write({ id, result: {} });
      chrome.stop();
      proxy.close();
      process.exit(0);
    }
    transport.send(method, params, sessionId).then(
      (result) => write({ id, result }),
      (error) => write({ error: { message: error.message }, id })
    );
  }
});
