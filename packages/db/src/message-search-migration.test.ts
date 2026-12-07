import { Database as Sqlite } from "bun:sqlite";
import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

const MIGRATIONS_FOLDER = resolve(import.meta.dir, "../migrations");
const BREAKPOINT = "--> statement-breakpoint";
const NOW = "2026-01-01T00:00:00.000Z";

const files = readdirSync(MIGRATIONS_FOLDER)
  .filter((name) => name.endsWith(".sql"))
  .sort();
const targetIndex = files.findIndex((name) =>
  readFileSync(resolve(MIGRATIONS_FOLDER, name), "utf8").includes(
    "CREATE VIRTUAL TABLE `message_search`"
  )
);

const apply = (client: Sqlite, name: string) => {
  const sql = readFileSync(resolve(MIGRATIONS_FOLDER, name), "utf8");
  for (const statement of sql.split(BREAKPOINT)) {
    client.run(statement);
  }
};

const insertEvent = (
  client: Sqlite,
  event: { id: string; payload: string | null; type: string }
) => {
  client.run(
    `INSERT INTO events (actor_id, actor_kind, created_at, id, payload, type, workspace_id)
     VALUES ('u1', 'user', ?, ?, ?, ?, 'w1')`,
    [NOW, event.id, event.payload, event.type]
  );
};

const indexed = (client: Sqlite): { event_id: string; text: string }[] =>
  client
    .query<{ event_id: string; text: string }, []>(
      "SELECT event_id, text FROM message_search ORDER BY event_id"
    )
    .all();

test("the migration indexes the text of earlier message events, and the trigger indexes new ones", () => {
  expect(targetIndex).toBeGreaterThan(0);
  const client = new Sqlite(":memory:");
  client.run("PRAGMA foreign_keys = ON");
  for (const name of files.slice(0, targetIndex)) {
    apply(client, name);
  }
  client.run(
    `INSERT INTO workspaces (clerk_org_id, created_at, id, name, timezone)
     VALUES ('org_w1', ?, 'w1', 'w1', 'UTC')`,
    [NOW]
  );
  insertEvent(client, {
    id: "a1",
    payload: JSON.stringify({ text: "old deploy notes" }),
    type: "message.user",
  });
  insertEvent(client, {
    id: "a2",
    payload: JSON.stringify({ text: "a run started" }),
    type: "run.started",
  });
  insertEvent(client, {
    id: "a3",
    payload: JSON.stringify({ text: { nested: true } }),
    type: "message.assistant",
  });
  insertEvent(client, { id: "a4", payload: "{}", type: "message.assistant" });

  for (const name of files.slice(targetIndex)) {
    apply(client, name);
  }
  expect(indexed(client)).toEqual([
    { event_id: "a1", text: "old deploy notes" },
  ]);

  insertEvent(client, {
    id: "b1",
    payload: JSON.stringify({ text: "new deploy notes" }),
    type: "message.reasoning",
  });
  insertEvent(client, {
    id: "b2",
    payload: JSON.stringify({ text: "not a message" }),
    type: "tool.result",
  });
  insertEvent(client, { id: "b3", payload: "not json", type: "message.user" });
  insertEvent(client, { id: "b4", payload: null, type: "message.user" });

  expect(indexed(client).map((row) => row.event_id)).toEqual(["a1", "b1"]);
  expect(
    client
      .query<{ event_id: string }, [string]>(
        "SELECT event_id FROM message_search WHERE message_search MATCH ? ORDER BY event_id"
      )
      .all('"deploying"')
      .map((row) => row.event_id)
  ).toEqual(["a1", "b1"]);
});
