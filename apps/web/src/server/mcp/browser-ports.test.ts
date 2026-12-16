import { expect, test } from "bun:test";
import { ToolError } from "@repo/mcp/result";
import { ForbiddenError } from "@repo/services/authz";
import type { BrowserSessions } from "@repo/services/browser/session";
import type { Principal } from "@repo/services/workspaces";
import { createBrowserPorts } from "./browser-ports.ts";

const run: Principal = {
  agentId: "a",
  kind: "run",
  runId: "r",
  workspaceId: "w",
};

const portsOver = (browserSessions: Record<string, unknown>) =>
  createBrowserPorts({
    principal: run,
    services: { browserSessions } as unknown as {
      browserSessions: BrowserSessions;
    },
  });

const tabs = { input: {}, tool: "browser_tabs" } as const;

test("a call goes to the browser sessions with the run principal", async () => {
  const seen: unknown[] = [];
  const ports = portsOver({
    call: (who: unknown, toolCall: unknown) => {
      seen.push(who, toolCall);
      return Promise.resolve({
        outcome: { code: "unsupported", message: "Not yet.", ok: false },
      });
    },
  });
  expect(await ports.call(tabs)).toEqual({
    outcome: { code: "unsupported", message: "Not yet.", ok: false },
  });
  expect(seen).toEqual([run, tabs]);
});

test("a screenshot's bytes come back as base64 png", async () => {
  const outcome = { ok: true, tabId: "t1" };
  const ports = portsOver({
    call: () =>
      Promise.resolve({
        image: {
          bytes: Uint8Array.from([137, 80, 78, 71]),
          mimeType: "image/png",
        },
        outcome,
      }),
  });
  const result = await ports.call({ input: {}, tool: "browser_screenshot" });
  expect(result.image).toEqual({ data: "iVBORw==", mimeType: "image/png" });
  expect(result.outcome).toEqual(outcome as typeof result.outcome);
});

test("a forbidden browser call is rethrown as a forbidden tool error", async () => {
  const ports = portsOver({
    call: () => Promise.reject(new ForbiddenError("browser.action")),
  });
  const error = await ports.call(tabs).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(ToolError);
  expect((error as ToolError).code).toBe("forbidden");
});
