import { codec } from "./codec.ts";
import { fail, originOf, size } from "./common.ts";
import type { Controller } from "./controller.ts";
import {
  SAVED_STATE_LIMITS as limits,
  SAVED_STATE_FORMAT,
  type SavedBrowserState,
  type SavedCookie,
  type SavedOrigin,
} from "./state-format.ts";
import type { Tab } from "./tab.ts";
import { storageWorld } from "./world.ts";

export function capState(
  input: SavedBrowserState,
  limit: number = limits.maxBlobBytes
) {
  const state: SavedBrowserState = { ...input, origins: [] };
  if (size(state) > limit) {
    fail("too_large");
  }
  const databases: { saved: SavedOrigin; data: SavedOrigin["indexedDB"] }[] =
    [];
  for (const { origin, localStorage, indexedDB } of input.origins) {
    const saved: SavedOrigin = { localStorage, origin };
    state.origins.push(saved);
    if (size(state) > limit) {
      state.origins.pop();
      state.trimmed += 1;
    } else if (indexedDB?.length) {
      databases.push({ data: indexedDB, saved });
    }
  }
  for (const { saved, data } of databases) {
    saved.indexedDB = data;
    if (size(state) > limit) {
      saved.indexedDB = undefined;
      state.trimmed += 1;
    }
  }
  const bytes = size(state);
  if (bytes > limit) {
    fail("too_large");
  }
  return { bytes, state };
}
async function visit(c: Controller, origin: string, restore?: SavedOrigin) {
  if (originOf(origin) !== origin) {
    fail("denied");
  }
  const tab = await c.create(true);
  try {
    await tab.send("Network.setBypassServiceWorker", { bypass: true });
    tab.storageUrl = `${origin}/`;
    await tab.navigate(tab.storageUrl);
    if (tab.origin !== origin) {
      fail("denied");
    }
    return await tab.evaluate<Awaited<ReturnType<typeof storageWorld>>>(
      `(${storageWorld.toString()})((${codec.toString()})(),${JSON.stringify(limits)},JSON.parse(${JSON.stringify(JSON.stringify(restore ?? null))}))`
    );
  } finally {
    await c.remove(tab);
  }
}
type WireCookie = Omit<SavedCookie, "partitionKey" | "sameSite"> & {
  sameSite?: SavedCookie["sameSite"];
  partitionKey?: { topLevelSite: string; hasCrossSiteAncestor: boolean };
};
function saveCookie({
  domain,
  name,
  value,
  expires,
  httpOnly,
  secure,
  sameSite,
  path,
  partitionKey,
}: WireCookie): SavedCookie {
  const cookie: SavedCookie = {
    domain,
    expires,
    httpOnly,
    name,
    path,
    sameSite: sameSite || "Lax",
    secure,
    value,
  };
  if (partitionKey) {
    cookie.partitionKey =
      partitionKey.topLevelSite +
      (partitionKey.hasCrossSiteAncestor ? "_ancestor" : "");
  }
  return cookie;
}
function loadCookie({ partitionKey, ...cookie }: SavedCookie) {
  if (!partitionKey) {
    return cookie;
  }
  const hasCrossSiteAncestor = partitionKey.endsWith("_ancestor");
  return {
    ...cookie,
    partitionKey: {
      hasCrossSiteAncestor,
      topLevelSite: hasCrossSiteAncestor
        ? partitionKey.slice(0, -9)
        : partitionKey,
    },
  };
}
export async function exportState(c: Controller, origins: readonly string[]) {
  const { cookies } = await c.transport.send("Storage.getCookies");
  const tabs = c.visible;
  const state: SavedBrowserState = {
    cookies: (cookies as WireCookie[]).map(saveCookie),
    currentTab: c.current ? tabs.indexOf(c.current) : null,
    format: SAVED_STATE_FORMAT,
    origins: [],
    tabs: tabs.map((tab) => ({ url: tab.origin ? tab.url : "about:blank" })),
    trimmed: 0,
    visitedOrigins: [...new Set([...origins, ...c.visited])],
  };
  if (size(state) > limits.maxBlobBytes) {
    fail("too_large");
  }
  for (const origin of state.visitedOrigins) {
    // biome-ignore lint/performance/noAwaitInLoops: a single hidden page at a time
    const data = await visit(c, origin);
    state.origins.push(data.origin);
    state.trimmed += data.trimmed;
  }
  return capState(state);
}
export async function restoreState(c: Controller, state: SavedBrowserState) {
  if (state.format !== SAVED_STATE_FORMAT) {
    fail("unsupported");
  }
  for (const origin of state.visitedOrigins) {
    c.visited.add(origin);
  }
  await c.transport.send("Storage.setCookies", {
    cookies: state.cookies.map(loadCookie),
  });
  let { trimmed } = state;
  for (const origin of state.origins) {
    try {
      // biome-ignore lint/performance/noAwaitInLoops: serialize hidden pages before opening real tabs
      await visit(c, origin.origin, origin);
    } catch {
      trimmed += 1;
    }
  }
  const initial = c.visible;
  const reopened: Tab[] = [];
  for (const entry of state.tabs) {
    // biome-ignore lint/performance/noAwaitInLoops: preserve saved tab order
    const tab = initial.shift() ?? (await c.create());
    reopened.push(tab);
    if (entry.url !== "about:blank") {
      await tab.navigate(entry.url).catch(() => {
        trimmed += 1;
      });
    }
  }
  await Promise.all(initial.map((tab) => c.remove(tab)));
  const current =
    state.currentTab === null ? undefined : reopened[state.currentTab];
  if (current) {
    c.focus(current);
  }
  return { trimmed };
}
