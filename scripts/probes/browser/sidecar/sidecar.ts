// The stand-in engine sidecar for the B1 descriptor probe. Built with
// `bun build --compile`, it adopts the descriptors its launcher left open:
// it writes CDP commands to fd 3 (Chromium's input) and reads replies from
// fd 4 (Chromium's output). It prints one JSON line with what it saw.
import { Cdp } from "../lib/cdp.ts";
import { pipeTransport } from "../lib/pipe.ts";

const COMMAND_FD = 3;
const REPLY_FD = 4;
// A noisy page so the screenshot reply is several megabytes of base64.
const NOISE_PAGE = `data:text/html,<canvas id=c width=1600 height=1600></canvas><script>
const x=document.getElementById('c').getContext('2d');const d=x.createImageData(1600,1600);
for(let i=0;i<d.data.length;i++)d.data[i]=(Math.random()*256)|0;x.putImageData(d,0,0);</script>`;

async function run(): Promise<Record<string, unknown>> {
  const cdp = new Cdp(pipeTransport(COMMAND_FD, REPLY_FD));
  try {
    const version = (await cdp.send("Browser.getVersion")) as {
      product: string;
    };
    const { targetId } = (await cdp.send("Target.createTarget", {
      url: "about:blank",
    })) as {
      targetId: string;
    };
    const { sessionId } = (await cdp.send("Target.attachToTarget", {
      flatten: true,
      targetId,
    })) as { sessionId: string };
    await cdp.send("Page.enable", {}, sessionId);
    await cdp.send(
      "Emulation.setDeviceMetricsOverride",
      { deviceScaleFactor: 1, height: 1600, mobile: false, width: 1600 },
      sessionId
    );
    const loaded = cdp.waitFor(
      "Page.loadEventFired",
      15_000,
      (_, id) => id === sessionId
    );
    await cdp.send("Page.navigate", { url: NOISE_PAGE }, sessionId);
    await loaded;
    const shot = (await cdp.send(
      "Page.captureScreenshot",
      { format: "png" },
      sessionId
    )) as {
      data: string;
    };
    const png = Buffer.from(shot.data, "base64");
    return {
      browser: version.product,
      ok: png.subarray(1, 4).toString() === "PNG",
      screenshotBase64Bytes: shot.data.length,
      screenshotBytes: png.length,
    };
  } finally {
    cdp.close();
  }
}

try {
  console.log(JSON.stringify(await run()));
  process.exit(0);
} catch (error) {
  console.log(
    JSON.stringify({
      error: error instanceof Error ? error.message : String(error),
      ok: false,
    })
  );
  process.exit(1);
}
