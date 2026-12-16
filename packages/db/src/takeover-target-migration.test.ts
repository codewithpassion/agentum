import { Database as Sqlite } from "bun:sqlite";
import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

const MIGRATIONS_FOLDER = resolve(import.meta.dir, "../migrations");
const BREAKPOINT = "--> statement-breakpoint";
const TARGET = "0069_browser_sessions_drop.sql";

const files = readdirSync(MIGRATIONS_FOLDER)
  .filter((name) => name.endsWith(".sql"))
  .sort();

const apply = (client: Sqlite, name: string) => {
  const sql = readFileSync(resolve(MIGRATIONS_FOLDER, name), "utf8");
  for (const statement of sql.split(BREAKPOINT)) {
    client.run(statement);
  }
};

/** Inserts a run_requests row with every required column filled, foreign keys off. */
const insertRequest = (
  client: Sqlite,
  id: string,
  kind: string,
  display: string
) => {
  const required = client
    .query<{ dflt_value: string | null; name: string; notnull: number }, []>(
      "PRAGMA table_info(run_requests)"
    )
    .all()
    .filter((column) => column.notnull === 1 && column.dflt_value === null)
    .map((column) => column.name);
  const values = required.map((name) => {
    if (name === "id") {
      return id;
    }
    if (name === "kind") {
      return kind;
    }
    return name === "display" ? display : `${name}-${id}`;
  });
  client.run(
    `INSERT INTO run_requests (${required.join(", ")}) VALUES (${required.map(() => "?").join(", ")})`,
    values
  );
};

test("takeover rows from before the target union get a computer target; others are untouched", () => {
  const targetIndex = files.indexOf(TARGET);
  expect(targetIndex).toBeGreaterThan(0);
  const client = new Sqlite(":memory:");
  for (const name of files.slice(0, targetIndex)) {
    apply(client, name);
  }
  insertRequest(
    client,
    "old",
    "takeover",
    JSON.stringify({ machineId: "m1", reason: "login" })
  );
  const browser = JSON.stringify({
    reason: "captcha",
    target: { backend: "browser_run", conversationId: "s1", kind: "browser" },
  });
  insertRequest(client, "new", "takeover", browser);
  const approval = JSON.stringify({
    input: {},
    summary: "x",
    toolKey: "k",
    toolName: "t",
  });
  insertRequest(client, "approval", "approval", approval);
  apply(client, TARGET);
  const rows = Object.fromEntries(
    client
      .query<{ display: string; id: string }, []>(
        "SELECT id, display FROM run_requests"
      )
      .all()
      .map((row) => [row.id, JSON.parse(row.display)])
  );
  expect(rows.old).toEqual({
    reason: "login",
    target: { kind: "computer", machineId: "m1" },
  });
  expect(rows.new).toEqual(JSON.parse(browser));
  expect(rows.approval).toEqual(JSON.parse(approval));
  expect(
    client
      .query("SELECT name FROM sqlite_master WHERE name = 'browser_sessions'")
      .all()
  ).toHaveLength(0);
});
