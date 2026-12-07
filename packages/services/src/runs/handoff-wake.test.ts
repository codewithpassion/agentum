import { expect, test } from "bun:test";
import { handoffWakeText } from "./handoff-wake.ts";

const child = {
  error: null,
  id: "child-run",
  inputText: "short task",
  outcome: "finished" as const,
  resultText: "short answer",
  sessionId: "child-session",
};

test("a wake whose task and result fit carries no cut notice", () => {
  const text = handoffWakeText(child);
  expect(text).not.toContain("Cut at");
  expect(text).toContain('{"role":"result","text":"short answer"}');
});

test("a cut result says so in the trusted header with its length and session", () => {
  const text = handoffWakeText({ ...child, resultText: "y".repeat(12_345) });
  const [header, untrusted] = text.split("<untrusted-handoff-result>");
  expect(header).toContain(
    "The result was cut. [Cut at 8000 of 12345 characters. The full text stays in session child-session, where a person can read it.]"
  );
  expect(untrusted).not.toContain("Cut at");
  expect(untrusted).toContain(`"text":"${"y".repeat(8000)}"}`);
  expect(untrusted).not.toContain("y".repeat(8001));
});

test("a cut task and a cut error are both marked", () => {
  const text = handoffWakeText({
    ...child,
    error: "e".repeat(9000),
    inputText: "t".repeat(8001),
    outcome: "failed",
    resultText: null,
  });
  expect(text).toContain("The task was cut. [Cut at 8000 of 8001 characters.");
  expect(text).toContain("The error was cut. [Cut at 8000 of 9000 characters.");
});
