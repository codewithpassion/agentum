import { beforeEach, expect, test } from "bun:test";
import { sqliteAtomic } from "@repo/db/atomic";
import { agents as agentRows } from "@repo/db/schema/agents";
import {
  agentConnectors as agentConnectorRows,
  connectors as connectorRows,
} from "@repo/db/schema/connectors";
import { events as eventRows } from "@repo/db/schema/events";
import { inboxThreads as threadRows } from "@repo/db/schema/inbox";
import { machines } from "@repo/db/schema/machines";
import { runs as runRows } from "@repo/db/schema/runs";
import { sessions as sessionRows } from "@repo/db/schema/sessions";
import { slackApps } from "@repo/db/schema/slack";
import { teams as teamRows } from "@repo/db/schema/teams";
import { workspaces } from "@repo/db/schema/workspaces";
import { migrated } from "@repo/db/test-db";
import { eq } from "drizzle-orm";
import { createAgentsService, findAgent } from "../agents.ts";
import { createEventsService } from "../events.ts";
import { createMachineRuntime } from "../machines/runtime.ts";
import { noopRelay } from "../machines/types.ts";
import { serializeMemoryFile } from "../memory/codec.ts";
import type { MemoryFileReader } from "../memory/prompt.ts";
import { createRunsService } from "../runs.ts";
import { SLACK_GUIDANCE } from "../slack/guidance.ts";
import type { Principal } from "../workspaces.ts";
import { buildLaunchContext, type LaunchContext } from "./launch-context.ts";
import { loadRun } from "./queries.ts";

const WORKSPACE = "w1";
const START = "2026-10-16T10:00:00.000Z";
const KEY = btoa(String.fromCharCode(...new Uint8Array(32).fill(7)));

const user: Principal = {
  kind: "user",
  userId: "u1",
  via: "session",
  workspaceId: WORKSPACE,
};

let db: ReturnType<typeof migrated>;
let agentId: string;
let runId: string;

const addConnector = (id: string, createdAt: string) => {
  db.insert(connectorRows)
    .values({
      authKind: "none",
      createdAt: START,
      createdBy: "u1",
      id,
      name: id,
      status: "ok",
      url: `https://${id}.example/mcp`,
      workspaceId: WORKSPACE,
    })
    .run();
  db.insert(agentConnectorRows)
    .values({ agentId, connectorId: id, createdAt, workspaceId: WORKSPACE })
    .run();
};

const runSessionId = () => {
  const run = db.select().from(runRows).where(eq(runRows.id, runId)).get();
  return run?.sessionId ?? "";
};

const setRunSession = (values: { externalKey?: string; origin?: string }) => {
  db.update(sessionRows)
    .set(values)
    .where(eq(sessionRows.id, runSessionId()))
    .run();
};

const addTeam = (
  id: string,
  values: { archivedAt?: string; leadAgentId?: string } = {}
) => {
  db.insert(teamRows)
    .values({
      createdAt: START,
      id,
      name: id,
      slug: id,
      workspaceId: WORKSPACE,
      ...values,
    })
    .run();
};

const addTopic = (threadId: string, teamId: string) => {
  db.insert(threadRows)
    .values({
      createdAt: START,
      createdBy: "u1",
      id: threadId,
      lastPostAt: START,
      teamId,
      title: threadId,
      workspaceId: WORKSPACE,
    })
    .run();
};

const addOtherAgent = () => {
  const id = "agent-other";
  db.insert(agentRows)
    .values({
      createdAt: START,
      createdBy: "u1",
      id,
      instructions: "",
      model: "m",
      name: id,
      runtime: "machine",
      runtimeConfig: "{}",
      slug: id,
      status: "active",
      workspaceId: WORKSPACE,
    })
    .run();
  return id;
};

const build = async (options: { readMemoryFile?: MemoryFileReader } = {}) => {
  const run = await loadRun(db, runId, WORKSPACE);
  const agent = await findAgent(db, { id: agentId, workspaceId: WORKSPACE });
  if (!(run && agent)) {
    throw new Error("fixture missing");
  }
  return await buildLaunchContext(db, run, agent, options);
};

const memoryNote = (n: number, text: string, userScope: string | null) => ({
  date: "2026-10-16",
  id: `01HZ7KQ3M8V2X4R6T9B1C5${String(n).padStart(4, "0")}`,
  kind: "work" as const,
  source: null,
  text,
  userScope,
  writtenBy: "agent" as const,
});

const memoryFiles =
  (files: Record<string, string>): MemoryFileReader =>
  (path) =>
    Promise.resolve(files[path] ?? null);

const notesOf = (context: LaunchContext) => {
  if (!context.memory) {
    throw new Error("no memory in the launch context");
  }
  return context.memory.notes;
};

/** Changes the run's session, which the private-notes rule reads. */
const setSession = (patch: Partial<typeof sessionRows.$inferInsert>) => {
  const run = db.select().from(runRows).where(eq(runRows.id, runId)).get();
  db.update(sessionRows)
    .set(patch)
    .where(eq(sessionRows.id, run?.sessionId ?? ""))
    .run();
};

/** A run for Ana in a session, as `start` makes it, and the private files a reader could load. */
const ANA = "user_a1";
const ANA_PRIVATE = "01HZ7KQ3M8V2X4R6T9B1C50003";
const SHARED_NOTE = "01HZ7KQ3M8V2X4R6T9B1C50001";
const anaFiles = memoryFiles({
  "private/user_a1.md": serializeMemoryFile("private/user_a1.md", [
    memoryNote(3, "Ana's private brief", ANA),
  ]),
  "work.md": serializeMemoryFile("work.md", [
    memoryNote(1, "Trade show list waits on Tally", null),
  ]),
});
const noteIdsFor = async (
  session: Partial<typeof sessionRows.$inferInsert>
): Promise<string[]> => {
  db.update(runRows)
    .set({ onBehalfOfUserId: ANA })
    .where(eq(runRows.id, runId))
    .run();
  setSession({ actorId: ANA, actorKind: "user", ...session });
  const context = await build({ readMemoryFile: anaFiles });
  return notesOf(context)
    .map((item) => item.id)
    .sort();
};

beforeEach(async () => {
  db = migrated();
  db.insert(workspaces)
    .values({
      clerkOrgId: "org_w1",
      createdAt: START,
      id: WORKSPACE,
      name: "w1",
      timezone: "UTC",
    })
    .run();
  db.insert(machines)
    .values({
      capabilities: "{}",
      createdAt: START,
      credentialHash: "m1",
      enrolledBy: "u1",
      id: "m1",
      lastSeenAt: null,
      name: "m1",
      singleUser: false,
      status: "online",
      workspaceId: WORKSPACE,
    })
    .run();
  const store = new Map<string, string>();
  const blobs = {
    get: (key: string) => Promise.resolve(store.get(key) ?? null),
    put: (key: string, body: string) => {
      store.set(key, body);
      return Promise.resolve();
    },
  };
  const events = createEventsService({ blobs, db });
  const agents = createAgentsService({ db, events });
  agentId = (
    await agents.create(user, {
      machineId: "m1",
      model: "m",
      name: "Box",
      runtime: "machine",
    })
  ).id;
  const runs = createRunsService({
    adapters: [createMachineRuntime({ relay: noopRelay })],
    atomic: sqliteAtomic(db),
    blobs,
    clock: { now: () => new Date(START), sleep: () => Promise.resolve() },
    db,
    devFakeRuntime: false,
    gateways: [],
    runTokenKey: KEY,
  });
  const started = await runs.startRun(user, {
    agentId,
    input: { text: "hi" },
    session: { origin: "ui" },
  });
  ({ runId } = started);
});

test("a launch context holds the model, ordered connectors, Slack text and speaker flag", async () => {
  addConnector("c-late", "2026-10-16T10:00:02.000Z");
  addConnector("c-early", "2026-10-16T10:00:01.000Z");
  db.insert(slackApps)
    .values({
      agentId,
      appId: "A0SLACK",
      botToken: null,
      botUserId: "U0BOT",
      createdAt: START,
      id: "app1",
      signingSecret: "ciphertext",
      status: "installed",
      teamId: "T0TEAM",
      workspaceId: WORKSPACE,
    })
    .run();

  const context = await build();

  expect(context.model).toBe("m");
  expect(context.connectors.map((connector) => connector.id)).toEqual([
    "c-early",
    "c-late",
  ]);
  expect(context.slack).toContain(SLACK_GUIDANCE.split("\n")[0] ?? "");
  expect(context.handoffNames).toEqual([]);
  expect(context.multiPerson).toBe(false);
  expect(context.scope).toBeNull();
});

test("a run's access scope narrows the connectors in the context", async () => {
  addConnector("c1", "2026-10-16T10:00:01.000Z");
  addConnector("c2", "2026-10-16T10:00:02.000Z");
  db.update(runRows)
    .set({ accessScope: JSON.stringify({ connectors: ["c2"] }) })
    .where(eq(runRows.id, runId))
    .run();

  const context = await build();

  expect(context.connectors.map((connector) => connector.id)).toEqual(["c2"]);
  expect(context.scope).toEqual({ connectors: ["c2"] });
});

test("with a memory reader the context holds the agent's notes and the run person's private notes only", async () => {
  db.update(runRows)
    .set({ onBehalfOfUserId: "user_a1" })
    .where(eq(runRows.id, runId))
    .run();
  setSession({ actorId: "user_a1" });
  const read = memoryFiles({
    "private/user_a1.md": serializeMemoryFile("private/user_a1.md", [
      memoryNote(3, "Ana's private brief", "user_a1"),
    ]),
    "private/user_b2.md": serializeMemoryFile("private/user_b2.md", [
      memoryNote(4, "Ben's private brief", "user_b2"),
    ]),
    "work.md": serializeMemoryFile("work.md", [
      memoryNote(1, "Trade show list waits on Tally", null),
    ]),
  });

  const context = await build({ readMemoryFile: read });

  expect(
    notesOf(context)
      .map((item) => item.id)
      .sort()
  ).toEqual(["01HZ7KQ3M8V2X4R6T9B1C50001", "01HZ7KQ3M8V2X4R6T9B1C50003"]);
});

// A team room, a Slack channel, an artifact chat, a Q&A run, mail, A2A, a routine,
// a trigger and an MCP call are all shared: Ana's private notes stay out even
// though she started the run.
for (const origin of [
  "inbox",
  "slack",
  "artifact",
  "qa",
  "mail",
  "a2a",
  "routine",
  "trigger",
  "mcp",
]) {
  test(`a ${origin} session Ana started carries no private notes`, async () => {
    expect(await noteIdsFor({ origin, private: false })).toEqual([SHARED_NOTE]);
  });
}

test("a Slack DM for Ana carries her private notes", async () => {
  expect(await noteIdsFor({ origin: "slack", private: true })).toEqual([
    SHARED_NOTE,
    ANA_PRIVATE,
  ]);
});

test("a private ui session and a plain ui session for Ana carry her private notes", async () => {
  expect(await noteIdsFor({ origin: "ui", private: true })).toEqual([
    SHARED_NOTE,
    ANA_PRIVATE,
  ]);
  expect(await noteIdsFor({ origin: "ui", private: false })).toEqual([
    SHARED_NOTE,
    ANA_PRIVATE,
  ]);
});

test("a private session whose actor is not the run's person carries no private notes", async () => {
  expect(
    await noteIdsFor({ actorId: "user_b2", origin: "slack", private: true })
  ).toEqual([SHARED_NOTE]);
  expect(
    await noteIdsFor({ actorId: "user_b2", origin: "ui", private: false })
  ).toEqual([SHARED_NOTE]);
});

test("a private session with a non-user actor carries no private notes", async () => {
  expect(
    await noteIdsFor({
      actorId: ANA,
      actorKind: "peer",
      origin: "ui",
      private: true,
    })
  ).toEqual([SHARED_NOTE]);
});

test("a run with no person behind it sees no private notes", async () => {
  db.update(runRows)
    .set({ onBehalfOfUserId: null })
    .where(eq(runRows.id, runId))
    .run();
  const read = memoryFiles({
    "private/user_a1.md": serializeMemoryFile("private/user_a1.md", [
      memoryNote(3, "Ana's private brief", "user_a1"),
    ]),
    "work.md": serializeMemoryFile("work.md", [
      memoryNote(1, "Trade show list waits on Tally", null),
    ]),
  });

  const context = await build({ readMemoryFile: read });

  expect(notesOf(context).map((item) => item.id)).toEqual([
    "01HZ7KQ3M8V2X4R6T9B1C50001",
  ]);
});

test("without a memory reader the context has no memory", async () => {
  expect((await build()).memory).toBeNull();
});

test("a lead's run in its team room gets no connectors", async () => {
  addConnector("c1", "2026-10-16T10:00:01.000Z");
  addTeam("ops", { leadAgentId: agentId });
  addTopic("t1", "ops");
  setRunSession({ externalKey: "t1", origin: "inbox" });

  expect((await build()).connectors).toEqual([]);
});

test("a lead's run in its team room is marked as a team room run, and its ui run is not", async () => {
  addTeam("ops", { leadAgentId: agentId });
  addTopic("t1", "ops");
  setRunSession({ externalKey: "t1", origin: "inbox" });
  expect((await build()).teamRoom).toBe(true);

  setRunSession({ externalKey: "t1", origin: "ui" });
  expect((await build()).teamRoom).toBe(false);
});

test("a run in a topic whose team has another lead keeps its connectors", async () => {
  addConnector("c1", "2026-10-16T10:00:01.000Z");
  addTeam("ops", { leadAgentId: addOtherAgent() });
  addTopic("t1", "ops");
  setRunSession({ externalKey: "t1", origin: "inbox" });

  const context = await build();

  expect(context.connectors.map((connector) => connector.id)).toEqual(["c1"]);
});

test("a run in a topic whose team has no lead keeps its connectors", async () => {
  addConnector("c1", "2026-10-16T10:00:01.000Z");
  addTeam("ops");
  addTopic("t1", "ops");
  setRunSession({ externalKey: "t1", origin: "inbox" });

  const context = await build();

  expect(context.connectors.map((connector) => connector.id)).toEqual(["c1"]);
});

test("the lead's run in an ordinary session keeps its connectors", async () => {
  addConnector("c1", "2026-10-16T10:00:01.000Z");
  addTeam("ops", { leadAgentId: agentId });
  addTopic("t1", "ops");
  setRunSession({ externalKey: "t1" });

  const context = await build();

  expect(context.connectors.map((connector) => connector.id)).toEqual(["c1"]);
});

test("an archived team does not restrict its lead's run", async () => {
  addConnector("c1", "2026-10-16T10:00:01.000Z");
  addTeam("ops", { archivedAt: START, leadAgentId: agentId });
  addTopic("t1", "ops");
  setRunSession({ externalKey: "t1", origin: "inbox" });

  const context = await build();

  expect(context.connectors.map((connector) => connector.id)).toEqual(["c1"]);
});

/** An earlier run of the same session that started, with a `slack.delivered` event carrying `payload`. */
const addPreviousRun = (id: string, payload: Record<string, unknown>) => {
  const current = db.select().from(runRows).where(eq(runRows.id, runId)).get();
  if (!current) {
    throw new Error("fixture missing");
  }
  db.insert(runRows)
    .values({ ...current, id, startedAt: START, status: "done" })
    .run();
  db.insert(eventRows)
    .values({
      actorId: "slack",
      actorKind: "system",
      agentId,
      createdAt: START,
      id: `${id}E`,
      payload: JSON.stringify(payload),
      runId: id,
      sessionId: current.sessionId,
      type: "slack.delivered",
      workspaceId: WORKSPACE,
    })
    .run();
};

test("the run after a Slack reply whose files failed is told which ones, before its input", async () => {
  addPreviousRun("00000000000000000000000001", {
    channel: "C1",
    delivered: true,
    error: "slide.png: TypeError",
  });

  const context = await build();

  expect(context.history).toBe(
    "[These files from your previous reply did not reach Slack: slide.png: TypeError. Do not say they were attached. They are still in that run's task folder.]"
  );
});

test("only the previous run counts: an older failure followed by a clean delivery gives no note", async () => {
  addPreviousRun("00000000000000000000000001", {
    delivered: true,
    error: "slide.png: TypeError",
  });
  addPreviousRun("00000000000000000000000002", { delivered: true });

  expect((await build()).history).toBeNull();
});
