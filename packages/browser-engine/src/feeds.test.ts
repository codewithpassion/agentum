import { expect, test } from "bun:test";
import { size } from "./common.ts";
import { Feeds } from "./feeds.ts";

test("feed retention accounts for UTF-8 and gaps, with scrubbed output and bounded pages", () => {
  const feeds = new Feeds();
  const deps = {
    clock: { now: () => 0 },
    destination: () => "deny" as const,
    id: () => crypto.randomUUID(),
  };
  const cursor = feeds.console.read(
    undefined,
    50,
    () => true,
    deps.id
  ).nextCursor;
  for (let i = 0; i < 220; i += 1) {
    feeds.record(
      "Runtime.consoleAPICalled",
      { args: [{ value: `password=secret-${i}` }] },
      deps
    );
  }
  expect(feeds.console.rows).toHaveLength(200);
  expect(feeds.console.rows.at(0)?.row.text).toBe("[redacted]");
  for (let i = 0; i < 200; i += 1) {
    feeds.record(
      "Runtime.consoleAPICalled",
      { args: [{ value: "🇦🇺".repeat(300) }] },
      deps
    );
  }
  expect(
    size(feeds.console.rows.map((entry) => entry.row))
  ).toBeLessThanOrEqual(65_536);
  const result = feeds.console.read(cursor, 50, () => true, deps.id);
  expect(result.gap).toBe(true);
  expect(size(result)).toBeLessThanOrEqual(16_384);
  expect(result.entries.at(0)?.text).toBe("🇦🇺".repeat(64));
});
