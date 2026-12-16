// biome-ignore-all lint/suspicious/noMisplacedAssertion: shared test body invoked by each host test
import { expect } from "bun:test";
import { browserResultSchemas } from "@repo/protocol/browser";
import type { SavedBrowserState } from "../src/index.ts";
import {
  type CdpTransport,
  createEngine,
  type EngineToolCall,
} from "../src/index.ts";

const login = `<script>
const open=indexedDB.open("accounts",3);
open.onupgradeneeded=()=>{
 const store=open.result.createObjectStore("logins",{keyPath:"id",autoIncrement:true});
 store.createIndex("token","token",{unique:true});
 store.add({token:"yes",date:new Date(42),bytes:new Uint8Array([7])});
 localStorage.setItem("saved","yes");document.cookie="login=yes; path=/";
};
open.onsuccess=()=>{
 const get=open.result.transaction("logins").objectStore("logins").index("token").get("yes");
 get.onsuccess=()=>{const row=get.result;document.title=[row.date.getTime(),row.bytes[0],localStorage.saved,document.cookie].join("/")};
};
</script>`;
const form = `<title>Form</title><input aria-label="Account"><button onclick="document.title=document.querySelector('input').value">Submit</button>
<button onclick="confirm('Continue?')">Dialog</button><a href="#new">Next</a>
<script>console.log("ready")</script>`;

type Launch = () => Promise<{
  transport: CdpTransport;
  dispose: () => Promise<void>;
}>;
export async function runConformance(launch: Launch) {
  let restoring = false;
  const hits: string[] = [];
  const server = globalThis.Bun.serve({
    fetch(request): Response {
      const path = new URL(request.url).pathname;
      hits.push(path);
      if (path === "/redirect") {
        return Response.redirect(`${other}/blocked`);
      }
      const pages: Record<string, string> = {
        "/frame": `<iframe src="${other}/child"></iframe>`,
        "/login": restoring
          ? login.replace(
              "open.onupgradeneeded=()=>{",
              "open.onupgradeneeded=()=>{return;"
            )
          : login,
        "/popup": `<button onclick="window.open('${other}/blocked')">Open</button>`,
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
  const configured = async () => {
    const browser = await launch();
    const commands: string[] = [];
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
          commands.push(`${id ? sessions.get(id) : "browser"}:${method}`);
          return browser.transport.send(method, params, id);
        },
      },
      {
        clock: { now: Date.now },
        destination(origin, kind) {
          decisions.push(kind);
          return deny && origin === other ? "approval" : "allow";
        },
        id: () => crypto.randomUUID(),
      }
    );
    const call = (command: EngineToolCall, runId = "run") =>
      engine.execute({
        ...command,
        deadlineMs: Date.now() + 10_000,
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
      const { tabId } = await navigate("/");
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
        "first",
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
      await navigate("/frame");
      const resume = commands.indexOf("iframe:Runtime.runIfWaitingForDebugger");
      expect(commands.slice(0, resume)).toContain(
        "iframe:Target.setAutoAttach"
      );
      expect(resume).toBeGreaterThan(0);
      expect(hits).toContain("/child");
      deny = true;
      await navigate("/popup");
      await call({ input: { selector: "button" }, tool: "browser_click" });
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
      expect(hits).not.toContain("/blocked");
      deny = false;
      await navigate("/login");
      await eventually(async () =>
        (await tabs()).tabs.some((t) => t.title === "42/7/yes/login=yes")
      );
      const before = hits.length;
      ({ state } = await engine.exportState([base]));
      expect(state.origins[0]?.indexedDB?.[0]?.version).toBe(3);
      expect(hits.slice(before)).not.toContain("/");
    } finally {
      await first.close();
    }
    const fresh = await configured();
    try {
      await fresh.engine.start();
      // Disable first-visit seeding so only restored state can satisfy the assertion.
      restoring = true;
      expect(state.cookies[0]?.value).toBe("yes");
      expect(await fresh.engine.restoreState(state)).toEqual({ trimmed: 0 });
      await eventually(async () =>
        (await fresh.tabs()).tabs.some(
          (t) => t.current && t.title === "42/7/yes/login=yes"
        )
      );
    } finally {
      await fresh.close();
    }
  } finally {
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
