import type {
  LearnLevel,
  MemoryChange,
  MemoryChangeAction,
  MemoryOutsideSource,
} from "@repo/db/shared";

import { isMergeRow } from "./notes-logic.ts";

export const LEARNED_DAYS = 7;

const DAY_MS = 86_400_000;

const ACTION_SENTENCES: Record<MemoryChangeAction, string> = {
  add: "Remembered",
  edit: "Changed a note to",
  forget: "Forgot",
  merge: "Merged notes into",
};

/** ISO string (toISOString) of the moment LEARNED_DAYS days before nowMs. */
export function weekStartIso(nowMs: number): string {
  return new Date(nowMs - LEARNED_DAYS * DAY_MS).toISOString();
}

function createdMs(change: MemoryChange): number {
  return Date.parse(change.createdAt);
}

/** Changes for Learned this week: status "applied", createdAt at or after weekStartIso(nowMs), newest first (ties by id descending). When learnLevel is "quiet", changes written by "agent" or "dream" are left out, because Quietly shows those only in the dream diary; a person's own changes stay. Never mutates. */
export function learnedThisWeek(
  changes: readonly MemoryChange[],
  nowMs: number,
  learnLevel: LearnLevel
): MemoryChange[] {
  const windowStartMs = Date.parse(weekStartIso(nowMs));
  const hideAutomatic = learnLevel === "quiet";
  return changes
    .filter((change) => {
      // A merge is undone with its dream, so these rows have no Undo here.
      if (change.status !== "applied" || isMergeRow(change)) {
        return false;
      }
      if (createdMs(change) < windowStartMs) {
        return false;
      }
      return !(hideAutomatic && change.writtenBy !== "person");
    })
    .sort((a, b) => {
      const byTime = createdMs(b) - createdMs(a);
      if (byTime !== 0) {
        return byTime;
      }
      if (a.id === b.id) {
        return 0;
      }
      return a.id < b.id ? 1 : -1;
    });
}

/** add "Remembered", edit "Changed a note to", forget "Forgot", merge "Merged notes into", followed by ": " and the text. */
export function changeSentence(
  change: Pick<MemoryChange, "action" | "text">
): string {
  return `${ACTION_SENTENCES[change.action]}: ${change.text}`;
}

/** The calendar day of a moment in the viewer's time zone, as a day count. */
function localDay(ms: number): number {
  const date = new Date(ms);
  return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / DAY_MS;
}

/** "today" when createdAt is on the same local day as nowMs, "yesterday" for the day before, otherwise "N days ago". */
export function changeWhen(createdAt: string, nowMs: number): string {
  const days = localDay(nowMs) - localDay(Date.parse(createdAt));
  if (days === 0) {
    return "today";
  }
  if (days === 1) {
    return "yesterday";
  }
  return `${days} days ago`;
}

const OUTSIDE_LABELS: Record<MemoryOutsideSource, string> = {
  mail: "mail",
  peer: "another agent",
  web: "web",
};

/** "Learned after reading outside text: web" (or mail, another agent) for a change an agent wrote after its run read outside text, otherwise null. */
export function outsideMarker(
  outside: MemoryOutsideSource | null
): string | null {
  return outside === null
    ? null
    : `Learned after reading outside text: ${OUTSIDE_LABELS[outside]}`;
}

/** For each note, the outside source of the applied change that last wrote it, when that change has one. A later change without one (a person's edit) clears it. */
export function outsideByNote(
  changes: readonly MemoryChange[]
): ReadonlyMap<string, MemoryOutsideSource> {
  const byNote = new Map<string, MemoryOutsideSource>();
  const applied = changes
    .filter((change) => change.status === "applied")
    .sort((a, b) => createdMs(a) - createdMs(b));
  for (const change of applied) {
    if (change.outside === null) {
      byNote.delete(change.noteId);
    } else {
      byNote.set(change.noteId, change.outside);
    }
  }
  return byNote;
}
