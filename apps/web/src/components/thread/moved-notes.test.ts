import { expect, test } from "bun:test";
import type { ThreadMessage } from "@repo/protocol/thread";
import { SERVER_VIEWER } from "#/lib/time.ts";
import { movedNotes, movedText } from "./moved-notes.ts";

const AT = "2026-12-07T09:13:00.000Z";
const ANOTHER_COMPUTER = /^Moved to another computer on /;

const moved = (id: string, from: string, to: string) => ({
  createdAt: AT,
  id,
  payload: { from, to },
  type: "thread.moved",
});

const message = (
  id: string,
  role: "user" | "assistant",
  runId: string
): ThreadMessage => ({
  createdAt: AT,
  id,
  parts: [],
  role,
  runId,
  status: "done",
});

test("a note names where the agent moved from and to, and when", () => {
  expect(movedText(moved("e1", "managed", "cloud"), SERVER_VIEWER)).toBe(
    "Moved from Anthropic cloud to Cloud on Dec 7, 9:13 AM. Earlier messages go to the agent as context."
  );
});

test("a move between machines does not name the same place twice", () => {
  expect(movedText(moved("e1", "machine", "machine"), SERVER_VIEWER)).toMatch(
    ANOTHER_COMPUTER
  );
});

test("a note goes above the first message after the move, or at the end", () => {
  const messages = [
    message("01A-user", "user", "01A"),
    message("assistant:01A", "assistant", "01A"),
    message("01C-user", "user", "01C"),
    message("assistant:01C", "assistant", "01C"),
  ];
  const notes = movedNotes(
    [moved("01B", "cloud", "managed"), moved("01D", "managed", "cloud")],
    messages,
    SERVER_VIEWER
  );
  expect([...notes.before.keys()]).toEqual(["01C-user"]);
  expect(notes.before.get("01C-user")?.[0]).toContain(
    "Moved from Cloud to Anthropic cloud"
  );
  expect(notes.trailing).toHaveLength(1);
  expect(notes.trailing[0]).toContain("Moved from Anthropic cloud to Cloud");
});

test("other events make no notes", () => {
  const notes = movedNotes(
    [{ createdAt: AT, id: "01B", payload: {}, type: "run.finished" }],
    [],
    SERVER_VIEWER
  );
  expect(notes.before.size).toBe(0);
  expect(notes.trailing).toEqual([]);
});
