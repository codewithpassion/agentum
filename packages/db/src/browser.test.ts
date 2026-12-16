import { expect, test } from "bun:test";
import {
  consumeBrowserIntentStatement,
  findBrowserCapture,
  findBrowserState,
  findLiveBrowserIntent,
  nextBrowserStateVersion,
} from "./browser.ts";
import { agents } from "./schema/agents.ts";
import {
  browserCaptures,
  browserIntents,
  browserStates,
  browserStateVersions,
} from "./schema/browser.ts";
import { runs } from "./schema/runs.ts";
import { sessions } from "./schema/sessions.ts";
import { migrated } from "./test-db.ts";

const BEFORE = "2026-01-01T00:00:00.000Z";
const NOW = "2026-01-01T12:00:00.000Z";
const LATER = "2026-01-02T00:00:00.000Z";
const W = "ws_org_a";

const seeded = () => {
  const db = migrated(["org_a"]);
  db.insert(agents)
    .values({
      createdAt: BEFORE,
      createdBy: "u1",
      id: "a1",
      instructions: "",
      model: "m",
      name: "a1",
      runtime: "fake",
      runtimeConfig: "{}",
      slug: "a1",
      status: "active",
      workspaceId: W,
    })
    .run();
  db.insert(sessions)
    .values({
      actorId: "u1",
      actorKind: "user",
      agentId: "a1",
      createdAt: BEFORE,
      id: "s1",
      origin: "ui",
      workspaceId: W,
    })
    .run();
  db.insert(runs)
    .values({
      actorId: "u1",
      actorKind: "user",
      agentId: "a1",
      createdAt: BEFORE,
      id: "r1",
      inputText: "hi",
      sessionId: "s1",
      status: "running",
      workspaceId: W,
    })
    .run();
  return db;
};

const key = {
  agentId: "a1",
  backend: "browser_run" as const,
  conversationId: "s1",
  workspaceId: W,
};

test("a state past expires_at reads as none, before the tick deletes it", async () => {
  const db = seeded();
  db.insert(browserStates)
    .values({
      ...key,
      createdAt: BEFORE,
      expiresAt: LATER,
      id: "bs1",
      lastCallAt: BEFORE,
      location: "browser_run",
      mode: "private",
      updatedAt: BEFORE,
    })
    .run();
  expect((await findBrowserState(db, key, NOW))?.id).toBe("bs1");
  expect(await findBrowserState(db, key, LATER)).toBeNull();
  expect(await nextBrowserStateVersion(db, "bs1")).toBe(1);
  db.insert(browserStateVersions)
    .values({
      byteSize: 1,
      createdAt: NOW,
      generation: 0,
      keyFingerprint: "k",
      r2Key: "r",
      sha256: "s",
      stateId: "bs1",
      status: "committed",
      version: 1,
      workspaceId: W,
      wrappedKey: "w",
    })
    .run();
  expect(await nextBrowserStateVersion(db, "bs1")).toBe(2);
});

test("an intent is found by run, tool and digest and consumed once", async () => {
  const db = seeded();
  db.insert(browserIntents)
    .values({
      conversationId: "s1",
      createdAt: BEFORE,
      expiresAt: LATER,
      id: "i1",
      inputDigest: "d1",
      kind: "call",
      runId: "r1",
      toolKey: "browser_navigate",
      workspaceId: W,
    })
    .run();
  const query = {
    inputDigest: "d1",
    now: NOW,
    runId: "r1",
    toolKey: "browser_navigate",
    workspaceId: W,
  };
  expect((await findLiveBrowserIntent(db, query))?.id).toBe("i1");
  expect(
    await findLiveBrowserIntent(db, { ...query, inputDigest: "other" })
  ).toBeNull();
  const consume = () =>
    consumeBrowserIntentStatement(db, {
      id: "i1",
      now: NOW,
      workspaceId: W,
    }).all();
  expect(consume()).toEqual([{ id: "i1" }]);
  expect(consume()).toEqual([]);
  expect(await findLiveBrowserIntent(db, query)).toBeNull();
});

test("a capture past expires_at is not served", async () => {
  const db = seeded();
  db.insert(browserCaptures)
    .values({
      agentId: "a1",
      byteSize: 10,
      conversationId: "s1",
      createdAt: BEFORE,
      expiresAt: LATER,
      id: "c1",
      kind: "screenshot",
      r2Key: "captures/ws/c1",
      runId: "r1",
      sha256: "0".repeat(64),
      workspaceId: W,
    })
    .run();
  const query = { id: "c1", workspaceId: W };
  expect((await findBrowserCapture(db, { ...query, now: NOW }))?.id).toBe("c1");
  expect(await findBrowserCapture(db, { ...query, now: LATER })).toBeNull();
});
