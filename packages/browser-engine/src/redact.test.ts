import { expect, test } from "bun:test";
import { redact } from "./redact.ts";

const secret = "fixture-value-733";
const scrub = (text: string) =>
  redact(
    { newOrigins: [], outcome: { ok: true, value: text } },
    new Set([secret])
  ).outcome;

test("whole secret values are replaced", () => {
  expect(scrub(`token ${secret} end`)).toEqual({
    ok: true,
    value: "token * end",
  });
});

test("a value cut short by a text cap leaves none of its leading part", () => {
  // Console text stops at 512 bytes and AX names at 256, so a value near
  // the cap arrives as a prefix at the end of the text.
  expect(scrub(`token ${secret.slice(0, 11)}`)).toEqual({
    ok: true,
    value: "token *",
  });
  expect(scrub(`${"x".repeat(500)} ${secret.slice(0, 4)}`)).toEqual({
    ok: true,
    value: `${"x".repeat(500)} *`,
  });
});

test("short endings that merely share a first letter stay as they are", () => {
  expect(scrub("prefix fix")).toEqual({ ok: true, value: "prefix fix" });
});
