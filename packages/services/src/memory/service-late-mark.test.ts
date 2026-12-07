import { expect, test } from "bun:test";
import { memoryChanges } from "@repo/db/schema/memory";
import { ForbiddenError } from "../authz.ts";
import { SYSTEM_PRINCIPAL } from "../workspaces.ts";
import {
  AGENT,
  connectorCall,
  errorOf,
  makeWorld,
  OWNER,
  person,
  RUN,
  run,
  SESSION,
  toolCall,
  USER_A,
  type World,
} from "./test-world.ts";

const note = {
  agentId: AGENT,
  kind: "people",
  text: "Mia wants Docs",
} as const;

const rows = (world: World) => world.db.select().from(memoryChanges).all();

const notesOf = async (world: World, userId = USER_A) =>
  await world.service.list(person(userId), { agentId: AGENT });

let eventCount = 0;
/** An event that reaches the log after the notes were written. */
const arrives = (
  world: World,
  runId: string,
  type: string,
  payload?: unknown
) => {
  eventCount += 1;
  world.seedEvent({ id: `ev_late_${eventCount}`, payload, runId, type });
};

// The runs service and the proxy call the mark as the system.
const markAfter = (world: World, runId: string) =>
  world.service.markOutsideText(SYSTEM_PRINCIPAL, runId);

test("a note applied before a late web event arrives stays applied and is marked web", async () => {
  const world = makeWorld();
  const applied = await world.service.add(run(RUN.tools), note);
  expect(applied).toMatchObject({ outside: null, status: "applied" });

  arrives(world, RUN.tools, "tool.call", toolCall("WebFetch"));

  expect(await markAfter(world, RUN.tools)).toBe(1);
  expect(rows(world)).toMatchObject([
    { id: applied.id, outsideSource: "web", status: "applied" },
  ]);
  expect(await notesOf(world)).toHaveLength(1);
  const [change] = await world.service.changes(person(OWNER), {
    agentId: AGENT,
  });
  expect(change?.outside).toBe("web");
});

test("a marked note can still be undone", async () => {
  const world = makeWorld();
  const applied = await world.service.add(run(RUN.tools), note);
  arrives(world, RUN.tools, "tool.call", toolCall("Bash"));
  await markAfter(world, RUN.tools);

  const undone = await world.service.undo(person(OWNER), applied.id);

  expect(undone).toMatchObject({ outside: "web", status: "undone" });
  expect(await notesOf(world)).toEqual([]);
});

test("a connector answer and a shell call each mark the notes before them", async () => {
  const world = makeWorld();
  const first = await world.service.add(run(RUN.tools), note);
  arrives(
    world,
    RUN.tools,
    "connector.call",
    connectorCall("tools/call", "ok")
  );
  expect(await markAfter(world, RUN.tools)).toBe(1);
  expect(rows(world).find((row) => row.id === first.id)).toMatchObject({
    outsideSource: "web",
    status: "applied",
  });
  // Already marked, so a second event marks nothing new.
  expect(await markAfter(world, RUN.tools)).toBe(0);

  const other = makeWorld();
  const shellNote = await other.service.add(run(RUN.room), note);
  arrives(other, RUN.room, "tool.call", toolCall("bash"));
  expect(await markAfter(other, RUN.room)).toBe(1);
  expect(rows(other).find((row) => row.id === shellNote.id)).toMatchObject({
    outsideSource: "web",
    status: "applied",
  });
});

test("a run with no outside text leaves its notes unmarked", async () => {
  const world = makeWorld();
  await world.service.add(run(RUN.tools), note);
  arrives(world, RUN.tools, "tool.call", toolCall("Read"));

  expect(await markAfter(world, RUN.tools)).toBe(0);
  expect(rows(world)[0]).toMatchObject({
    outsideSource: null,
    status: "applied",
  });
});

test("handshake and refused connector calls do not mark a note", async () => {
  const world = makeWorld();
  await world.service.add(run(RUN.tools), note);
  for (const [method, outcome] of [
    ["initialize", "ok"],
    ["tools/list", "ok"],
    ["tools/call", "denied"],
    ["tools/call", "timeout"],
  ] as const) {
    arrives(world, RUN.tools, "connector.call", connectorCall(method, outcome));
  }

  expect(await markAfter(world, RUN.tools)).toBe(0);
  expect(rows(world)[0]?.outsideSource).toBeNull();
});

test("a note a subagent's sibling or parent wrote is marked when any run of the family fetches", async () => {
  const world = makeWorld();
  world.seedRun({
    id: "r_late_parent",
    onBehalfOfUserId: USER_A,
    sessionId: SESSION.ui,
  });
  for (const id of ["r_late_a", "r_late_b"]) {
    world.seedRun({
      id,
      onBehalfOfUserId: USER_A,
      parentRunId: "r_late_parent",
      sessionId: SESSION.ui,
    });
  }
  const fromParent = await world.service.add(run("r_late_parent"), note);
  const fromSibling = await world.service.add(run("r_late_a"), {
    ...note,
    kind: "work",
  });
  arrives(world, "r_late_b", "tool.call", toolCall("web_fetch"));

  expect(await markAfter(world, "r_late_b")).toBe(2);
  const outside = (id: string) =>
    rows(world).find((row) => row.id === id)?.outsideSource;
  expect(outside(fromParent.id)).toBe("web");
  expect(outside(fromSibling.id)).toBe("web");
});

test("a person's own note is never marked", async () => {
  const world = makeWorld();
  await world.service.add(person(OWNER), note);
  arrives(world, RUN.tools, "tool.call", toolCall("WebFetch"));

  expect(await markAfter(world, RUN.tools)).toBe(0);
  expect(rows(world)[0]?.outsideSource).toBeNull();
});

test("only the system may ask for the mark", async () => {
  const world = makeWorld();

  expect(
    await errorOf(world.service.markOutsideText(person(OWNER), RUN.tools))
  ).toBeInstanceOf(ForbiddenError);
  expect(
    await errorOf(world.service.markOutsideText(run(RUN.tools), RUN.tools))
  ).toBeInstanceOf(ForbiddenError);
});
