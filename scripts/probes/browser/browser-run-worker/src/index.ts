// The B1 Browser Run probe Worker. Every route acquires its own session with
// the native binding, drives it over raw CDP from `connectSession`, and closes
// it in a `finally`. browser-run.ts calls the routes and judges the answers.
//
//   GET  /limits           the account's Browser Run limits
//   POST /guardrails       Guardrails on navigation, subresources and WebSockets
//   POST /popup            a popup paused before its first request
//   POST /idb              per-origin export and restore of an IndexedDB login
//   POST /liveview/start   a session with a page and a `full` Live View link
//   POST /liveview/close   closeSession on that session
//   POST /hold-inline      one request holds an idle connection, then uses it
//   POST /hold/start       a Durable Object acquires and holds a connection
//   POST /hold/check       the object uses the held connection, then closes
import { Cdp, webSocketTransport } from "../../lib/cdp.ts";

interface Connection {
  sessionId: string;
  webSocket: { fetch: (url: string, init: RequestInit) => Promise<Response> };
}
interface LiveView {
  devtoolsFrontendUrl: string;
  id: string;
  options: { mode: string };
  webSocketDebuggerUrl: string;
}
interface BrowserRun {
  acquire: (
    options?: Record<string, unknown>
  ) => Promise<{ sessionId: string }>;
  closeSession: (sessionId: string) => Promise<unknown>;
  connectSession: (sessionId: string) => Promise<Connection>;
  getLiveView: (
    sessionId: string,
    options?: Record<string, unknown>
  ) => Promise<LiveView>;
  getSession: (sessionId: string) => Promise<unknown>;
  limits: () => Promise<unknown>;
}
interface DurableObjectStub {
  fetch: (request: Request) => Promise<Response>;
}
interface Env {
  /** Set only by `wrangler dev --var ALL_ROUTES:1`; a deployed copy serves /hold/* alone. */
  ALL_ROUTES?: string;
  BROWSER: BrowserRun;
  HOLDER: {
    get: (id: unknown) => DurableObjectStub;
    idFromName: (name: string) => unknown;
  };
}
interface DurableObjectState {
  storage: {
    get: <T>(key: string) => Promise<T | undefined>;
    put: (key: string, value: unknown) => Promise<void>;
  };
}

type Json = Record<string, unknown>;

const FIXTURE_ORIGIN = "https://login.bc0-probe.test";
const BLANK = "<!doctype html><html><head></head><body></body></html>";
const LOGIN_PAGE = `<!doctype html><title>login</title><script>
(async () => {
  const db = await new Promise((resolve, reject) => {
    const open = indexedDB.open("auth", 3);
    open.onupgradeneeded = () => {
      const tokens = open.result.createObjectStore("tokens", { keyPath: "id" });
      tokens.createIndex("byUser", "user", { unique: false });
      open.result.createObjectStore("log", { autoIncrement: true });
    };
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
  });
  const tx = db.transaction(["tokens", "log"], "readwrite");
  tx.objectStore("tokens").put({ id: "session", user: "probe", token: "tok-" + crypto.randomUUID(),
    issued: new Date(), bytes: new Uint8Array([1, 2, 3, 250]) });
  tx.objectStore("log").add("login");
  await new Promise((resolve) => { tx.oncomplete = resolve; });
  localStorage.setItem("who", "probe");
  document.cookie = "sid=abc123; path=/; max-age=3600; secure";
  document.title = "ready";
})();
</script>`;

// Typed values the probe checks: Date and Uint8Array. The engine will port
// Playwright's full serializer; this is enough to see them survive.
const SERIALIZER = `
const ser = (v) => v instanceof Date ? { $d: v.toISOString() }
  : v instanceof Uint8Array ? { $u8: Array.from(v) }
  : Array.isArray(v) ? v.map(ser)
  : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, ser(x)]))
  : v;
const des = (v) => v && typeof v === "object" && "$d" in v ? new Date(v.$d)
  : v && typeof v === "object" && "$u8" in v ? new Uint8Array(v.$u8)
  : Array.isArray(v) ? v.map(des)
  : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, des(x)]))
  : v;
const req = (r) => new Promise((resolve, reject) => { r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });
`;

const EXPORT_SCRIPT = `(async () => {${SERIALIZER}
  const out = { localStorage: Object.entries(localStorage), databases: [] };
  for (const info of await indexedDB.databases()) {
    const db = await req(indexedDB.open(info.name));
    const stores = [];
    for (const name of db.objectStoreNames) {
      const store = db.transaction(name).objectStore(name);
      const records = [];
      await new Promise((resolve, reject) => {
        const cursor = store.openCursor();
        cursor.onsuccess = () => {
          const c = cursor.result;
          if (!c) return resolve();
          records.push({ key: ser(c.primaryKey), value: ser(c.value) });
          c.continue();
        };
        cursor.onerror = () => reject(cursor.error);
      });
      const indexes = Array.from(store.indexNames).map((n) => {
        const i = store.index(n);
        return { keyPath: i.keyPath, multiEntry: i.multiEntry, name: n, unique: i.unique };
      });
      stores.push({ autoIncrement: store.autoIncrement, indexes, keyPath: store.keyPath, name, records });
    }
    out.databases.push({ name: info.name, stores, version: db.version });
    db.close();
  }
  return JSON.stringify(out);
})()`;

function importScript(state: string): string {
  return `(async () => {${SERIALIZER}
  const state = ${state};
  for (const [k, v] of state.localStorage) localStorage.setItem(k, v);
  for (const database of state.databases) {
    const open = indexedDB.open(database.name, database.version);
    open.onupgradeneeded = () => {
      for (const s of database.stores) {
        const store = open.result.createObjectStore(s.name, { autoIncrement: s.autoIncrement, keyPath: s.keyPath });
        for (const i of s.indexes) store.createIndex(i.name, i.keyPath, { multiEntry: i.multiEntry, unique: i.unique });
      }
    };
    const db = await req(open);
    for (const s of database.stores) {
      const tx = db.transaction(s.name, "readwrite");
      const store = tx.objectStore(s.name);
      for (const r of s.records) {
        if (s.keyPath === null) store.put(des(r.value), des(r.key)); else store.put(des(r.value));
      }
      await new Promise((resolve, reject) => { tx.oncomplete = resolve; tx.onerror = () => reject(tx.error); });
    }
    db.close();
  }
  return true;
})()`;
}

const CHECK_SCRIPT = `(async () => {${SERIALIZER}
  const db = await req(indexedDB.open("auth"));
  const record = await req(db.transaction("tokens").objectStore("tokens").get("session"));
  const log = await req(db.transaction("log").objectStore("log").getAll());
  const byUser = await req(db.transaction("tokens").objectStore("tokens").index("byUser").get("probe"));
  return JSON.stringify({
    bytesTyped: record?.bytes instanceof Uint8Array, cookie: document.cookie,
    indexWorks: byUser?.id === "session", issuedTyped: record?.issued instanceof Date,
    localStorage: localStorage.getItem("who"), log, token: record?.token, version: db.version,
  });
})()`;

async function connect(env: Env, sessionId: string): Promise<Cdp> {
  const connection = await env.BROWSER.connectSession(sessionId);
  const response = await connection.webSocket.fetch(
    "https://browser-binding.invalid",
    {
      headers: { Upgrade: "websocket" },
    }
  );
  const socket = (
    response as Response & { webSocket?: WebSocket & { accept: () => void } }
  ).webSocket;
  if (!socket) {
    throw new Error("Browser Run did not return a WebSocket");
  }
  socket.accept();
  return new Cdp(webSocketTransport(socket));
}

async function withSession<T>(
  env: Env,
  options: Json,
  work: (cdp: Cdp, sessionId: string) => Promise<T>
): Promise<T> {
  const { sessionId } = await env.BROWSER.acquire(options);
  let cdp: Cdp | undefined;
  try {
    cdp = await connect(env, sessionId);
    return await work(cdp, sessionId);
  } finally {
    cdp?.close();
    await env.BROWSER.closeSession(sessionId).catch(() => undefined);
  }
}

async function openPage(cdp: Cdp): Promise<string> {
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
  return sessionId;
}

async function navigate(
  cdp: Cdp,
  sessionId: string,
  url: string
): Promise<string> {
  const loaded = cdp.waitFor(
    "Page.loadEventFired",
    20_000,
    (_, id) => id === sessionId
  );
  const result = (await cdp.send("Page.navigate", { url }, sessionId)) as {
    errorText?: string;
  };
  if (result.errorText) {
    loaded.catch(() => undefined);
    return result.errorText;
  }
  await loaded;
  return "loaded";
}

async function evaluate(
  cdp: Cdp,
  sessionId: string,
  expression: string,
  contextId?: number
): Promise<unknown> {
  const params: Json = {
    awaitPromise: true,
    expression,
    returnByValue: true,
    userGesture: true,
  };
  if (contextId !== undefined) {
    params.contextId = contextId;
  }
  const reply = (await cdp.send("Runtime.evaluate", params, sessionId)) as {
    exceptionDetails?: { exception?: { description?: string }; text?: string };
    result: { value?: unknown };
  };
  if (reply.exceptionDetails) {
    throw new Error(
      reply.exceptionDetails.exception?.description ??
        reply.exceptionDetails.text ??
        "evaluate failed"
    );
  }
  return reply.result.value;
}

const WS_TEST = (url: string) => `new Promise((done) => {
  const s = new WebSocket(${JSON.stringify(url)});
  s.onopen = () => { s.close(); done("open"); };
  s.onerror = () => done("error");
  setTimeout(() => done("timeout"), 8000);
})`;
const FETCH_TEST = (url: string) =>
  `fetch(${JSON.stringify(url)}, { mode: "no-cors" }).then(() => "fetched", (e) => "blocked: " + e.message)`;
const ECHO = "wss://ws.postman-echo.com/raw";

async function guardrails(env: Env): Promise<Json> {
  const strict = await withSession(
    env,
    { guardrails: { allowedDomains: ["example.com"] }, keepAlive: 60_000 },
    async (cdp) => {
      const network: string[] = [];
      cdp.on("Network.responseReceived", (params) => {
        const response = params.response as { status: number; url: string };
        network.push(`${response.status} ${response.url}`);
      });
      cdp.on("Network.loadingFailed", (params) => {
        network.push(
          `failed ${String(params.errorText)} ${String(params.type)}`
        );
      });
      const page = await openPage(cdp);
      await cdp.send("Network.enable", {}, page);
      const allowed = await navigate(cdp, page, "https://example.com/");
      const subresource = await evaluate(
        cdp,
        page,
        FETCH_TEST("https://example.org/")
      );
      const afterFetch = [...network];
      const webSocket = await evaluate(cdp, page, WS_TEST(ECHO));
      const other = await openPage(cdp);
      await cdp.send("Network.enable", {}, other);
      const blockedNavigation = await navigate(
        cdp,
        other,
        "https://example.org/"
      );
      const blockedPage = String(
        await evaluate(
          cdp,
          other,
          "document.title + ' | ' + document.body.innerText.slice(0, 200)"
        )
      );
      return {
        afterFetch,
        allowed,
        blockedNavigation,
        blockedPage,
        network,
        subresource,
        webSocket,
      };
    }
  );
  const control = await withSession(
    env,
    {
      guardrails: { allowedDomains: ["example.com", "ws.postman-echo.com"] },
      keepAlive: 60_000,
    },
    async (cdp) => {
      const page = await openPage(cdp);
      await navigate(cdp, page, "https://example.com/");
      return { webSocket: await evaluate(cdp, page, WS_TEST(ECHO)) };
    }
  );
  return { control, strict };
}

/**
 * Opens a popup under browser-level auto-attach with waitForDebuggerOnStart.
 * `level: "target"` installs Fetch on the popup's own session before
 * resuming it, as the spec's controller does. `level: "browser"` enables
 * Fetch on the browser connection before the popup exists.
 */
async function popupOnce(env: Env, level: "browser" | "target"): Promise<Json> {
  return await withSession(env, { keepAlive: 60_000 }, async (cdp) => {
    const opener = await openPage(cdp);
    await navigate(cdp, opener, "https://example.com/");
    await cdp.send("Target.setAutoAttach", {
      autoAttach: true,
      flatten: true,
      waitForDebuggerOnStart: true,
    });
    const pausedUrls: string[] = [];
    cdp.on("Fetch.requestPaused", (paused, id) => {
      pausedUrls.push(
        `${id ? "target" : "browser"} ${(paused.request as { url: string }).url}`
      );
      cdp
        .send("Fetch.continueRequest", { requestId: paused.requestId }, id)
        .catch(() => undefined);
    });
    if (level === "browser") {
      await cdp.send("Fetch.enable", {
        patterns: [{ urlPattern: "*example.org*" }],
      });
    }
    const attached = cdp.waitFor(
      "Target.attachedToTarget",
      15_000,
      (info) => (info.targetInfo as { type?: string }).type === "page"
    );
    const popupUrl = "https://example.org/?bc0-popup=1";
    await evaluate(
      cdp,
      opener,
      `window.open(${JSON.stringify(popupUrl)}) !== null`
    );
    const { params } = await attached;
    const popupSession = params.sessionId as string;
    if (level === "target") {
      await cdp.send(
        "Fetch.enable",
        { patterns: [{ urlPattern: "*" }] },
        popupSession
      );
    }
    // Hold the popup un-resumed for a while: a request seen now left (or
    // would have left) before the engine let the target run.
    await new Promise((resolve) => setTimeout(resolve, 3000));
    const beforeResume = [...pausedUrls];
    await cdp.send("Runtime.runIfWaitingForDebugger", {}, popupSession);
    await new Promise((resolve) => setTimeout(resolve, 4000));
    return {
      documentPaused: pausedUrls.some((entry) => entry.endsWith(popupUrl)),
      documentPausedBeforeResume: beforeResume.some((entry) =>
        entry.endsWith(popupUrl)
      ),
      pausedUrls: pausedUrls.slice(0, 10),
      popupUrl,
      targetUrlAtAttach: (params.targetInfo as { url?: string }).url,
      waitingForDebugger: params.waitingForDebugger,
    };
  });
}

async function popup(env: Env): Promise<Json> {
  return {
    browserFetch: await popupOnce(env, "browser"),
    targetFetch: await popupOnce(env, "target"),
  };
}

/** Answers every request to the fixture origin from inside the browser. */
async function serveFixture(
  cdp: Cdp,
  sessionId: string,
  pages: Record<string, string>
) {
  await cdp.send(
    "Fetch.enable",
    {
      patterns: [
        { requestStage: "Request", urlPattern: `${FIXTURE_ORIGIN}/*` },
      ],
    },
    sessionId
  );
  cdp.on("Fetch.requestPaused", (params, id) => {
    if (id !== sessionId) {
      return;
    }
    const path = new URL((params.request as { url: string }).url).pathname;
    const body = pages[path] ?? BLANK;
    cdp
      .send(
        "Fetch.fulfillRequest",
        {
          body: btoa(body),
          requestId: params.requestId,
          responseCode: 200,
          responseHeaders: [{ name: "content-type", value: "text/html" }],
        },
        sessionId
      )
      .catch(() => undefined);
  });
}

async function isolatedWorld(cdp: Cdp, sessionId: string): Promise<number> {
  const { frameTree } = (await cdp.send(
    "Page.getFrameTree",
    {},
    sessionId
  )) as {
    frameTree: { frame: { id: string } };
  };
  const { executionContextId } = (await cdp.send(
    "Page.createIsolatedWorld",
    { frameId: frameTree.frame.id, worldName: "agentum-storage" },
    sessionId
  )) as { executionContextId: number };
  return executionContextId;
}

async function indexedDbRoundTrip(env: Env): Promise<Json> {
  const exported = await withSession(
    env,
    { keepAlive: 60_000 },
    async (cdp) => {
      const login = await openPage(cdp);
      await serveFixture(cdp, login, { "/login": LOGIN_PAGE });
      await navigate(cdp, login, `${FIXTURE_ORIGIN}/login`);
      for (let tries = 0; tries < 50; tries += 1) {
        // biome-ignore lint/performance/noAwaitInLoops: polling the page
        if ((await evaluate(cdp, login, "document.title")) === "ready") {
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      // Export the way the engine will: a hidden page on the origin answered
      // with a blank document, an isolated world, cursors.
      const hidden = await openPage(cdp);
      await serveFixture(cdp, hidden, {});
      await navigate(cdp, hidden, `${FIXTURE_ORIGIN}/`);
      const world = await isolatedWorld(cdp, hidden);
      const state = (await evaluate(
        cdp,
        hidden,
        EXPORT_SCRIPT,
        world
      )) as string;
      const { cookies } = (await cdp.send("Storage.getCookies")) as {
        cookies: Json[];
      };
      return {
        cookies: cookies.filter((cookie) =>
          String(cookie.domain).includes("bc0-probe.test")
        ),
        state,
      };
    }
  );
  const restored = await withSession(
    env,
    { keepAlive: 60_000 },
    async (cdp) => {
      await cdp.send("Storage.setCookies", { cookies: exported.cookies });
      const hidden = await openPage(cdp);
      await serveFixture(cdp, hidden, {});
      await navigate(cdp, hidden, `${FIXTURE_ORIGIN}/`);
      const world = await isolatedWorld(cdp, hidden);
      await evaluate(cdp, hidden, importScript(exported.state), world);
      await cdp.send("Target.closeTarget", {
        targetId: (
          (await cdp.send("Target.getTargetInfo", {}, hidden)) as {
            targetInfo: { targetId: string };
          }
        ).targetInfo.targetId,
      });
      const page = await openPage(cdp);
      await serveFixture(cdp, page, {});
      await navigate(cdp, page, `${FIXTURE_ORIGIN}/check`);
      return JSON.parse(
        (await evaluate(cdp, page, CHECK_SCRIPT)) as string
      ) as Json;
    }
  );
  const state = JSON.parse(exported.state) as {
    databases: {
      stores: { name: string; records: { value?: { token?: string } }[] }[];
    }[];
  };
  const tokens = state.databases
    .flatMap((database) => database.stores)
    .find((store) => store.name === "tokens");
  const token = tokens?.records.at(0)?.value?.token;
  return {
    exportedBytes: exported.state.length,
    exportedCookies: exported.cookies.length,
    exportedToken: token,
    restored,
  };
}

/**
 * Holds one CDP connection idle inside a single request, then uses it. This
 * runs under `wrangler dev --remote`, which has no Durable Objects, so it
 * answers the Browser Run half of the question: does the session keep an
 * idle CDP connection open? The Durable Object half (eviction) needs the
 * deployed Holder.
 */
async function holdInline(env: Env, idleMs: number): Promise<Json> {
  return await withSession(
    env,
    { keepAlive: 1_200_000 },
    async (cdp, sessionId) => {
      const before = await cdp.send("Browser.getVersion");
      const page = await openPage(cdp);
      await navigate(cdp, page, "https://example.com/");
      const started = Date.now();
      await new Promise((resolve) => setTimeout(resolve, idleMs));
      const result: Json = {
        closedDuringIdle: cdp.closed,
        idleMs: Date.now() - started,
        product: before.product,
        session: await env.BROWSER.getSession(sessionId),
      };
      try {
        result.title = await evaluate(cdp, page, "document.title");
        result.held = true;
      } catch (error) {
        result.held = false;
        result.error = error instanceof Error ? error.message : String(error);
      }
      return result;
    }
  );
}

async function liveViewStart(env: Env): Promise<Json> {
  const { sessionId } = await env.BROWSER.acquire({ keepAlive: 180_000 });
  const cdp = await connect(env, sessionId);
  try {
    const page = await openPage(cdp);
    await navigate(cdp, page, "https://example.com/");
    const view = await env.BROWSER.getLiveView(sessionId, {
      expiresInMs: 300_000,
      mode: "full",
    });
    return {
      devtoolsFrontendUrl: view.devtoolsFrontendUrl,
      mode: view.options.mode,
      sessionId,
      webSocketDebuggerUrl: view.webSocketDebuggerUrl,
    };
  } catch (error) {
    await env.BROWSER.closeSession(sessionId).catch(() => undefined);
    throw error;
  } finally {
    cdp.close();
  }
}

export class Holder {
  private cdp: Cdp | undefined;
  private lastUse = 0;
  private readonly env: Env;
  private readonly state: DurableObjectState;

  constructor(state: DurableObjectState, env: Env) {
    this.state = state;
    this.env = env;
  }

  async fetch(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (path === "/hold/start") {
      return Response.json(await this.start());
    }
    if (path === "/hold/check") {
      return Response.json(await this.check());
    }
    return new Response("not found", { status: 404 });
  }

  private async start(): Promise<Json> {
    let keepAliveMs = 1_200_000;
    let acquired: { sessionId: string };
    let keepAliveError: string | undefined;
    try {
      acquired = await this.env.BROWSER.acquire({ keepAlive: keepAliveMs });
    } catch (error) {
      keepAliveError = error instanceof Error ? error.message : String(error);
      keepAliveMs = 600_000;
      acquired = await this.env.BROWSER.acquire({ keepAlive: keepAliveMs });
    }
    await this.state.storage.put("sessionId", acquired.sessionId);
    try {
      this.cdp = await connect(this.env, acquired.sessionId);
    } catch (error) {
      await this.env.BROWSER.closeSession(acquired.sessionId).catch(
        () => undefined
      );
      throw error;
    }
    const version = await this.cdp.send("Browser.getVersion");
    this.lastUse = Date.now();
    return {
      keepAliveError,
      keepAliveMs,
      product: version.product,
      startedAt: this.lastUse,
    };
  }

  private async check(): Promise<Json> {
    const sessionId = await this.state.storage.get<string>("sessionId");
    const result: Json = {
      session: sessionId ? await this.env.BROWSER.getSession(sessionId) : null,
    };
    if (!this.cdp) {
      result.held = false;
      result.reason =
        "the object no longer has the connection in memory (evicted or restarted)";
    } else if (this.cdp.closed) {
      result.held = false;
      result.reason = "the connection closed during the idle";
    } else {
      result.idleMs = Date.now() - this.lastUse;
      try {
        const version = await this.cdp.send("Browser.getVersion");
        result.held = true;
        result.product = version.product;
      } catch (error) {
        result.held = false;
        result.reason = error instanceof Error ? error.message : String(error);
      }
    }
    this.cdp?.close();
    this.cdp = undefined;
    if (sessionId) {
      await this.env.BROWSER.closeSession(sessionId).catch(() => undefined);
    }
    return result;
  }
}

async function route(request: Request, env: Env): Promise<Json> {
  const path = new URL(request.url).pathname;
  switch (path) {
    case "/hold-inline":
      return await holdInline(
        env,
        Number(new URL(request.url).searchParams.get("idleMs") ?? 600_000)
      );
    case "/limits":
      return { limits: await env.BROWSER.limits() };
    case "/guardrails":
      return await guardrails(env);
    case "/popup":
      return await popup(env);
    case "/idb":
      return await indexedDbRoundTrip(env);
    case "/liveview/start":
      return await liveViewStart(env);
    case "/liveview/close": {
      const { sessionId } = (await request.json()) as { sessionId: string };
      return { closed: await env.BROWSER.closeSession(sessionId) };
    }
    default:
      throw new Error(`unknown route ${path}`);
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (path.startsWith("/hold/")) {
      return await env.HOLDER.get(env.HOLDER.idFromName("hold")).fetch(request);
    }
    if (env.ALL_ROUTES !== "1") {
      return new Response("not found", { status: 404 });
    }
    try {
      return Response.json(await route(request, env));
    } catch (error) {
      return Response.json(
        { error: error instanceof Error ? error.message : String(error) },
        { status: 500 }
      );
    }
  },
};
