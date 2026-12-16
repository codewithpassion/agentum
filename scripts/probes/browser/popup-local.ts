#!/usr/bin/env bun
// Cross-check for the Browser Run popup probe on the repo's pinned Chromium,
// the browser the VM and machine hosts run.
//
//   bun scripts/probes/browser/popup-local.ts
//
// Same steps as the probe Worker's /popup route: browser-level auto-attach
// with waitForDebuggerOnStart, window.open, then Fetch either on the popup's
// own session (before resume) or on the browser connection (before the
// popup exists). The popup is held for 2 s before resume. Chromium runs with
// --no-sandbox when this host refuses its sandbox (see machine-sandbox.ts).
import { closeSync, existsSync } from "node:fs";
import { serve, sleep, spawn } from "bun";
import { Cdp } from "./lib/cdp.ts";
import { pipeTransport } from "./lib/pipe.ts";
import {
  errorText,
  osPipe,
  pinnedChromium,
  report,
  workDir,
} from "./lib/probe.ts";

const ID = "local-chromium-popup-paused-before-first-request";
type Json = Record<string, unknown>;

async function attempt(
  executable: string,
  base: string,
  level: "browser" | "target"
): Promise<Json> {
  const [chromeIn, toChrome] = osPipe();
  const [fromChrome, chromeOut] = osPipe();
  const child = spawn(
    [
      executable,
      "--headless=new",
      "--no-sandbox",
      "--password-store=basic",
      "--remote-debugging-pipe",
      `--user-data-dir=${workDir("popup-local", `${level}-${Date.now()}`)}`,
      "about:blank",
    ],
    { stdio: ["ignore", "ignore", "ignore", chromeIn, chromeOut] }
  );
  closeSync(chromeIn);
  closeSync(chromeOut);
  const cdp = new Cdp(pipeTransport(toChrome, fromChrome));
  try {
    const { targetId } = (await cdp.send("Target.createTarget", {
      url: "about:blank",
    })) as {
      targetId: string;
    };
    const { sessionId } = (await cdp.send("Target.attachToTarget", {
      flatten: true,
      targetId,
    })) as {
      sessionId: string;
    };
    await cdp.send("Page.enable", {}, sessionId);
    const loaded = cdp.waitFor("Page.loadEventFired", 10_000);
    await cdp.send("Page.navigate", { url: `${base}/opener` }, sessionId);
    await loaded;
    await cdp.send("Target.setAutoAttach", {
      autoAttach: true,
      flatten: true,
      waitForDebuggerOnStart: true,
    });
    const paused: string[] = [];
    cdp.on("Fetch.requestPaused", (request, id) => {
      paused.push((request.request as { url: string }).url);
      cdp
        .send("Fetch.continueRequest", { requestId: request.requestId }, id)
        .catch(() => undefined);
    });
    if (level === "browser") {
      await cdp.send("Fetch.enable", {
        patterns: [{ urlPattern: "*popup*" }, { urlPattern: "*s.js*" }],
      });
    }
    const attached = cdp.waitFor(
      "Target.attachedToTarget",
      10_000,
      (info) => (info.targetInfo as { type?: string }).type === "page"
    );
    const popupUrl = `${base}/popup?x=1`;
    // Not awaited: the evaluate only returns once the held popup resumes.
    cdp
      .send(
        "Runtime.evaluate",
        {
          expression: `window.open(${JSON.stringify(popupUrl)}), 1`,
          userGesture: true,
        },
        sessionId
      )
      .catch(() => undefined);
    const { params } = await attached;
    const popupSession = params.sessionId as string;
    if (level === "target") {
      await cdp.send(
        "Fetch.enable",
        { patterns: [{ urlPattern: "*" }] },
        popupSession
      );
    }
    await sleep(2000);
    const beforeResume = [...paused];
    await cdp.send("Runtime.runIfWaitingForDebugger", {}, popupSession);
    await sleep(2000);
    return {
      documentPaused: paused.includes(popupUrl),
      documentPausedBeforeResume: beforeResume.includes(popupUrl),
      pausedUrls: paused.map((url) => url.replace(base, "")),
      waitingForDebugger: params.waitingForDebugger,
    };
  } finally {
    cdp.close();
    child.kill();
    await child.exited;
  }
}

async function main(): Promise<void> {
  const chromium = pinnedChromium();
  if (!existsSync(chromium.executable)) {
    report({
      evidence: {},
      id: ID,
      status: "unverified",
      summary: `Chromium ${chromium.revision} not installed; run \`bunx playwright install chromium\` in apps/web`,
    });
    return;
  }
  const server = serve({
    fetch: (request) =>
      new Response(
        `<title>x</title><script src="/s.js"></script>${new URL(request.url).pathname}`,
        {
          headers: { "content-type": "text/html" },
        }
      ),
    hostname: "127.0.0.1",
    port: 0,
  });
  const base = `http://127.0.0.1:${server.port}`;
  try {
    const target = await attempt(chromium.executable, base, "target");
    const browser = await attempt(chromium.executable, base, "browser");
    const ok =
      target.waitingForDebugger === true &&
      target.documentPaused === true &&
      target.documentPausedBeforeResume === false;
    report({
      evidence: { browser, chromiumRevision: chromium.revision, target },
      id: ID,
      status: ok ? "pass" : "fail",
      summary: ok
        ? `on Chromium ${chromium.revision} the held popup sends nothing before resume, and Fetch on its own session pauses its document request`
        : `on Chromium ${chromium.revision} Fetch on the popup's own session did not pause its document request first`,
    });
  } catch (error) {
    report({
      evidence: {},
      id: ID,
      status: "unverified",
      summary: `the probe harness failed: ${errorText(error)}`,
    });
  } finally {
    server.stop(true);
  }
}

await main();
