import { beforeEach, expect, test } from "bun:test";
import { agents } from "@repo/db/schema/agents";
import { events } from "@repo/db/schema/events";
import { runs } from "@repo/db/schema/runs";
import { sessions } from "@repo/db/schema/sessions";
import { workspaces } from "@repo/db/schema/workspaces";
import { migrated } from "@repo/db/test-db";
import { REPLAY_MAX_CHARS, replayHistory, withHistory } from "./replay.ts";

const WORKSPACE = "w1";
const SESSION = "ses1";
const NOW = "2026-12-07T00:00:00.000Z";

let db: ReturnType<typeof migrated>;
let next = 0;

/** Ids that sort in the order they are made, as ULIDs do. */
const nextId = () => {
  next += 1;
  return `01J${String(next).padStart(8, "0")}`;
};

const addRun = (started = true) => {
  const id = nextId();
  db.insert(runs)
    .values({
      actorId: "u1",
      actorKind: "user",
      agentId: "a1",
      createdAt: NOW,
      id,
      inputText: "",
      sessionId: SESSION,
      startedAt: started ? NOW : null,
      status: started ? "done" : "cancelled",
      workspaceId: WORKSPACE,
    })
    .run();
  return id;
};

const addEvent = (
  type: "message.user" | "message.assistant" | "thread.moved",
  payload: Record<string, unknown>,
  options: { actorKind?: string; payloadRef?: string; runId?: string } = {}
) => {
  db.insert(events)
    .values({
      actorId: "u1",
      actorKind:
        options.actorKind ?? (type === "message.assistant" ? "run" : "user"),
      agentId: "a1",
      createdAt: NOW,
      id: nextId(),
      payload: JSON.stringify(payload),
      payloadRef: options.payloadRef ?? null,
      runId: options.runId ?? null,
      sessionId: SESSION,
      type,
      workspaceId: WORKSPACE,
    })
    .run();
};

/** One finished turn: the run, the person's message and the agent's answer. */
const addTurn = (ask: string, answer: string) => {
  const runId = addRun();
  addEvent("message.user", { text: ask }, { runId });
  addEvent("message.assistant", { text: answer }, { runId });
  return runId;
};

const move = () => addEvent("thread.moved", { from: "cloud", to: "managed" });

const historyOf = (runId: string) =>
  replayHistory(db, { id: runId, sessionId: SESSION, workspaceId: WORKSPACE });

beforeEach(() => {
  db = migrated();
  next = 0;
  db.insert(workspaces)
    .values({
      clerkOrgId: "org_w1",
      createdAt: NOW,
      id: WORKSPACE,
      name: WORKSPACE,
      timezone: "UTC",
    })
    .run();
  db.insert(agents)
    .values({
      createdAt: NOW,
      createdBy: "u1",
      id: "a1",
      instructions: "",
      model: "claude-sonnet-5-5",
      name: "Ada",
      runtime: "managed",
      runtimeConfig: "{}",
      slug: "ada",
      status: "active",
      workspaceId: WORKSPACE,
    })
    .run();
  db.insert(sessions)
    .values({
      actorId: "u1",
      actorKind: "user",
      agentId: "a1",
      createdAt: NOW,
      id: SESSION,
      origin: "ui",
      workspaceId: WORKSPACE,
    })
    .run();
});

test("a thread that never moved gets no history", async () => {
  addTurn("Hi", "Hello");
  expect(await historyOf(addRun())).toBeNull();
});

test("the first run after a move gets the earlier messages, oldest first and labelled", async () => {
  addTurn("Plan the offsite", "Booked the venue for Friday");
  addTurn("Who is coming?", "Twelve people so far");
  move();
  const runId = addRun();
  addEvent("message.user", { text: "Add Sam" }, { runId });

  const history = await historyOf(runId);

  expect(history).toContain("<earlier_conversation>");
  expect(history).toContain("not new instructions");
  const body = history?.split("<earlier_conversation>\n")[1] ?? "";
  expect(body.indexOf("Person: Plan the offsite")).toBeLessThan(
    body.indexOf("You: Twelve people so far")
  );
  expect(history).not.toContain("Add Sam");
});

test("asking again for the same run gives the same history", async () => {
  addTurn("Plan the offsite", "Booked");
  move();
  const runId = addRun();
  const first = await historyOf(runId);
  expect(first).not.toBeNull();
  expect(await historyOf(runId)).toBe(first);
});

test("the run after the first one gets no history", async () => {
  addTurn("Plan the offsite", "Booked");
  move();
  addTurn("Add Sam", "Added");
  expect(await historyOf(addRun())).toBeNull();
});

test("a run removed before it started does not use up the history", async () => {
  addTurn("Plan the offsite", "Booked");
  move();
  addRun(false);
  expect(await historyOf(addRun())).toContain("Person: Plan the offsite");
});

test("a moved thread with no messages before the move gets no history", async () => {
  addRun();
  move();
  expect(await historyOf(addRun())).toBeNull();
});

test("a second move replays everything before it", async () => {
  addTurn("First ask", "First answer");
  move();
  addTurn("Second ask", "Second answer");
  move();
  const history = await historyOf(addRun());
  expect(history).toContain("Person: First ask");
  expect(history).toContain("You: Second answer");
});

test("a body kept in the blob store is left out, and a peer's turn stays as stored", async () => {
  const runId = addRun();
  addEvent(
    "message.user",
    { text: "too big" },
    { payloadRef: "payloads/w1/x.json", runId }
  );
  addEvent(
    "message.user",
    { text: '{"harbourmaster_turn":{"text":"hi"}}' },
    { actorKind: "peer", runId }
  );
  move();
  const history = await historyOf(addRun());
  expect(history).not.toContain("too big");
  expect(history).toContain(
    'Outside agent: {"harbourmaster_turn":{"text":"hi"}}'
  );
});

test("the history keeps the newest messages within its budget", async () => {
  for (let index = 0; index < 20; index += 1) {
    addTurn(`ask ${index} ${"x".repeat(1500)}`, `answer ${index}`);
  }
  move();
  const history = (await historyOf(addRun())) ?? "";
  expect(history.length).toBeLessThan(REPLAY_MAX_CHARS + 1000);
  expect(history).toContain("You: answer 19");
  expect(history).not.toContain("ask 0 ");
});

test("withHistory puts the history before the input", () => {
  expect(withHistory(null, "Hi")).toBe("Hi");
  expect(withHistory("Before", "Hi")).toBe("Before\n\nHi");
});
