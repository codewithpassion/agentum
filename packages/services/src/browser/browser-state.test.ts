import { expect, test } from "bun:test";
import type { SavedBrowserState } from "@repo/browser-engine";
import {
  browserStates,
  browserStateVersions as versions,
} from "@repo/db/schema/browser";
import { machines } from "@repo/db/schema/machines";
import { sessions } from "@repo/db/schema/sessions";
import { BROWSER_STATE_TTL_MS } from "@repo/db/shared";
import { eq } from "drizzle-orm";
import { createBrowserStateStore } from "./browser-state.ts";
import { fixture, input } from "./browser-state-fixture.ts";

const state: SavedBrowserState = {
  cookies: [],
  currentTab: 0,
  format: 1,
  origins: [
    {
      indexedDB: [
        {
          name: "db",
          stores: [
            {
              autoIncrement: true,
              indexes: [],
              name: "s",
              records: [{ valueEncoded: { ta: { b: "AQ==", k: "ui8" } } }],
            },
          ],
          version: 1,
        },
      ],
      localStorage: [{ name: "a", value: "b" }],
      origin: "https://example.org",
    },
  ],
  tabs: [{ url: "https://example.org/private" }],
  trimmed: 0,
  visitedOrigins: ["https://example.org"],
};
const setup = async () => {
  const deps = fixture();
  const store = createBrowserStateStore(deps);
  const row = await store.open(input);
  const rows = () =>
    deps.db.select().from(versions).orderBy(versions.version).all();
  return { ...deps, row, rows, store };
};
test("round trip, cookie overflow and failed save preserve the last checkpoint", async () => {
  const { row, store, rows } = await setup();
  expect(await store.save(row, state)).toEqual({ saved: true, version: 1 });
  expect(
    await store.save(row, {
      ...state,
      cookies: [
        {
          domain: "example.org",
          expires: -1,
          httpOnly: false,
          name: "a",
          path: "/",
          sameSite: "Strict",
          secure: true,
          value: "x".repeat(8 * 1024 * 1024),
        },
      ],
    })
  ).toEqual({ reason: "too_large", saved: false });
  expect(rows()).toHaveLength(1);
  expect(await store.load(row)).toEqual({ kind: "state", state, version: 1 });
});
test("rotation covers both retained versions and bounded origins", async () => {
  const deps = await setup();
  const { row, store, rows, advance } = deps;
  await store.addOrigins(
    row.id,
    Array.from({ length: 514 }, (_, i) => `https://${i}.test`)
  );
  expect((await store.origins(row))[0]).toBe("https://2.test");
  expect((await store.open(input)).trimmed).toBe(2);
  for (let i = 0; i < 3; i += 1) {
    // biome-ignore lint/performance/noAwaitInLoops: each checkpoint supersedes the last
    await store.save(row, state);
  }
  expect(rows().map((v) => v.version)).toEqual([2, 3]);
  const before = rows();
  const next = btoa("b".repeat(32));
  advance(100);
  await createBrowserStateStore({
    ...deps,
    secretsKey: `${next},${deps.secretsKey}`,
  }).open(input);
  const rotated = createBrowserStateStore({ ...deps, secretsKey: next });
  expect(await rotated.origins(row)).toHaveLength(512);
  expect((await rotated.load(row)).kind).toBe("state");
  for (const [i, v] of rows().entries()) {
    expect(v.wrappedKey).not.toBe(before[i]?.wrappedKey);
    expect(v.keyFingerprint).not.toBe(before[i]?.keyFingerprint);
  }
});
test("transient storage failure keeps state, authentication failures fall back then forget", async () => {
  const { row, store, rows, objects, db } = await setup();
  await store.save(row, state);
  await store.save(row, state);
  const { get } = objects;
  objects.get = () => Promise.reject(new Error("offline"));
  expect(await store.load(row)).toEqual({ kind: "session_lost" });
  objects.get = get;
  expect(rows()).toHaveLength(2);
  for (const v of rows().reverse()) {
    // biome-ignore lint/performance/noAwaitInLoops: corrupt versions one at a time
    await objects.put(v.r2Key, new Uint8Array(48));
    const result = await store.load(row);
    if (v.version === 2) {
      expect(result).toEqual({ kind: "state", state, version: 1 });
    }
  }
  expect(db.select().from(browserStates).all()).toHaveLength(0);
});
test("a crash before promotion leaves an unreadable pending row until the sweep", async () => {
  const { row, store, rows, objects, advance } = await setup();
  const { put } = objects;
  objects.put = async (k, b) => {
    await put(k, b);
    throw new Error("crash");
  };
  expect((await store.save(row, state)).saved).toBe(false);
  expect((await store.load(row)).kind).toBe("none");
  expect(rows()[0]?.status).toBe("pending");
  advance(3_600_001);
  expect((await store.sweep()).pendingVersions).toBe(1);
  expect((await objects.list("browser-states/")).keys).toEqual([]);
});
test("a crash after promotion leaves only orphan objects for the sweep", async () => {
  const { row, store, objects, rows } = await setup();
  await store.save(row, state);
  await store.save(row, state);
  const remove = objects.delete;
  objects.delete = () => Promise.reject(new Error("offline"));
  await store.save(row, state);
  objects.delete = remove;
  expect(await store.load(row)).toEqual({ kind: "state", state, version: 3 });
  expect(rows()).toHaveLength(2);
  expect((await store.sweep()).objects).toBe(1);
});
test("Forget during put fences a late writer even after reopen", async () => {
  const { row, store, objects } = await setup();
  const { put } = objects;
  objects.put = async (k, b) => {
    await store.forget(input);
    await store.open(input);
    await put(k, b);
  };
  expect(await store.save(row, state)).toEqual({
    reason: "fenced",
    saved: false,
  });
  expect((await store.load(await store.open(input))).kind).toBe("none");
  expect((await objects.list("browser-states/")).keys).toEqual([]);
});
test("expired rows cannot be loaded or extended even without the tick", async () => {
  const { row, store, advance } = await setup();
  await store.save(row, state);
  await store.addOrigins(row.id, state.visitedOrigins);
  advance(BROWSER_STATE_TTL_MS);
  expect(await store.load(row)).toEqual({ kind: "none" });
  expect(await store.origins(row)).toEqual([]);
  expect((await store.open(input)).id).not.toBe(row.id);
});
test("revoked versions cannot be read", async () => {
  const { store, row, db } = await setup();
  await store.save(row, state);
  db.update(versions)
    .set({ status: "revoked" })
    .where(eq(versions.stateId, row.id))
    .run();
  expect((await store.load(row)).kind).not.toBe("state");
});

test("a later pending reservation fences an earlier upload", async () => {
  const { row, store, objects } = await setup();
  const { put } = objects;
  objects.put = async (k, b) => {
    objects.put = put;
    expect(await store.save(row, { ...state, trimmed: 1 })).toEqual({
      saved: true,
      version: 2,
    });
    await put(k, b);
  };
  expect(await store.save(row, state)).toEqual({
    reason: "fenced",
    saved: false,
  });
  expect(await store.load(row)).toEqual({
    kind: "state",
    state: { ...state, trimmed: 1 },
    version: 2,
  });
});

test("a missing rotation key and a D1 outage never purge checkpoints", async () => {
  const deps = await setup();
  const { row, store, rows, db } = deps;
  await store.save(row, state);
  expect(
    await createBrowserStateStore({
      ...deps,
      secretsKey: btoa("z".repeat(32)),
    }).load(row)
  ).toEqual({ kind: "session_lost" });
  expect(rows()).toHaveLength(1);
  db.client.close();
  expect(await store.load(row)).toEqual({ kind: "session_lost" });
});

test("expiry queues private profile tombstones before deletion and retries offline queues", async () => {
  const { store, advance, db, clock } = await setup();
  db.insert(machines)
    .values({
      capabilities: "{}",
      createdAt: clock.now().toISOString(),
      credentialHash: "h",
      enrolledBy: "u",
      id: "m",
      name: "test",
      singleUser: true,
      status: "offline",
      workspaceId: input.workspaceId,
    })
    .run();
  const machine = await store.open({
    ...input,
    backend: "machine",
    location: "machine",
  });
  db.update(browserStates)
    .set({ machineId: "m", profileId: "p" })
    .where(eq(browserStates.id, machine.id))
    .run();
  advance(BROWSER_STATE_TTL_MS);
  await expect(
    store.sweep(() => Promise.reject(new Error("offline")))
  ).rejects.toThrow("Browser expiry incomplete");
  const sent: string[] = [];
  await store.sweep((row) => {
    sent.push(`${row.machineId}/${row.profileId}/${row.generation}`);
    return Promise.resolve();
  });
  expect(sent).toEqual([`m/p/${machine.generation}`]);
  expect(db.select().from(browserStates).all()).toEqual([]);
});

test("8 MiB of serialized state fits exactly, one extra UTF-8 byte leaves it intact", async () => {
  const { store, row } = await setup();
  const entry = { name: "key", value: "" };
  const atLimit = {
    ...state,
    origins: [
      {
        localStorage: [entry],
        origin: "https://example.org",
      },
    ],
  };
  const bytes =
    8 * 1024 * 1024 - new TextEncoder().encode(JSON.stringify(atLimit)).length;
  entry.value = `é${"a".repeat(bytes - 2)}`;
  expect(await store.save(row, atLimit)).toEqual({ saved: true, version: 1 });
  entry.value += "x";
  expect(await store.save(row, atLimit)).toEqual({
    reason: "too_large",
    saved: false,
  });
  expect((await store.open(input)).durabilityDegradedAt).not.toBeNull();
  expect((await store.load(row)).kind).toBe("state");
  await store.save(row, state);
  expect((await store.open(input)).durabilityDegradedAt).toBeNull();
});

test("a damaged wrapped key never blocks open, and the intact version still rotates", async () => {
  const deps = await setup();
  const { row, store, rows, db } = deps;
  await store.save(row, state);
  await store.save(row, state);
  const [damaged] = rows();
  db.update(versions)
    .set({ wrappedKey: rows()[1]?.wrappedKey ?? "" })
    .where(eq(versions.version, damaged?.version ?? 0))
    .run();
  const next = btoa("b".repeat(32));
  const rotating = createBrowserStateStore({
    ...deps,
    secretsKey: `${next},${deps.secretsKey}`,
  });
  expect((await rotating.open(input)).id).toBe(row.id);
  const rotated = createBrowserStateStore({ ...deps, secretsKey: next });
  expect(await rotated.load(row)).toEqual({ kind: "state", state, version: 2 });
});

test("Forget gives the reopened browser a different generation", async () => {
  const { row, store } = await setup();
  await store.forget(input);
  const reopened = await store.open(input);
  expect(reopened.generation).not.toBe(row.generation);
  expect(reopened.generation).toBeGreaterThan(0);
});

test("visited origins from a superseded generation cannot widen the new browser policy", async () => {
  const { row, store } = await setup();
  const rotated = await store.rotate(row);
  if (!rotated) {
    throw new Error("missing rotated state");
  }
  await store.addOrigins(row.id, ["https://stale.example"], row.generation);
  await store.addOrigins(
    row.id,
    ["https://current.example"],
    rotated.generation
  );
  expect(await store.origins(rotated)).toEqual(["https://current.example"]);
});

test("a full page of failing tombstones cannot block the next expired state", async () => {
  const { store, advance, db, clock, row } = await setup();
  db.insert(machines)
    .values({
      capabilities: "{}",
      createdAt: clock.now().toISOString(),
      credentialHash: "h",
      enrolledBy: "u",
      id: "offline",
      name: "test",
      singleUser: true,
      status: "offline",
      workspaceId: input.workspaceId,
    })
    .run();
  const [session] = db.select().from(sessions).all();
  if (!session) {
    throw new Error("Missing fixture");
  }
  for (let i = 0; i < 50; i += 1) {
    const id = `!${i}`;
    db.insert(sessions)
      .values({ ...session, id })
      .run();
    db.insert(browserStates)
      .values({
        ...row,
        backend: "machine",
        conversationId: id,
        id,
        location: "machine",
        machineId: "offline",
        profileId: `p${i}`,
      })
      .run();
  }
  advance(BROWSER_STATE_TTL_MS);
  await expect(
    store.sweep(() => Promise.reject(new Error("offline")))
  ).rejects.toThrow("Browser expiry incomplete");
  expect(
    db.select().from(browserStates).where(eq(browserStates.id, row.id)).all()
  ).toHaveLength(0);
  expect(db.select().from(browserStates).all()).toHaveLength(50);
});
