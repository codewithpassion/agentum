// biome-ignore-all lint/suspicious/noMisplacedAssertion: shared test body invoked by each host test

import { expect } from "bun:test";
import { browserResultSchemas } from "@repo/protocol/browser";
import type { SavedBrowserState } from "../src/index.ts";
import {
  type CdpTransport,
  createEngine,
  type EngineToolCall,
} from "../src/index.ts";
import { type Call, fixture, tools } from "./tools.test.ts";

const login = (restoring: boolean) => `<script>
(async()=>{
const key=await crypto.subtle.generateKey({name:"AES-GCM",length:128},false,["encrypt"]);
const open=indexedDB.open("accounts",3);
open.onupgradeneeded=()=>{
 if(${restoring})return;
 const store=open.result.createObjectStore("logins",{keyPath:"id",autoIncrement:true});
 store.createIndex("token","token",{unique:true});
 const other=open.result.createObjectStore("extra");
 other.put(key,"non-extractable");
 other.put("x".repeat(1024*1024),"large");
 other.put({plain:true},"after");
 store.add({token:"yes",date:new Date(42),bytes:new Uint8Array([7])});
 localStorage.setItem("saved","yes");document.cookie="login=yes; path=/";
};
open.onsuccess=()=>{
 const get=open.result.transaction("logins").objectStore("logins").index("token").get("yes");
 get.onsuccess=()=>{const row=get.result;document.title=[row.date.getTime(),row.bytes[0],localStorage.saved,document.cookie].join("/")};
};
})();</script>`;
const form = `<title>Form</title><input aria-label="Account"><button onclick="document.title=document.querySelector('input').value">Submit</button>
<button onclick="confirm('Continue?')">Dialog</button><a href="#new">Next</a>
<script>console.log("ready")</script>`;

type Launch = () => Promise<{
  files?: import("../src/index.ts").EngineDeps["files"];
  transport: CdpTransport;
  dispose: () => Promise<void>;
}>;
export async function runConformance(launch: Launch) {
  let digest = "";
  const cert = globalThis.Bun.spawnSync([
    "openssl",
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-subj",
    "/CN=127.0.0.1",
    "-keyout",
    "/dev/stdout",
    "-out",
    "/dev/stdout",
  ]);
  const pem = cert.stdout.toString();
  const tls = globalThis.Bun.serve({
    fetch: () =>
      new Response(fixture, { headers: { "Content-Type": "text/html" } }),
    hostname: "127.0.0.1",
    port: 0,
    tls: { cert: pem, key: pem },
  });
  let restoring = false;
  const hits: string[] = [];
  const server = globalThis.Bun.serve({
    async fetch(request): Promise<Response> {
      const path = new URL(request.url).pathname;
      hits.push(path);
      if (path === "/submit" && request.method === "POST") {
        const file = (await request.formData()).get("file");
        if (file instanceof Blob) {
          digest = new globalThis.Bun.CryptoHasher("sha256")
            .update(await file.arrayBuffer())
            .digest("hex");
        }
      }
      if (path === "/download") {
        return new Response("file", {
          headers: { "Content-Disposition": "attachment" },
        });
      }
      if (path === "/redirect") {
        return Response.redirect(`${other}/blocked`);
      }
      if (path === "/slow") {
        await globalThis.Bun.sleep(3000);
        return new Response("", { headers: { "Content-Type": "image/gif" } });
      }
      const pages: Record<string, string> = {
        "/changed": `<button id="change" onclick="this.textContent='Changed'">Change</button><button style="display:none">Hidden</button><a href="/next">Go</a>`,
        "/frame": `<iframe src="${other}/child"></iframe>`,
        "/inject": `<button onclick="document.body.append(Object.assign(document.createElement('iframe'),{src:'${other}/child'}))">Inject</button>`,
        "/login": login(restoring),
        "/popup": `<button onclick="window.open('${other}/blocked')">Open</button>`,
        "/script-redirect": `<img src="/slow"><script>location.replace("/after")</script>`,
        "/tools": fixture,
      };
      return new Response(pages[path] ?? form, {
        headers: { "Content-Type": "text/html" },
      });
    },
    hostname: "127.0.0.1",
    port: 0,
  });
  const base = `http://127.0.0.1:${server.port}`;
  const other = `http://localhost:${server.port}`;
  let deny = false;
  const decisions: string[] = [];
  const early: string[] = [];
  const handlers = [
    "Target.setAutoAttach",
    "Page.enable",
    "Runtime.enable",
    "Network.enable",
    "Page.setLifecycleEventsEnabled",
  ];
  const configured = async () => {
    const browser = await launch();
    await browser.transport.send("Security.setIgnoreCertificateErrors", {
      ignore: true,
    });
    const commands: string[] = [];
    const sent = new Map<string, string[]>();
    const sessions = new Map<string, string>();
    browser.transport.on(({ method, params }) => {
      if (method === "Target.attachedToTarget") {
        sessions.set(
          String(params.sessionId),
          (params.targetInfo as { type: string }).type
        );
      }
    });
    const engine = createEngine(
      {
        ...browser.transport,
        send(method, params, id) {
          const kind = id ? sessions.get(id) : "browser";
          if (
            method === "Runtime.runIfWaitingForDebugger" &&
            (kind === "page" || kind === "iframe")
          ) {
            // Every page and frame target runs only after its handlers are on.
            const set = new Set(sent.get(id ?? ""));
            for (const needed of handlers) {
              if (!set.has(needed)) {
                early.push(`${kind}:${needed}`);
              }
            }
          }
          if (id) {
            sent.set(id, [...(sent.get(id) ?? []), method]);
          }
          commands.push(`${kind}:${method}`);
          return browser.transport.send(method, params, id);
        },
      },
      {
        clock: { now: Date.now },
        destination(origin, kind) {
          decisions.push(kind);
          return deny && origin === other ? "approval" : "allow";
        },
        files: browser.files,
        id: () => crypto.randomUUID(),
      }
    );
    const call = (command: Parameters<Call>[0], runId = "run", ms = 10_000) =>
      engine.execute({
        ...command,
        deadlineMs: Date.now() + ms,
        operationId: crypto.randomUUID(),
        scope: {
          backend: "browser_run",
          conversationId: "test",
          generation: 1,
          grantEpoch: 0,
          runId,
        },
      });
    const ok = async <T extends EngineToolCall>(command: T) => {
      const result = await call(command);
      if (!result.outcome.ok) {
        throw new Error(`${command.tool} ${result.outcome.code}`);
      }
      return browserResultSchemas[command.tool].parse(
        result.outcome
      ) as ReturnType<(typeof browserResultSchemas)[T["tool"]]["parse"]>;
    };
    const navigate = (path: string) =>
      ok({ input: { url: base + path }, tool: "browser_navigate" });
    const tabs = () => ok({ input: {}, tool: "browser_tabs" });
    const click = (selector: string) =>
      ok({ input: { selector }, tool: "browser_click" });
    const close = async () => {
      try {
        await engine.close();
      } finally {
        await browser.dispose();
      }
    };
    return { call, click, close, commands, engine, navigate, ok, tabs };
  };
  try {
    const first = await configured();
    let state: SavedBrowserState;
    try {
      const { engine, navigate, tabs, click, call, ok, commands } = first;
      await engine.start();
      const firstVisit = await call({
        input: { url: base },
        tool: "browser_navigate",
      });
      expect(firstVisit.newOrigins).toEqual([base]);
      if (!firstVisit.outcome.ok) {
        throw new Error("Navigation failed");
      }
      const { tabId } = browserResultSchemas.browser_navigate.parse(
        firstVisit.outcome
      );
      const logs = await ok({ input: {}, tool: "browser_console" });
      expect(logs.entries.map((entry) => entry.text)).toContain("ready");
      const requests = await ok({ input: {}, tool: "browser_network" });
      expect(requests.entries).toContainEqual(
        expect.objectContaining({
          origin: base,
          resourceType: "Document",
          status: 200,
        })
      );
      const ax = await ok({ input: {}, tool: "browser_snapshot" });
      if (ax.format !== "ax") {
        throw new Error("Expected default AX");
      }
      expect(
        ax.nodes.some(
          (node) => node.role === "textbox" && node.name === "Account"
        )
      ).toBe(true);
      const page = await ok({
        input: { format: "text" },
        tool: "browser_snapshot",
      });
      if (page.format !== "text") {
        throw new Error("Expected legacy format");
      }
      expect(page.snapshot.links[0]?.text).toBe("Next");
      await ok({
        input: { selector: "input", value: "first" },
        tool: "browser_fill",
      });
      const found = await ok({
        input: { name: "Account" },
        tool: "browser_find",
      });
      const ref = found.nodes[0]?.ref;
      if (!ref) {
        throw new Error("Missing account");
      }
      const type = { input: { ref, text: "!" }, tool: "browser_type" } as const;
      await ok(type);
      expect((await call(type, "other")).outcome).toMatchObject({
        code: "stale_ref",
      });
      const second = await ok({
        input: { url: `${base}/` },
        tool: "browser_new_tab",
      });
      expect((await call(type)).outcome).toMatchObject({ code: "stale_ref" });
      await ok({
        input: { selector: "input", value: "second" },
        tool: "browser_fill",
      });
      await click("button");
      await ok({ input: { selector: "button", tabId }, tool: "browser_click" });
      expect((await tabs()).tabs.map((t) => t.title)).toEqual([
        "first!",
        "second",
      ]);
      await ok({ input: { tabId: second.tabId }, tool: "browser_close_tab" });
      const screenshot = await call({ input: {}, tool: "browser_screenshot" });
      expect(screenshot.capture?.bytes[0]).toBe(137);
      const dialog = await call({
        input: { selector: "button+button" },
        tool: "browser_click",
      });
      expect(dialog.outcome).toMatchObject({ code: "dialog_pending" });
      if (dialog.outcome.ok) {
        throw new Error("Expected dialog");
      }
      await ok({
        input: { action: "dismiss", dialogId: dialog.outcome.dialogId },
        tool: "browser_dialog",
      });
      const inspect = () =>
        ok({ input: { action: "inspect" }, tool: "browser_dialog" });
      expect(await inspect()).toMatchObject({ outcome: "ok" });
      expect(await inspect()).toMatchObject({ outcome: null });
      await call({
        input: { selector: "button+button" },
        tool: "browser_click",
      });
      await engine.dismissIdleDialogs();
      expect(
        (await call({ input: {}, tool: "browser_tabs" })).outcome
      ).toMatchObject({ code: "dismissed_dialog" });
      // A dialog decided after the click's deadline keeps control.
      const late = await call(
        { input: { selector: "button+button" }, tool: "browser_click" },
        "run",
        300
      );
      expect(late.outcome).toMatchObject({ code: "dialog_pending" });
      await globalThis.Bun.sleep(500);
      if (late.outcome.ok) {
        throw new Error("Expected dialog");
      }
      await ok({
        input: { action: "dismiss", dialogId: late.outcome.dialogId },
        tool: "browser_dialog",
      });
      expect(engine.controlled()).toBe(true);
      expect(await inspect()).toMatchObject({ outcome: "ok" });
      // A dialog left pending by one run can be inspected and decided by the next.
      const held = await call({
        input: { selector: "button+button" },
        tool: "browser_click",
      });
      expect(held.outcome).toMatchObject({ code: "dialog_pending" });
      // Other calls are refused while the dialog holds the click.
      expect(
        (
          await call({
            input: { selector: "input", value: "x" },
            tool: "browser_fill",
          })
        ).outcome
      ).toMatchObject({ code: "dialog_pending" });
      const next = await call(
        { input: { action: "inspect" }, tool: "browser_dialog" },
        "next"
      );
      if (!(next.outcome.ok && "pending" in next.outcome)) {
        throw new Error(`Next run cannot inspect: ${JSON.stringify(next)}`);
      }
      const fresh = next.outcome.pending?.dialogId;
      expect(fresh).toBeDefined();
      expect(fresh).not.toBe(held.outcome.ok ? "" : held.outcome.dialogId);
      expect(
        (
          await call(
            {
              input: { action: "dismiss", dialogId: fresh ?? "" },
              tool: "browser_dialog",
            },
            "next"
          )
        ).outcome
      ).toMatchObject({ ok: true });
      expect(
        (await call({ input: {}, tool: "browser_tabs" }, "next")).outcome
      ).toMatchObject({ ok: true });
      const [beforeHash] = (
        await ok({ input: { role: "textbox" }, tool: "browser_find" })
      ).nodes;
      expect(await click("a")).toMatchObject({ navigation: "same_document" });
      expect(
        (
          await call({
            input: { ref: beforeHash?.ref ?? "", text: "x" },
            tool: "browser_type",
          })
        ).outcome
      ).toMatchObject({ code: "stale_ref" });
      await navigate("/changed");
      const [change] = (
        await ok({ input: { name: "Change" }, tool: "browser_find" })
      ).nodes;
      const edit = {
        input: { ref: change?.ref },
        tool: "browser_click",
      } as const;
      await ok(edit);
      expect((await call(edit)).outcome).toMatchObject({ code: "stale_ref" });
      expect(
        (
          await call({
            input: { selector: "button+button" },
            tool: "browser_click",
          })
        ).outcome
      ).toMatchObject({ code: "stale_ref" });
      expect(await click("a")).toMatchObject({ navigation: "new_document" });
      expect(
        await ok({
          input: { url: `${base}/script-redirect` },
          tool: "browser_navigate",
        })
      ).toMatchObject({ ok: true });
      expect(engine.controlled()).toBe(true);
      await tools(call, base, `https://127.0.0.1:${tls.port}/`, () => digest);
      // An approved new origin covers the whole navigation, including a
      // redirect within that origin, and nothing after the command.
      const hop = globalThis.Bun.serve({
        fetch: (request) =>
          new URL(request.url).pathname === "/hop"
            ? Response.redirect("/landed")
            : new Response(form, { headers: { "Content-Type": "text/html" } }),
        hostname: "127.0.0.1",
        port: 0,
      });
      try {
        const approvedOrigin = `http://127.0.0.1:${hop.port}`;
        const policy = {
          approvedOrigins: [approvedOrigin],
          newDestinations: true,
          visitedOrigins: [base],
        };
        const run = (url: string, approvedOrigins: string[]) =>
          engine.execute(
            {
              deadlineMs: Date.now() + 10_000,
              input: { url },
              operationId: crypto.randomUUID(),
              scope: {
                backend: "browser_run",
                conversationId: "test",
                generation: 1,
                grantEpoch: 0,
                runId: "run",
              },
              tool: "browser_navigate",
            },
            { ...policy, approvedOrigins }
          );
        expect(
          (await run(`${approvedOrigin}/hop`, [approvedOrigin])).outcome
        ).toMatchObject({
          ok: true,
          origin: approvedOrigin,
        });
        expect((await run(`${base}/tools`, [])).outcome.ok).toBe(true);
        const lateOrigin = `http://localhost:${hop.port}`;
        expect((await run(`${lateOrigin}/hop`, [])).outcome).toMatchObject({
          code: "approval_required",
          origin: lateOrigin,
        });
        expect(
          (
            await engine.execute(
              {
                deadlineMs: Date.now() + 10_000,
                input: {},
                operationId: crypto.randomUUID(),
                scope: {
                  backend: "browser_run",
                  conversationId: "test",
                  generation: 1,
                  grantEpoch: 0,
                  runId: "run",
                },
                tool: "browser_tabs",
              },
              { ...policy, approvedOrigins: [], newDestinations: false }
            )
          ).outcome.ok
        ).toBe(true);
      } finally {
        hop.stop(true);
      }
      await navigate("/frame");
      const resume = commands.indexOf("iframe:Runtime.runIfWaitingForDebugger");
      expect(commands.slice(0, resume)).toContain(
        "iframe:Target.setAutoAttach"
      );
      expect(resume).toBeGreaterThan(0);
      expect(hits).toContain("/child");
      // The cross-site frame's document request was checked as a subresource.
      expect(decisions).toContain("subresource");
      expect(early).toEqual([]);
      deny = true;
      await navigate("/tools");
      const jump = await call({
        input: { expression: `location.href="${other}/blocked"` },
        tool: "browser_evaluate",
      });
      expect(jump.outcome).toMatchObject({
        code: "approval_required",
        origin: other,
      });
      await navigate("/popup");
      const popup = await call({
        input: { selector: "button" },
        tool: "browser_click",
      });
      expect(popup.outcome).toMatchObject({ code: "approval_required" });
      await eventually(() => decisions.includes("popup"));
      expect(commands).toContain("browser:Fetch.enable");
      expect(
        (
          await call({
            input: { tabId, url: `${base}/redirect` },
            tool: "browser_navigate",
          })
        ).outcome
      ).toMatchObject({ code: "approval_required", origin: other });
      expect(decisions).toContain("redirect");
      expect(early).toEqual([]);
      expect(hits).not.toContain("/blocked");
      await navigate("/inject");
      expect(await click("button")).toMatchObject({ ok: true });
      deny = false;
      await navigate("/login");
      await eventually(async () =>
        (await tabs()).tabs.some((t) => t.title === "42/7/yes/login=yes")
      );
      const before = hits.length;
      ({ state } = await engine.exportState([base]));
      expect(state.origins[0]?.indexedDB?.[0]?.version).toBe(3);
      const extra = state.origins[0]?.indexedDB?.[0]?.stores.find(
        (store) => store.name === "extra"
      );
      expect(extra?.records).toEqual([
        { key: "after", value: { plain: true } },
      ]);
      expect(state.trimmed).toBe(2);
      expect(hits.slice(before)).not.toContain("/");
      const remaining = 8 - (await tabs()).tabs.length;
      await Promise.all(
        Array.from({ length: remaining }, () =>
          ok({ input: {}, tool: "browser_new_tab" })
        )
      );
      expect(
        (await call({ input: {}, tool: "browser_new_tab" })).outcome
      ).toMatchObject({ code: "busy" });
      expect((await tabs()).tabs).toHaveLength(8);
      // One more since the approved redirect origin above was visited.
      expect((await engine.exportState([base])).state.origins).toHaveLength(3);
    } finally {
      await first.close();
    }
    const fresh = await configured();
    try {
      await fresh.engine.start();
      // Disable first-visit seeding so only restored state can satisfy the assertion.
      restoring = true;
      expect(state.cookies[0]?.value).toBe("yes");
      expect(await fresh.engine.restoreState(state)).toEqual({ trimmed: 2 });
      await eventually(async () =>
        (await fresh.tabs()).tabs.some(
          (t) => t.current && t.title === "42/7/yes/login=yes"
        )
      );
      const { call, engine } = fresh;
      await fresh.ok({ input: { url: base }, tool: "browser_new_tab" });
      // The timer fires with no operation in progress, before the next run arrives.
      expect(
        (
          await call({
            input: { expression: "setTimeout(()=>alert('between runs'),300)" },
            tool: "browser_evaluate",
          })
        ).outcome.ok
      ).toBe(true);
      await eventually(async () => {
        const { outcome } = await call(
          { input: { action: "inspect" }, tool: "browser_dialog" },
          "next"
        );
        return outcome.ok && "pending" in outcome && !!outcome.pending;
      });
      const inspect = await call(
        { input: { action: "inspect" }, tool: "browser_dialog" },
        "next"
      );
      expect(inspect.outcome).toMatchObject({
        pending: { message: "between runs" },
      });
      await engine.dismissIdleDialogs();
      expect(
        (await call({ input: {}, tool: "browser_tabs" }, "next")).outcome
      ).toMatchObject({ code: "dismissed_dialog" });
      const timeout = await call(
        {
          input: { expression: "new Promise(()=>{})" },
          tool: "browser_evaluate",
        },
        "next"
      );
      expect(timeout.outcome).toMatchObject({ code: "timeout" });
      expect(engine.controlled()).toBe(false);
    } finally {
      await fresh.close();
    }
  } finally {
    tls.stop(true);
    server.stop(true);
  }
}
async function eventually(check: () => boolean | Promise<boolean>) {
  for (let i = 0; i < 100; i += 1) {
    // biome-ignore lint/performance/noAwaitInLoops: poll until the event arrives
    if (await check()) {
      return;
    }
    await globalThis.Bun.sleep(25);
  }
  throw new Error("Fixture condition never became true");
}
