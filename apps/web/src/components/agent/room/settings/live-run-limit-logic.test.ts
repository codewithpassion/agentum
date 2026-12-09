import { expect, test } from "bun:test";
import { showsLiveRunLimit } from "./live-run-limit-logic.ts";

test("cloud and machine agents get the tasks-at-once field, others do not", () => {
  expect(showsLiveRunLimit("cloud")).toBe(true);
  expect(showsLiveRunLimit("machine")).toBe(true);
  expect(showsLiveRunLimit("managed")).toBe(false);
  expect(showsLiveRunLimit("fake")).toBe(false);
});
