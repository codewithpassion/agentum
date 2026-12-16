import { type BrowserWorker, launch, type Page } from "@cloudflare/playwright";
import type { RawSnapshot } from "@repo/services/browser/snapshot";
import type {
  ArtifactTestBrowser,
  ArtifactTestPage,
} from "./artifact-test/driver.ts";
import { type PrintSession, printPDF } from "./live-exports/pdf";

/**
 * The only place `@cloudflare/playwright` is imported. Browser Run is beta, so
 * everything above this file speaks in plain values: a `Page` never escapes it.
 */

/**
 * The package types its endpoint as `{ fetch: typeof fetch }`, which the
 * generated `BrowserRun` binding type does not structurally satisfy. Only
 * `fetch` is ever called on it, so the two are the same thing in practice.
 */
const endpoint = (binding: Env["BROWSER"]): BrowserWorker =>
  binding as unknown as BrowserWorker;

const NAVIGATION_TIMEOUT_MS = 30_000;
const ACTION_TIMEOUT_MS = 15_000;

/**
 * The page as text and links. `innerText` rather than the accessibility tree:
 * the tree's Playwright API is deprecated upstream, and rendered text plus
 * anchors is what an agent actually acts on.
 */
const readPage = async (page: Page): Promise<RawSnapshot> => {
  const [title, content] = await Promise.all([
    page.title(),
    page.evaluate(() => ({
      links: [...document.querySelectorAll("a[href]")].map((anchor) => ({
        href: (anchor as HTMLAnchorElement).href,
        text: anchor.textContent ?? "",
      })),
      text: document.body?.innerText ?? "",
    })),
  ]);
  return { links: content.links, text: content.text, title, url: page.url() };
};

const artifactTestPage = (page: Page): ArtifactTestPage => ({
  goto: async (url) => {
    await page.goto(url, { timeout: NAVIGATION_TIMEOUT_MS, waitUntil: "load" });
  },
  listen: (listeners) => {
    page.on("console", (message) => {
      listeners.console({ text: message.text(), type: message.type() });
    });
    page.on("pageerror", (error) => {
      listeners.pageError(error.message);
    });
    page.on("requestfailed", (request) => {
      listeners.requestFailed({
        method: request.method(),
        reason: request.failure()?.errorText ?? "failed",
        url: request.url(),
      });
    });
    page.on("response", (response) => {
      listeners.response({ status: response.status(), url: response.url() });
    });
  },
  screenshot: async () => await page.screenshot({ type: "png" }),
  settle: async (milliseconds) => {
    await page.waitForTimeout(milliseconds);
  },
  snapshot: async () => await readPage(page),
});

/**
 * A throwaway browser per `artifact_test` run, at the run's viewport. `launch`
 * without `persistent` or `keep_alive`: `close()` ends the session, so nothing
 * outlives the call.
 */
export const artifactTestBrowser = (
  binding: Env["BROWSER"]
): ArtifactTestBrowser => ({
  open: async (viewport) => {
    const browser = await launch(endpoint(binding));
    let page: Page;
    try {
      page = await browser.newPage({ viewport });
    } catch (error) {
      await browser.close();
      throw error;
    }
    page.setDefaultTimeout(ACTION_TIMEOUT_MS);
    return {
      close: async () => {
        await browser.close();
      },
      page: artifactTestPage(page),
    };
  },
});

/** Dedicated ephemeral export browser; never shares an agent's persistent session. */
interface ExportBrowser {
  close: () => Promise<void>;
  newPage: (options: {
    javaScriptEnabled: false;
    serviceWorkers: "block";
  }) => Promise<PrintSession["page"]>;
}
export const exportPrintPDF = (
  binding: Env["BROWSER"],
  open: (worker: BrowserWorker) => Promise<ExportBrowser> = launch
) =>
  printPDF(async () => {
    const browser = await open(endpoint(binding));
    try {
      const page = await browser.newPage({
        javaScriptEnabled: false,
        serviceWorkers: "block",
      });
      return { close: () => browser.close(), page };
    } catch (error) {
      await browser.close();
      throw error;
    }
  });
