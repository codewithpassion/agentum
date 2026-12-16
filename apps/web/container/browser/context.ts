import {
  type CdpEvent,
  type CdpTransport,
  TRANSPORT_CLOSED,
} from "@repo/browser-engine";
import { authorizeHeaders, type Claim } from "./policy.ts";

type Json = Record<string, unknown>;
interface DocumentInfo {
  loader: string;
  origin: string;
  session: string;
}
interface Navigation {
  network?: string;
  previous?: string;
  session: string;
  target: string;
  url: string;
}
const contextMethods = new Set([
  "Target.createTarget",
  "Browser.setDownloadBehavior",
  "Storage.getCookies",
  "Storage.setCookies",
]);
const shared = new Set([
  "Target.setAutoAttach",
  "Target.setDiscoverTargets",
  "Fetch.enable",
  "Fetch.disable",
]);

// The browser owns discovery and automatic attachment once, across contexts.
// Install Fetch per target before resume, so even a popup's first pause has
// an unambiguous conversation. Only document pauses go to the engine.
export function scopedTransport(
  browser: CdpTransport,
  browserContextId: string
) {
  const listeners = new Set<(event: CdpEvent) => void>();
  const closing = new Set<string>();
  const sessions = new Map<string, string>();
  const documents = new Map<string, DocumentInfo>();
  const requests = new Map<string, DocumentInfo>();
  const pages = new Set<string>();
  let dirty = true;
  let lastExport = 0;
  let cookies = "";
  // DOMStorage reports localStorage changes. Cookie writes (including
  // document.cookie) are sampled, and IndexedDB gets a full periodic export.
  async function needsExport() {
    if (dirty || Date.now() - lastExport >= 120_000) {
      return true;
    }
    const snapshot = await browser.send("Storage.getCookies", {
      browserContextId,
    });
    return cookies !== JSON.stringify(snapshot.cookies);
  }
  function exported() {
    lastExport = Date.now();
    dirty = false;
  }
  let claim: Claim | undefined;
  let approved: string | undefined;
  let nav: Navigation | undefined;
  function emit(event: CdpEvent) {
    for (const listener of listeners) {
      listener(event);
    }
  }
  function authorized(session: string, p: Json, url: URL) {
    if (
      !nav ||
      nav.session !== session ||
      nav.target !== p.frameId ||
      !p.networkId ||
      p.networkId !== nav.network
    ) {
      return false;
    }
    if (nav.previous) {
      if (p.redirectedRequestId !== nav.previous) {
        return false;
      }
    } else if (p.redirectedRequestId || nav.url !== url.href) {
      return false;
    }
    if (new URL(nav.url).origin !== url.origin) {
      nav = undefined;
      return false;
    }
    nav.previous = String(p.requestId);
    return true;
  }
  function paused(event: CdpEvent, session: string) {
    const p = event.params;
    const request = p.request as {
      headers: Record<string, string>;
      url: string;
    };
    const type = String(p.resourceType);
    const doc = documents.get(String(p.frameId));
    const origin =
      doc?.session === session && requests.get(String(p.networkId)) === doc
        ? doc.origin
        : undefined;
    const headers = authorizeHeaders(
      {
        ...request,
        authorized:
          type === "Document" && authorized(session, p, new URL(request.url)),
        origin,
        type,
      },
      claim
    );
    if (type === "Document") {
      // The engine can still deny or fulfill it. Keep the credential out of
      // events, feeds and results.
      continuations.set(String(p.requestId), headers);
      emit(event);
    } else {
      browser
        .send(
          "Fetch.continueRequest",
          { headers, requestId: p.requestId },
          session
        )
        .catch(() => undefined);
    }
  }
  const continuations = new Map<string, ReturnType<typeof authorizeHeaders>>();
  // A frame ID alone can also name a form target. Only arm the chain
  // for a browser-initiated GET in the tab we just sent Page.navigate to.
  function networkStart(p: Json, session: string) {
    if (
      !nav ||
      nav.session !== session ||
      nav.target !== p.frameId ||
      nav.network ||
      p.type !== "Document"
    ) {
      return;
    }
    const request = p.request as Json;
    if (
      request.method === "GET" &&
      request.url === nav.url &&
      (p.initiator as Json | undefined)?.type === "other" &&
      p.loaderId === p.requestId
    ) {
      nav.network = String(p.requestId);
    }
  }
  function track(method: string, p: Json, session: string) {
    if (
      method.startsWith("DOMStorage.") ||
      method === "Page.frameNavigated" ||
      method === "Page.navigatedWithinDocument"
    ) {
      dirty = true;
    }
    if (method === "Page.frameNavigated") {
      const frame = p.frame as Json;
      documents.set(String(frame.id), {
        loader: String(frame.loaderId),
        origin: String(frame.securityOrigin),
        session,
      });
    } else if (
      method === "Page.frameDetached" ||
      method === "Page.frameStartedNavigating"
    ) {
      documents.delete(String(p.frameId));
    } else if (method === "Network.requestWillBeSent") {
      networkStart(p, session);
      const doc = documents.get(String(p.frameId));
      if (
        doc &&
        doc.session === session &&
        doc.loader &&
        doc.loader === p.loaderId
      ) {
        requests.set(String(p.requestId), doc);
      } else {
        requests.delete(String(p.requestId));
      }
    } else if (
      method === "Network.loadingFinished" ||
      method === "Network.loadingFailed"
    ) {
      requests.delete(String(p.requestId));
    }
  }
  function belongs(event: CdpEvent) {
    const { method, params: p, sessionId } = event;
    const info = p.targetInfo as Json | undefined;
    if (sessionId && !sessions.has(sessionId)) {
      return;
    }
    if (
      method === "Inspector.detached" &&
      sessionId &&
      closing.has(String(sessions.get(sessionId)))
    ) {
      return;
    }
    if (
      !sessionId &&
      method !== TRANSPORT_CLOSED &&
      info?.browserContextId !== browserContextId &&
      !sessions.has(String(p.sessionId)) &&
      ![...sessions.values()].includes(String(p.targetId))
    ) {
      return;
    }
    return true;
  }
  function detach(id: string) {
    closing.delete(String(sessions.get(id)));
    sessions.delete(id);
    pages.delete(id);
    for (const [key, doc] of documents) {
      if (doc.session === id) {
        documents.delete(key);
      }
    }
  }
  const off = browser.on((event) => {
    if (!belongs(event)) {
      return;
    }
    const { method, params: p, sessionId } = event;
    const info = p.targetInfo as Json | undefined;
    if (method === "Target.attachedToTarget" && info) {
      const id = String(p.sessionId);
      sessions.set(id, String(info.targetId));
      if (["page", "iframe", "other"].includes(String(info.type))) {
        pages.add(id);
      }
      if (info.type === "service_worker") {
        browser
          .send("Target.closeTarget", { targetId: info.targetId })
          .catch(() => undefined);
        return;
      }
    } else if (method === "Target.detachedFromTarget") {
      const id = String(p.sessionId);
      detach(id);
    }
    if (sessionId) {
      if (method === "Fetch.requestPaused") {
        paused(event, sessionId);
        return;
      }
      track(method, p, sessionId);
    }
    emit(event);
  });
  function arm(method: string, params: Json, session?: string) {
    if (
      session &&
      method === "Page.navigate" &&
      approved &&
      params.url === approved
    ) {
      const url = new URL(approved);
      url.hash = "";
      nav = { session, target: String(sessions.get(session)), url: url.href };
      approved = undefined;
    }
  }
  function continuing(method: string, params: Json) {
    if (method.startsWith("Fetch.") && params.requestId) {
      const key = String(params.requestId);
      const headers = continuations.get(key);
      continuations.delete(key);
      if (method === "Fetch.continueRequest" && headers) {
        return { ...params, headers };
      }
    }
    return params;
  }
  const transport: CdpTransport = {
    on(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    async send(method, input, session) {
      const params = input ?? {};
      if (!session && shared.has(method)) {
        return {};
      }
      if (contextMethods.has(method)) {
        const answer = await browser.send(method, {
          ...params,
          browserContextId,
        });
        if (method === "Storage.getCookies") {
          cookies = JSON.stringify(answer.cookies);
        }
        return answer;
      }
      if (session && !sessions.has(session)) {
        throw new Error("Detached session");
      }
      if (
        session &&
        method === "Runtime.runIfWaitingForDebugger" &&
        pages.has(session)
      ) {
        await browser.send("DOMStorage.enable", {}, session);
        await browser.send(
          "Network.setBypassServiceWorker",
          { bypass: true },
          session
        );
        await browser.send(
          "Page.addScriptToEvaluateOnNewDocument",
          {
            source:
              "Object.defineProperty(Navigator.prototype,'serviceWorker',{value:undefined})",
          },
          session
        );
        await browser.send(
          "Fetch.enable",
          { patterns: [{ urlPattern: "*" }] },
          session
        );
      }
      arm(method, params, session);
      if (method === "Target.closeTarget") {
        closing.add(String(params.targetId));
      }
      const result = await browser.send(
        method,
        continuing(method, params),
        session
      );
      if (method === "Target.getTargets") {
        return {
          targetInfos: (result.targetInfos as Json[]).filter(
            (t) => t.browserContextId === browserContextId
          ),
        };
      }
      return result;
    },
  };
  return {
    bind(next?: Claim, url?: string) {
      claim = next;
      approved = url;
      nav = undefined;
    },
    exported,
    needsExport,
    off,
    transport,
  };
}
