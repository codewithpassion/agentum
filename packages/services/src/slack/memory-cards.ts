/** Pure Slack presentation of a held memory change: the card, its closed form and its clicks. */

import type {
  MemoryChange,
  MemoryChangeAction,
  MemoryOutsideSource,
} from "@repo/db/shared";
import { z } from "zod";

/** The first part of a memory card button's `action_id`: `ag_mem:<changeId>:approve|reject`. */
export const MEMORY_ACTION_ID = "ag_mem";

const DECISIONS = ["approve", "reject"] as const;
export type MemoryDecision = (typeof DECISIONS)[number];

const LEADS: Record<MemoryChangeAction, string> = {
  add: "wants to remember",
  edit: "wants to change a note to",
  forget: "wants to forget",
  merge: "wants to merge notes into",
};

const OUTSIDE_LABELS: Record<MemoryOutsideSource, string> = {
  mail: "mail",
  peer: "another agent",
  web: "web",
};

const TEXT_MAX = 2800;

interface Section {
  text: { text: string; type: "mrkdwn" };
  type: "section";
}
interface Button {
  action_id: string;
  style: "danger" | "primary";
  text: { text: string; type: "plain_text" };
  type: "button";
}
type Block = Section | { elements: Button[]; type: "actions" };

export interface MemoryCard {
  blocks: Block[];
  /** The plain notification text. The client escapes it. */
  text: string;
}

export type MemoryCardChange = Pick<
  MemoryChange,
  "action" | "id" | "outside" | "status" | "text" | "userScope"
>;

const escapeSlack = (text: string): string =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

const cut = (text: string, max: number): string =>
  text.length > max ? `${text.slice(0, max - 1)}…` : text;

const section = (text: string): Section => ({
  text: { text, type: "mrkdwn" },
  type: "section",
});

const quoted = (text: string): string =>
  cut(escapeSlack(text), TEXT_MAX)
    .split("\n")
    .map((line) => `> ${line}`)
    .join("\n");

const body = (agentName: string, change: MemoryCardChange): Section[] => {
  const notes = [
    change.outside === null
      ? null
      : `Learned after reading outside text: ${OUTSIDE_LABELS[change.outside]}`,
    change.userScope === null ? null : "A private note, only you see it",
  ].filter((line): line is string => line !== null);
  return [
    section(
      `*${escapeSlack(agentName)}* ${LEADS[change.action]}:\n${quoted(change.text)}`
    ),
    ...(notes.length === 0 ? [] : [section(`_${notes.join(". ")}_`)]),
  ];
};

/** The card that asks a person to approve or reject a held change. */
export const memoryCard = (
  agentName: string,
  change: MemoryCardChange
): MemoryCard => ({
  blocks: [
    ...body(agentName, change),
    {
      elements: DECISIONS.map((decision) => ({
        action_id: `${MEMORY_ACTION_ID}:${change.id}:${decision}`,
        style: decision === "approve" ? "primary" : "danger",
        text: {
          text: decision === "approve" ? "Approve" : "Reject",
          type: "plain_text",
        },
        type: "button",
      })),
      type: "actions",
    },
  ],
  text: `${agentName} ${LEADS[change.action]}: ${cut(change.text, 200)}`,
});

const SETTLED: Partial<Record<MemoryChange["status"], string>> = {
  applied: "Approved. The agent remembers it now.",
  rejected: "Rejected. The agent's memory did not change.",
  undone: "Approved, then undone.",
};

/** The card once the change is no longer held, without buttons. Null while it is still held. */
export const settledMemoryCard = (
  agentName: string,
  change: MemoryCardChange
): MemoryCard | null => {
  const outcome = SETTLED[change.status];
  if (outcome === undefined) {
    return null;
  }
  return {
    blocks: [...body(agentName, change), section(outcome)],
    text: `${agentName}: ${outcome}`,
  };
};

const clickSchema = z.object({
  actions: z.array(z.object({ action_id: z.string() })).min(1),
});

/** The change and decision of a click on a memory card button, or null for any other click. */
export const parseMemoryClick = (
  payload: unknown
): { changeId: string; decision: MemoryDecision } | null => {
  const click = clickSchema.safeParse(payload);
  const actionId = click.success ? click.data.actions[0]?.action_id : undefined;
  const [prefix, changeId, decision, ...rest] = actionId?.split(":") ?? [];
  const known = DECISIONS.find((item) => item === decision);
  if (
    prefix !== MEMORY_ACTION_ID ||
    !changeId ||
    known === undefined ||
    rest.length > 0
  ) {
    return null;
  }
  return { changeId, decision: known };
};
