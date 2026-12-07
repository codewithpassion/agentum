// sessions.search over the FTS5 index: ranking, offloaded payloads, private
// sessions and query syntax. The visibility rules shared with list and
// transcript are covered in sessions.test.ts.
import { beforeEach, expect, test } from "bun:test";
import { sqliteAtomic } from "@repo/db/atomic";
import { workspaces as workspaceRows } from "@repo/db/schema/workspaces";
import { migrated } from "@repo/db/test-db";
import { createAgentsService } from "./agents.ts";
import { PAYLOAD_MAX_BYTES } from "./events/payload.ts";
import { createEventsService, type EventsService } from "./events.ts";
import type { Clock } from "./runs/types.ts";
import { createRunsService, type RunsService } from "./runs.ts";
import { createSessionsService, type SessionsService } from "./sessions.ts";
import type { Principal } from "./workspaces.ts";

const WORKSPACE = "w1";
const START = "2026-10-16T10:00:00.000Z";

const user = (userId: string): Principal => ({
  kind: "user",
  userId,
  via: "session",
  workspaceId: WORKSPACE,
});

let db: ReturnType<typeof migrated>;
let events: EventsService;
let runs: RunsService;
let sessions: SessionsService;
let agentId: string;

const start = (
  text: string,
  session: {
    externalKey?: string;
    origin: "ui" | "slack" | "trigger";
    private?: boolean;
  } = { origin: "ui" },
  userId = "u1"
) => runs.startRun(user(userId), { agentId, input: { text }, session });

const idsOf = (hits: { session: { id: string } }[]) =>
  hits.map((hit) => hit.session.id);

beforeEach(async () => {
  db = migrated();
  let nowMs = Date.parse(START);
  const clock: Clock = {
    now: () => {
      nowMs += 1000;
      return new Date(nowMs);
    },
    sleep: () => Promise.resolve(),
  };
  const store = new Map<string, string>();
  const blobs = {
    get: (key: string) => Promise.resolve(store.get(key) ?? null),
    put: (key: string, body: string) => {
      store.set(key, body);
      return Promise.resolve();
    },
  };
  events = createEventsService({ blobs, db });
  db.insert(workspaceRows)
    .values({
      clerkOrgId: `org_${WORKSPACE}`,
      createdAt: START,
      id: WORKSPACE,
      name: WORKSPACE,
      timezone: "UTC",
    })
    .run();
  const agents = createAgentsService({ db, events });
  agentId = (
    await agents.create(user("u1"), {
      model: "m",
      name: "Fake",
      runtime: "fake",
    })
  ).id;
  runs = createRunsService({
    adapters: [],
    atomic: sqliteAtomic(db),
    blobs,
    clock,
    db,
    devFakeRuntime: true,
    gateways: [],
  });
  sessions = createSessionsService({ db, events });
});

test("search ranks by relevance, not by recency", async () => {
  for (const filler of ["lunch plans", "weather report", "budget review"]) {
    // biome-ignore lint/performance/noAwaitInLoops: sessions are created in order, one clock tick apart
    await start(filler);
  }
  const dense = await start("kiwi kiwi kiwi kiwi");
  const sparse = await start(
    `kiwi ${"and then a long story about something else entirely ".repeat(20)}`
  );

  const found = await sessions.search(user("u1"), { agentId, query: "kiwi" });

  expect(idsOf(found)).toEqual([dense.sessionId, sparse.sessionId]);
});

test("search matches word forms by stem", async () => {
  const started = await start("We deployed the server yesterday");

  const found = await sessions.search(user("u1"), {
    agentId,
    query: "deploying",
  });

  expect(idsOf(found)).toEqual([started.sessionId]);
});

test("search ranks automation sessions below conversations with people", async () => {
  // The person's session is older and a weaker match, so only the demotion
  // puts it first.
  const person = await start(
    `kiwi ${"and then a long story about something else entirely ".repeat(20)}`
  );
  const automated = await start("kiwi kiwi kiwi kiwi kiwi", {
    externalKey: "hook-1",
    origin: "trigger",
  });

  const found = await sessions.search(user("u1"), { agentId, query: "kiwi" });

  expect(idsOf(found)).toEqual([person.sessionId, automated.sessionId]);
});

test("search keeps at most three passages per session, so one session cannot fill the results", async () => {
  const chatty = await start("kiwi first", {
    externalKey: "chat-1",
    origin: "ui",
  });
  for (const n of [2, 3, 4, 5]) {
    // biome-ignore lint/performance/noAwaitInLoops: sessions are created in order, one clock tick apart
    await start(`kiwi number ${n}`, { externalKey: "chat-1", origin: "ui" });
  }
  const quiet = await start("one kiwi here");

  const found = await sessions.search(user("u1"), { agentId, query: "kiwi" });

  expect(idsOf(found).sort()).toEqual(
    [chatty.sessionId, quiet.sessionId].sort()
  );
  const chattyHit = found.find((hit) => hit.session.id === chatty.sessionId);
  expect(chattyHit?.passages).toHaveLength(3);
});

test("a passage anchors to the message event it came from", async () => {
  const started = await start("the kiwi is ripe");

  const found = await sessions.search(user("u1"), { agentId, query: "kiwi" });
  const transcript = await sessions.transcript(user("u1"), started.sessionId);
  const ids = new Set(transcript.entries.map((entry) => entry.id));
  const passages = found.flatMap((hit) => hit.passages);

  expect(passages.length).toBeGreaterThan(0);
  for (const passage of passages) {
    expect(ids.has(passage.eventId)).toBe(true);
    expect(passage.snippet).toContain("kiwi");
  }
});

test("search finds a hit inside a payload offloaded to blob storage", async () => {
  const started = await start("a short opening");
  const big = `${"filler words ".repeat(PAYLOAD_MAX_BYTES / 10)} zebracorn at the end`;
  const record = await events.append({
    actor: { id: agentId, kind: "agent" },
    agentId,
    payload: { text: big },
    runId: started.runId,
    sessionId: started.sessionId,
    type: "message.assistant",
    workspaceId: WORKSPACE,
  });
  expect(record.payloadRef).not.toBeNull();

  const found = await sessions.search(user("u1"), {
    agentId,
    query: "zebracorn",
  });

  expect(idsOf(found)).toEqual([started.sessionId]);
  expect(found[0]?.passages).toEqual([
    { eventId: record.id, snippet: expect.stringContaining("zebracorn") },
  ]);
});

test("another member's private sessions never appear and never take a result slot", async () => {
  for (let n = 0; n < 25; n += 1) {
    // biome-ignore lint/performance/noAwaitInLoops: sessions are created in order, one clock tick apart
    await start(`kiwi kiwi kiwi in my thread ${n}`);
    await start(`kiwi kiwi kiwi in my dm ${n}`, {
      externalKey: `dm-${n}`,
      origin: "slack",
      private: true,
    });
  }
  // The hidden sessions are the stronger matches, so a filter applied after
  // ranking would fill every slot with them.
  const shared = await start(
    `kiwi ${"and then a long story about something else entirely ".repeat(20)}`,
    {
      externalKey: "channel-1",
      origin: "slack",
    }
  );

  const found = await sessions.search(user("u2"), { agentId, query: "kiwi" });

  expect(idsOf(found)).toEqual([shared.sessionId]);
  expect(JSON.stringify(found)).not.toContain("in my");
});

test("FTS syntax in the query is matched as words and never throws", async () => {
  const started = await start('deploy failed: step (2) said NEAR "col:x"');

  for (const query of [
    "foo AND (",
    '"',
    'unbalanced "quote',
    "NEAR(",
    "col:x",
    "*",
    "-x",
    "^deploy",
    "!!! ???",
    "OR",
    "NOT",
    "AND OR NOT",
    "deploy*",
    "{a b}: c",
    "dep\u0000loy",
    "x\uD800",
    "tab\there\u007F",
  ]) {
    // biome-ignore lint/performance/noAwaitInLoops: one query at a time, so a failure names its query
    const found = await sessions.search(user("u1"), { agentId, query });
    expect(Array.isArray(found), query).toBe(true);
  }
  expect(
    idsOf(await sessions.search(user("u1"), { agentId, query: "col:x" }))
  ).toEqual([started.sessionId]);
  expect(
    idsOf(await sessions.search(user("u1"), { agentId, query: "(2)" }))
  ).toEqual([started.sessionId]);
});
