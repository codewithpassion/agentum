// The B1 probe extension's service worker. extension.ts bundles it with a
// config.json and loads it into Chrome for Testing. It runs every shared-tab
// probe once and sends the results to the native host, which writes them to
// a file for extension.ts.

interface Debuggee {
  tabId: number;
}
interface Port {
  disconnect: () => void;
  onDisconnect: { addListener: (listener: () => void) => void };
  onMessage: { addListener: (listener: (message: HostReply) => void) => void };
  postMessage: (message: unknown) => void;
}
interface Tab {
  id?: number;
  status?: string;
  windowId: number;
}
interface ChromeApi {
  debugger: {
    attach: (target: Debuggee, version: string) => Promise<void>;
    detach: (target: Debuggee) => Promise<void>;
    onEvent: {
      addListener: (
        listener: (
          source: Debuggee,
          method: string,
          params?: Record<string, unknown>
        ) => void
      ) => void;
    };
    sendCommand: (
      target: Debuggee,
      method: string,
      params?: Record<string, unknown>
    ) => Promise<Record<string, unknown>>;
  };
  downloads: {
    search: (
      query: Record<string, unknown>
    ) => Promise<{ filename: string; state: string }[]>;
  };
  extension: { isAllowedFileSchemeAccess: () => Promise<boolean> };
  runtime: {
    connectNative: (name: string) => Port;
    getURL: (path: string) => string;
    lastError?: { message?: string };
  };
  tabs: {
    captureVisibleTab: (
      windowId: number,
      options: Record<string, unknown>
    ) => Promise<string>;
    create: (options: { active?: boolean; url: string }) => Promise<Tab>;
    get: (tabId: number) => Promise<Tab>;
  };
}
declare const chrome: ChromeApi;

interface Config {
  base: string;
  captureColor: [number, number, number];
  hostName: string;
  uploadPath: string;
  wrongHostName: string;
}
interface HostReply {
  length?: number;
  payload?: string;
  type: string;
}
type Results = Record<string, unknown>;

const HOST_TO_CHROME_LIMIT = 1024 * 1024;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function openTab(url: string, active = true): Promise<number> {
  const tab = await chrome.tabs.create({ active, url });
  const tabId = tab.id ?? -1;
  let last: Tab = tab;
  for (let tries = 0; tries < 100; tries += 1) {
    // biome-ignore lint/performance/noAwaitInLoops: polling the tab status
    last = await chrome.tabs.get(tabId);
    if (last.status === "complete") {
      return tabId;
    }
    await sleep(100);
  }
  throw new Error(`tab ${url} did not load: ${JSON.stringify(last)}`);
}

async function evaluate(tabId: number, expression: string): Promise<unknown> {
  const reply = (await chrome.debugger.sendCommand(
    { tabId },
    "Runtime.evaluate",
    {
      awaitPromise: true,
      expression,
      returnByValue: true,
    }
  )) as { result: { value?: unknown } };
  return reply.result.value;
}

/** Sends one message on a fresh port and waits for the first reply or the disconnect. */
function exchange(
  name: string,
  outgoing: unknown,
  timeoutMs = 15_000
): Promise<Results> {
  return new Promise((resolve) => {
    const started = Date.now();
    let port: Port;
    try {
      port = chrome.runtime.connectNative(name);
    } catch (error) {
      resolve({ connectThrew: message(error) });
      return;
    }
    const timer = setTimeout(() => {
      port.disconnect();
      resolve({ timedOut: true });
    }, timeoutMs);
    port.onMessage.addListener((reply) => {
      clearTimeout(timer);
      port.disconnect();
      resolve({
        ms: Date.now() - started,
        reply: { ...reply, payload: reply.payload?.length },
      });
    });
    port.onDisconnect.addListener(() => {
      clearTimeout(timer);
      resolve({
        disconnected: chrome.runtime.lastError?.message ?? "no error",
      });
    });
    port.postMessage(outgoing);
  });
}

async function nativeFraming(config: Config): Promise<Results> {
  const sizes = [1, 70_000, 4 * 1024 * 1024];
  const toHost: Results[] = [];
  for (const size of sizes) {
    // biome-ignore lint/performance/noAwaitInLoops: one native port at a time
    const result = await exchange(config.hostName, {
      payload: "a".repeat(size),
      type: "echo",
    });
    toHost.push({ sent: size, ...result });
  }
  // Host to Chrome is capped at 1 MiB per message: one just under, one over.
  const under = await exchange(config.hostName, {
    size: HOST_TO_CHROME_LIMIT - 64,
    type: "big",
  });
  const over = await exchange(config.hostName, {
    size: HOST_TO_CHROME_LIMIT + 64,
    type: "big",
  });
  return { fromHostOver: over, fromHostUnder: under, toHost };
}

async function wrongId(config: Config): Promise<Results> {
  return await exchange(config.wrongHostName, {
    payload: "should never arrive",
    type: "echo",
  });
}

async function setFileInputFiles(config: Config): Promise<Results> {
  const tabId = await openTab(`${config.base}/upload`);
  const results: Results = {
    fileSchemeAccess: await chrome.extension.isAllowedFileSchemeAccess(),
  };
  await chrome.debugger.attach({ tabId }, "1.3");
  try {
    const { root } = (await chrome.debugger.sendCommand(
      { tabId },
      "DOM.getDocument",
      {}
    )) as {
      root: { nodeId: number };
    };
    const { nodeId } = (await chrome.debugger.sendCommand(
      { tabId },
      "DOM.querySelector",
      {
        nodeId: root.nodeId,
        selector: "#file",
      }
    )) as { nodeId: number };
    try {
      await chrome.debugger.sendCommand({ tabId }, "DOM.setFileInputFiles", {
        files: [config.uploadPath],
        nodeId,
      });
      await sleep(500);
      results.pageSaw = await evaluate(tabId, "document.title");
    } catch (error) {
      results.error = message(error);
    }
  } finally {
    await chrome.debugger.detach({ tabId });
  }
  return results;
}

async function downloadBlocking(config: Config): Promise<Results> {
  const tabId = await openTab(`${config.base}/download`);
  const paused: Results[] = [];
  await chrome.debugger.attach({ tabId }, "1.3");
  chrome.debugger.onEvent.addListener((source, method, params) => {
    if (source.tabId !== tabId || method !== "Fetch.requestPaused" || !params) {
      return;
    }
    const headers = (params.responseHeaders ?? []) as {
      name: string;
      value: string;
    }[];
    const disposition =
      headers.find(
        (header) => header.name.toLowerCase() === "content-disposition"
      )?.value ?? "";
    const requestId = params.requestId as string;
    const { url } = params.request as { url: string };
    if (disposition && !disposition.toLowerCase().startsWith("inline")) {
      paused.push({ action: "failed", disposition, url });
      chrome.debugger
        .sendCommand({ tabId }, "Fetch.failRequest", {
          errorReason: "BlockedByClient",
          requestId,
        })
        .catch(() => undefined);
    } else {
      paused.push({ action: "continued", url });
      chrome.debugger
        .sendCommand({ tabId }, "Fetch.continueRequest", { requestId })
        .catch(() => undefined);
    }
  });
  await chrome.debugger.sendCommand({ tabId }, "Fetch.enable", {
    patterns: [{ requestStage: "Response", urlPattern: "*" }],
  });
  await evaluate(tabId, "document.getElementById('blocked').click(), true");
  await sleep(3000);
  await chrome.debugger.detach({ tabId });
  // Control: the same kind of link with no debugger attached downloads.
  const control = await openTab(`${config.base}/download`);
  await chrome.debugger.attach({ tabId: control }, "1.3");
  await evaluate(control, "document.getElementById('control').click(), true");
  await chrome.debugger.detach({ tabId: control });
  await sleep(3000);
  const downloads = await chrome.downloads.search({});
  return {
    downloads: downloads.map((item) => ({
      filename: item.filename,
      state: item.state,
    })),
    paused,
  };
}

async function centerPixel(dataUrl: string): Promise<number[]> {
  const blob = await (await fetch(dataUrl)).blob();
  const bitmap = await createImageBitmap(blob);
  const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
  const context = canvas.getContext("2d");
  if (!context) {
    return [];
  }
  context.drawImage(bitmap, 0, 0);
  const pixel = context.getImageData(
    Math.floor(bitmap.width / 2),
    Math.floor(bitmap.height / 2),
    1,
    1
  ).data;
  return [pixel[0] ?? -1, pixel[1] ?? -1, pixel[2] ?? -1];
}

async function hiddenTabCapture(config: Config): Promise<Results> {
  const hidden = await openTab(`${config.base}/capture`);
  const front = await openTab(`${config.base}/front`);
  const { windowId } = await chrome.tabs.get(front);
  const results: Results = { expectedColor: config.captureColor };
  await chrome.debugger.attach({ tabId: hidden }, "1.3");
  try {
    results.visibilityState = await evaluate(
      hidden,
      "document.visibilityState"
    );
    // Repaint only once hidden, so a stale frame from when the tab was in
    // front cannot pass for a capture.
    const [red, green, blue] = config.captureColor;
    await evaluate(
      hidden,
      `document.documentElement.style.background = document.body.style.background = "rgb(${red},${green},${blue})", true`
    );
    const started = Date.now();
    const shot = await Promise.race([
      chrome.debugger.sendCommand({ tabId: hidden }, "Page.captureScreenshot", {
        format: "png",
      }),
      sleep(15_000).then(() => ({ timedOut: true })),
    ]);
    results.ms = Date.now() - started;
    if ("data" in shot) {
      results.pngBytes = Math.round(((shot.data as string).length * 3) / 4);
      results.centerPixel = await centerPixel(
        `data:image/png;base64,${shot.data as string}`
      );
    } else {
      results.timedOut = true;
    }
  } catch (error) {
    results.error = message(error);
  } finally {
    await chrome.debugger.detach({ tabId: hidden });
  }
  try {
    const visible = await chrome.tabs.captureVisibleTab(windowId, {
      format: "png",
    });
    results.captureVisibleTabCenter = await centerPixel(visible);
  } catch (error) {
    results.captureVisibleTabError = message(error);
  }
  return results;
}

async function main(): Promise<void> {
  const config = (await (
    await fetch(chrome.runtime.getURL("config.json"))
  ).json()) as Config;
  const probes: [string, (config: Config) => Promise<Results>][] = [
    ["framing", nativeFraming],
    ["wrongId", wrongId],
    ["setFileInputFiles", setFileInputFiles],
    ["downloadBlocking", downloadBlocking],
    ["hiddenTabCapture", hiddenTabCapture],
  ];
  const results: Results = {};
  for (const [name, probe] of probes) {
    try {
      // biome-ignore lint/performance/noAwaitInLoops: probes share the browser and run in order
      results[name] = await probe(config);
    } catch (error) {
      results[name] = { crashed: message(error) };
    }
  }
  await exchange(config.hostName, { results, type: "done" });
}

main().catch(() => undefined);
