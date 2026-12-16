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
  // Account for JSON commas and for growth of the trimmed counter. Re-encoding
  // the whole checkpoint for each origin would be quadratic on large profiles.
  let used = size(state) - size(state.trimmed);
  const databases: {
    saved: SavedOrigin;
    data: NonNullable<SavedOrigin["indexedDB"]>;
  }[] = [];
  const retained: SavedOrigin[] = [];
  for (const { origin, localStorage, indexedDB } of input.origins) {
    const saved: SavedOrigin = { localStorage, origin };
    const cost = size(saved) + (state.origins.length ? 1 : 0);
    if (used + cost + size(state.trimmed) > limit) {
      state.trimmed += 1;
      continue;
    }
    state.origins.push(saved);
    used += cost;
    if (indexedDB?.length) {
      databases.push({ data: indexedDB, saved });
    }
  }
  for (const { saved, data } of databases) {
    const cost = size(data) + ',"indexedDB":'.length;
    if (used + cost + size(state.trimmed) > limit) {
      state.trimmed += 1;
      continue;
    }
    saved.indexedDB = data;
    used += cost;
    retained.push(saved);
  }
  // Crossing a decimal boundary on a later skip can consume the last byte.
  while (used + size(state.trimmed) > limit) {
    const last = retained.pop();
    if (last) {
      used -= size(last.indexedDB) + ',"indexedDB":'.length;
      last.indexedDB = undefined;
    } else {
      const origin = state.origins.pop();
      if (!origin) {
        fail("too_large");
      }
      used -= size(origin) + (state.origins.length ? 1 : 0);
    }
    state.trimmed += 1;
  }
  const bytes = used + size(state.trimmed);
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
    cookie.partitionKey = partitionKey.topLevelSite;
  }
  return cookie;
}
function loadCookie({ partitionKey, ...cookie }: SavedCookie) {
  if (!partitionKey) {
    return cookie;
  }
  return {
    ...cookie,
    partitionKey: { hasCrossSiteAncestor: true, topLevelSite: partitionKey },
  };
}
export async function exportState(c: Controller, origins: readonly string[]) {
  const { cookies } = await c.transport.send("Storage.getCookies");
  const tabs = c.visible;
  let state: SavedBrowserState = {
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
  let collected = size(state);
  for (const origin of state.visitedOrigins) {
    // biome-ignore lint/performance/noAwaitInLoops: a single hidden page at a time
    const data = await visit(c, origin);
    state.origins.push(data.origin);
    state.trimmed += data.trimmed;
    collected += size(data.origin) + 1;
    // Never retain eight MiB per visited origin in the host between visits.
    if (collected > limits.maxBlobBytes) {
      ({ state, bytes: collected } = capState(state));
    }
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
  // A VM context starts without a window. Chromium can reject hidden
  // targets until the first ordinary page attaches. Reserve a blank page
  // for the first restored tab, leaving real URLs until after storage.
  if (!c.visible.length && state.tabs.length) {
    await c.create();
  }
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
  // Every step above fails once the browser is gone. That is a lost
  // session, not a trimmed restore: the caller must not keep this browser.
  if (!c.controlled) {
    fail("session_lost");
  }
  const current =
    state.currentTab === null ? undefined : reopened[state.currentTab];
  if (current) {
    c.focus(current);
  }
  return { trimmed };
}
