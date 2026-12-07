/** Pure Slack presentation of a live run's Stop message: the message, its closed form and its click. */

import { z } from "zod";

/** The first part of the Stop button's `action_id`: `ag_stop:<runId>`. */
export const STOP_ACTION_ID = "ag_stop";

interface Section {
  text: { text: string; type: "mrkdwn" };
  type: "section";
}
interface Button {
  action_id: string;
  style: "danger";
  text: { text: string; type: "plain_text" };
  type: "button";
}
type Block = Section | { elements: Button[]; type: "actions" };

export interface StopCard {
  blocks: Block[];
  /** The plain notification text. The client escapes it. */
  text: string;
}

const escapeSlack = (text: string): string =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

const section = (text: string): Section => ({
  text: { text, type: "mrkdwn" },
  type: "section",
});

/** The message shown in the thread while the run works. */
export const stopCard = (agentName: string, runId: string): StopCard => ({
  blocks: [
    section(`*${escapeSlack(agentName)}* is working on this.`),
    {
      elements: [
        {
          action_id: `${STOP_ACTION_ID}:${runId}`,
          style: "danger",
          text: { text: "Stop", type: "plain_text" },
          type: "button",
        },
      ],
      type: "actions",
    },
  ],
  text: `${agentName} is working on this.`,
});

/**
 * The message once the run was stopped, without the button. `by` is the
 * name of the person who stopped it, when it is known. A name and not a
 * mention, so the message does not ping them.
 */
export const stoppedCard = (by: string | null): StopCard => ({
  blocks: [section(by ? `Stopped by ${escapeSlack(by)}.` : "Stopped.")],
  text: by ? `Stopped by ${by}.` : "Stopped.",
});

const clickSchema = z.object({
  actions: z.array(z.object({ action_id: z.string() })).min(1),
});

/** The run of a click on a Stop button, or null for any other click. */
export const parseStopClick = (payload: unknown): { runId: string } | null => {
  const click = clickSchema.safeParse(payload);
  const actionId = click.success ? click.data.actions[0]?.action_id : undefined;
  const [prefix, runId, ...rest] = actionId?.split(":") ?? [];
  if (prefix !== STOP_ACTION_ID || !runId || rest.length > 0) {
    return null;
  }
  return { runId };
};
