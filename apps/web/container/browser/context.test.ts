import { expect, test } from "bun:test";
import type { CdpEvent, CdpTransport } from "@repo/browser-engine";
import { scopedTransport } from "./context.ts";

const origin = "https://login.example";
function fixture() {
  let emit: (event: CdpEvent) => void = () => undefined;
  const continuations = new Map<string, string[]>();
  const browser: CdpTransport = {
    on(fn) {
      emit = fn;
      return () => undefined;
    },
    send(method, params) {
      if (method === "Fetch.continueRequest") {
        const headers = params?.headers as { value: string }[];
        continuations.set(
          String(params?.requestId),
          headers.map((h) => h.value)
        );
      }
      return Promise.resolve({});
    },
  };
  const ctx = scopedTransport(browser, "context");
  ctx.transport.on(({ method, params, sessionId }) => {
    if (method === "Fetch.requestPaused") {
      ctx.transport.send(
        "Fetch.continueRequest",
        { requestId: params.requestId },
        sessionId
      );
    }
  });
  function attach(browserContextId: string, sessionId: string) {
    emit({
      method: "Target.attachedToTarget",
      params: {
        sessionId,
        targetInfo: { browserContextId, targetId: "top", type: "page" },
      },
    });
  }
  attach("context", "s");
  attach("other", "foreign");
  function event(
    method: string,
    params: Record<string, unknown>,
    sessionId = "s"
  ) {
    emit({ method, params, sessionId });
  }
  function pause(
    requestId: string,
    url: string,
    extra: Record<string, unknown> = {},
    session = "s"
  ) {
    event(
      "Fetch.requestPaused",
      {
        frameId: "top",
        networkId: "chain",
        request: { headers: { "x-agentum-egress-token": "fake" }, url },
        requestId,
        resourceType: "Document",
        ...extra,
      },
      session
    );
    return continuations.get(requestId);
  }
  ctx.bind(
    { hosts: ["login.example", "other.example"], token: "real" },
    origin
  );
  return { ctx, event, pause };
}
test("one-use top navigation and redirects stay on the approved session, chain and origin", async () => {
  const { ctx, event, pause } = fixture();
  await ctx.transport.send("Page.navigate", { url: origin }, "s");
  const first = {
    frameId: "top",
    loaderId: "chain",
    request: { method: "GET", url: `${origin}/` },
    requestId: "chain",
    type: "Document",
  };
  event("Network.requestWillBeSent", {
    ...first,
    initiator: { type: "script" },
  });
  expect(pause("script", `${origin}/`)).toEqual([]);
  event("Network.requestWillBeSent", {
    ...first,
    initiator: { type: "other" },
  });
  expect(pause("foreign", `${origin}/`, {}, "foreign")).toBeUndefined();
  expect(pause("frame", `${origin}/`, { frameId: "child" })).toEqual([]);
  expect(pause("a", `${origin}/`)).toEqual(["real"]);
  expect(pause("b", `${origin}/welcome`, { redirectedRequestId: "a" })).toEqual(
    ["real"]
  );
  expect(pause("replay", `${origin}/`)).toEqual([]);
  expect(
    pause("decoy", "https://other.example/", { redirectedRequestId: "b" })
  ).toEqual([]);
  expect(
    pause("return", `${origin}/`, { redirectedRequestId: "decoy" })
  ).toEqual([]);
});
test("loader replacement, missing network attribution and run end withhold headers", () => {
  const { ctx, event, pause } = fixture();
  const commit = (loaderId: string) =>
    event("Page.frameNavigated", {
      frame: { id: "top", loaderId, securityOrigin: origin },
    });
  const xhr = { resourceType: "XHR" };
  commit("first");
  expect(pause("missing", origin, xhr)).toEqual([]);
  event("Network.requestWillBeSent", {
    frameId: "top",
    loaderId: "first",
    requestId: "chain",
  });
  expect(pause("valid", origin, xhr)).toEqual(["real"]);
  commit("second");
  expect(pause("stale", origin, xhr)).toEqual([]);
  event("Network.requestWillBeSent", {
    frameId: "top",
    loaderId: "second",
    requestId: "chain",
  });
  ctx.bind();
  expect(pause("ended", origin, xhr)).toEqual([]);
});
