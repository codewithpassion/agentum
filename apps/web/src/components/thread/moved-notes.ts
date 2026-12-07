// The notes a thread shows where its agent moved to another runtime. Pure:
// the `thread.moved` events and the folded messages in, the note texts out.

import type { AgentRuntime } from "@repo/db/shared";
import type { ThreadMessage } from "@repo/protocol/thread";
import { RUNTIME_NAMES } from "#/components/agent/profile/profile-logic.ts";
import { dayClockTime, type Viewer } from "#/lib/time.ts";

interface MovedEvent {
  createdAt: string;
  id: string;
  payload: Record<string, unknown>;
  type: string;
}

export interface MovedNotes {
  /** Notes to show above a message, by message id. */
  before: ReadonlyMap<string, readonly string[]>;
  /** Notes newer than every message, shown at the end. */
  trailing: readonly string[];
}

const nameOf = (runtime: unknown): string | null =>
  typeof runtime === "string" && runtime in RUNTIME_NAMES
    ? RUNTIME_NAMES[runtime as AgentRuntime]
    : null;

/** One note, such as "Moved from Anthropic cloud to Cloud on 7 Dec, 9:13 am. Earlier messages go to the agent as context." */
export const movedText = (event: MovedEvent, viewer: Viewer): string => {
  const from = nameOf(event.payload.from);
  const to = nameOf(event.payload.to);
  const when = dayClockTime(event.createdAt, viewer);
  let move = to === null ? "Moved" : `Moved to ${to}`;
  if (from !== null && to !== null && from === to) {
    move = "Moved to another computer";
  } else if (from !== null && to !== null) {
    move = `Moved from ${from} to ${to}`;
  }
  return `${move} on ${when}. Earlier messages go to the agent as context.`;
};

/** Where a message sits in time: its own event id for a person's message, its run's id for an agent turn. */
const orderOf = (message: ThreadMessage): string =>
  message.role === "user" ? message.id : (message.runId ?? message.id);

/** Each `thread.moved` note goes above the first message after it, or at the end when none came yet. */
export const movedNotes = (
  events: readonly MovedEvent[],
  messages: readonly ThreadMessage[],
  viewer: Viewer
): MovedNotes => {
  const before = new Map<string, string[]>();
  const trailing: string[] = [];
  for (const event of events) {
    if (event.type !== "thread.moved") {
      continue;
    }
    const text = movedText(event, viewer);
    const next = messages.find((message) => orderOf(message) > event.id);
    if (next === undefined) {
      trailing.push(text);
    } else {
      before.set(next.id, [...(before.get(next.id) ?? []), text]);
    }
  }
  return { before, trailing };
};
