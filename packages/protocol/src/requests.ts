// What the Worker, the daemon and the web app agree on for an approval or a
// question a run raises for a person (V1). Browser safe: no drizzle imports.

import {
  A2A_SEND_TOOL,
  type AgentRuntime,
  APPROVAL_DECISIONS,
  BROWSER_BACKENDS,
  CHOICES_MAX,
  DECISION_OPTIONS_MAX,
  DECISION_OPTIONS_MIN,
  DECISIONS_MAX,
  QUESTIONS_MAX,
  type RequestKind,
} from "@repo/db/shared";
import { z } from "zod";
import { TAKEOVER_TARGET_KINDS } from "./browser.ts";
import { PLATFORM_KEY } from "./server-keys.ts";

/** Most UTF-8 bytes in an approval's tool input once serialised. */
const APPROVAL_INPUT_MAX_BYTES = 8192;

const encoder = new TextEncoder();

export const questionSchema = z.strictObject({
  choices: z.array(z.string().min(1)).max(CHOICES_MAX).optional(),
  header: z.string().optional(),
  multiSelect: z.boolean().optional(),
  question: z.string().min(1),
});
export type Question = z.infer<typeof questionSchema>;

export const questionDisplaySchema = z.strictObject({
  questions: z.array(questionSchema).min(1).max(QUESTIONS_MAX),
});
export type QuestionDisplay = z.infer<typeof questionDisplaySchema>;

export const approvalDisplaySchema = z.strictObject({
  effectBinding: z.string().optional(),
  input: z
    .json()
    .refine(
      (value) =>
        encoder.encode(JSON.stringify(value)).byteLength <=
        APPROVAL_INPUT_MAX_BYTES,
      { message: `input is over ${APPROVAL_INPUT_MAX_BYTES} bytes` }
    ),
  peerRun: z.boolean().optional(),
  summary: z.string().max(2000),
  toolKey: z.string(),
  toolName: z.string(),
});
export type ApprovalDisplay = z.infer<typeof approvalDisplaySchema>;

export const approvalAnswerSchema = z.strictObject({
  decision: z.enum(APPROVAL_DECISIONS),
  note: z.string().optional(),
});
export type ApprovalAnswer = z.infer<typeof approvalAnswerSchema>;

/** Maps each question's text to the answer text. Free text is always allowed. */
export const questionAnswerSchema = z.strictObject({
  answers: z.record(z.string(), z.string()),
});
export type QuestionAnswer = z.infer<typeof questionAnswerSchema>;

/**
 * What a takeover hands to a person: a computer's desktop, or a conversation's
 * browser on one backend (docs/v4/browser-control.md, "Human handoff").
 */
export const takeoverTargetSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("computer"),
    machineId: z.string().min(1),
  }),
  z.strictObject({
    backend: z.enum(BROWSER_BACKENDS),
    conversationId: z.string().min(1),
    kind: z.literal("browser"),
  }),
]);
export type TakeoverTarget = z.infer<typeof takeoverTargetSchema>;

/**
 * One takeover is pending per key: per computer, whichever agent asks, and per
 * conversation for a browser, whichever backend.
 */
export const takeoverTargetKey = (target: TakeoverTarget): string =>
  target.kind === "computer"
    ? `computer:${target.machineId}`
    : `browser:${target.conversationId}`;

export const takeoverReasonSchema = z.string().min(1);

const takeoverDisplayShape = z.strictObject({
  reason: takeoverReasonSchema,
  target: takeoverTargetSchema,
});

const isRecordValue = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * A takeover row: toolName "request_human_takeover", toolUseId the runtime's
 * call id, toolKey null, display = takeoverDisplaySchema, answer =
 * takeoverAnswerSchema. Rows and events from before the target union hold
 * `{ machineId, reason }`; they read as a computer target.
 */
export const takeoverDisplaySchema = z.preprocess((value) => {
  if (isRecordValue(value) && !("target" in value) && "machineId" in value) {
    const { machineId, ...rest } = value;
    return { ...rest, target: { kind: "computer", machineId } };
  }
  return value;
}, takeoverDisplayShape);
export type TakeoverDisplay = z.infer<typeof takeoverDisplayShape>;

/**
 * A `browser_grant` row: a run in shared mode asks a member to grant one
 * Chrome tab (docs/v4/browser-control.md, "Grant handshake"). The member
 * answers in Needs you, then presses Grant at the machine; the server
 * completes the row with the grant epoch the extension reported.
 */
export const browserGrantDisplaySchema = z.strictObject({
  /** Origins the grant allows, from the owner's `--browser-origin` list. */
  allowedOrigins: z.array(z.string().min(1).max(2048)).max(50),
  conversationId: z.string().min(1),
  machineId: z.string().min(1),
  /** Shown in Needs you and in the extension popup, so the person matches them. */
  pairingCode: z.string().regex(/^[A-Z0-9]{4,8}$/),
  reason: z.string().min(1),
});
export type BrowserGrantDisplay = z.infer<typeof browserGrantDisplaySchema>;

export const browserGrantAnswerSchema = z.strictObject({
  /** Set when the extension reported the attached tab. */
  grantEpoch: z.number().int().positive().optional(),
  granted: z.boolean(),
  note: z.string().optional(),
});
export type BrowserGrantAnswer = z.infer<typeof browserGrantAnswerSchema>;

export const takeoverAnswerSchema = z.strictObject({
  note: z.string().optional(),
});
export type TakeoverAnswer = z.infer<typeof takeoverAnswerSchema>;

/**
 * A decisions row (`kind` "decisions", toolName "ask_decisions"): several
 * questions raised as one card. `display` = decisionsDisplaySchema, `answer` =
 * decisionsAnswerSchema. An answer may cover only some of the questions while
 * the row is pending; the row closes when every question has an answer.
 */
export const decisionSchema = z.strictObject({
  /** True when a person may type their own answer instead of an option. */
  freeText: z.boolean().optional(),
  /** Unique within the request. The answer keys on it. */
  id: z.string().min(1),
  options: z
    .array(z.string().min(1))
    .min(DECISION_OPTIONS_MIN)
    .max(DECISION_OPTIONS_MAX),
  text: z.string().min(1),
});
export type Decision = z.infer<typeof decisionSchema>;

export const decisionsDisplaySchema = z.strictObject({
  questions: z
    .array(decisionSchema)
    .min(1)
    .max(DECISIONS_MAX)
    .refine(
      (questions) =>
        new Set(questions.map(({ id }) => id)).size === questions.length,
      { message: "question ids must be unique" }
    ),
});
export type DecisionsDisplay = z.infer<typeof decisionsDisplaySchema>;

/** Maps a question id to the option chosen, or to the text a person typed where the question allows it. */
export const decisionsAnswerSchema = z.strictObject({
  decisions: z.record(z.string().min(1), z.string().min(1)),
});
export type DecisionsAnswer = z.infer<typeof decisionsAnswerSchema>;

/** Tells a decisions display from a question display: both hold `questions`, and only a decision has `text`. */
export const isDecisionsDisplay = (
  display: QuestionDisplay | DecisionsDisplay
): display is DecisionsDisplay =>
  display.questions.some((question) => "text" in question);

export const requestOutcomeSchema = z.discriminatedUnion("status", [
  z.strictObject({
    answer: z.union([
      approvalAnswerSchema,
      questionAnswerSchema,
      takeoverAnswerSchema,
      decisionsAnswerSchema,
      browserGrantAnswerSchema,
    ]),
    status: z.literal("answered"),
  }),
  z.strictObject({ status: z.literal("expired") }),
  z.strictObject({ status: z.literal("cancelled") }),
]);
export type RequestOutcome = z.infer<typeof requestOutcomeSchema>;

const BUILTIN_KEYS: Readonly<Record<string, string>> = {
  bash: "bash",
  edit: "edit",
  multiedit: "edit",
  read: "read",
  run_script: "run_script",
  run_skill_script: "run_skill_script",
  web_fetch: "web_fetch",
  web_search: "web_search",
  webfetch: "web_fetch",
  websearch: "web_search",
  write: "write",
};

/**
 * A rule key shared by all runtimes; MCP tool names retain their case. A runtime
 * that reports the MCP `server` (managed `mcp_tool_use`, or a gate that holds
 * the original server and tool) gets `<server>/<name>`. Otherwise "machine"
 * (Claude Code, `mcp__<server>__<tool>`) and "cloud" (Pi, `<server>_<tool>`)
 * names are split by the known `serverKeys`.
 */
export const toolKey = ({
  runtime,
  name,
  server,
  serverKeys = [],
}: {
  runtime: AgentRuntime;
  name: string;
  server?: string;
  serverKeys?: readonly string[];
}): string => {
  if (server !== undefined) {
    return `${server}/${name}`;
  }
  const lower = name.toLowerCase();
  const builtin = Object.hasOwn(BUILTIN_KEYS, lower)
    ? BUILTIN_KEYS[lower]
    : undefined;
  if (builtin !== undefined) {
    return builtin;
  }
  if (runtime === "machine" || runtime === "cloud") {
    let match: { key: string; prefix: string } | undefined;
    for (const key of serverKeys) {
      const prefix =
        runtime === "machine"
          ? `mcp__${key}__`
          : `${key}_`.replaceAll(/[^A-Za-z0-9_-]/g, "_");
      if (
        name.startsWith(prefix) &&
        name.length > prefix.length &&
        (match === undefined || key.length > match.key.length)
      ) {
        match = { key, prefix };
      }
    }
    if (match !== undefined) {
      // Pi sanitises and cuts tool names (and can suffix collisions). Without a
      // tool registry the original is unrecoverable, so keep the reported suffix.
      return `${match.key}/${name.slice(match.prefix.length)}`;
    }
  }
  return lower;
};

/** Registered by cloud and managed runtimes without a schema library adapter. */
export const ASK_USER_TOOL = {
  description:
    "Ask a person a question only when you cannot continue without their answer.",
  inputSchema: {
    additionalProperties: false,
    properties: {
      choices: {
        items: { minLength: 1, type: "string" },
        maxItems: CHOICES_MAX,
        type: "array",
      },
      multiSelect: { type: "boolean" },
      question: { minLength: 1, type: "string" },
    },
    required: ["question"],
    type: "object",
  },
  name: "ask_user",
} as const;

/** Registered by cloud and managed runtimes without a schema library adapter. */
export const REQUEST_TAKEOVER_TOOL = {
  description:
    "Ask a person to take over the computer when you are blocked on something only a human can do, such as a login or a CAPTCHA.",
  inputSchema: {
    additionalProperties: false,
    properties: {
      reason: { minLength: 1, type: "string" },
      target: {
        description:
          "What to hand over: the computer (the default) or the agent's browser.",
        enum: TAKEOVER_TARGET_KINDS,
        type: "string",
      },
    },
    required: ["reason"],
    type: "object",
  },
  name: "request_human_takeover",
} as const;

/** `machine` runs Claude Code, whose own question tool is `AskUserQuestion`. */
export const isAskUserCall = (runtime: AgentRuntime, name: string): boolean =>
  name === "ask_user" || (runtime === "machine" && name === "AskUserQuestion");

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const SUMMARY_MAX = 200;

/** Input has already been scrubbed by the caller. */
export const approvalSummary = (toolName: string, input: unknown): string => {
  let summary = `Use ${toolName}`;
  if (toolName.includes("/")) {
    summary = `Call ${toolName}`;
  } else if (isRecord(input)) {
    if (toolName === A2A_SEND_TOOL && typeof input.peer === "string") {
      summary = `Send a message to ${input.peer}`;
    } else if (
      // A lead's proposed change to a member (`teams/proposal.ts` in services).
      toolName === "team_propose_change" &&
      typeof input.agentName === "string" &&
      typeof input.field === "string" &&
      typeof input.leadName === "string"
    ) {
      summary = `${input.leadName} proposes changing ${input.agentName}'s ${input.field}`;
    } else if (
      toolName.toLowerCase() === "bash" &&
      typeof input.command === "string"
    ) {
      summary = `Run \`${input.command}\``;
    } else {
      const detail = [input.file_path, input.url, input.query].find(
        (value): value is string =>
          typeof value === "string" && value.length > 0
      );
      if (detail !== undefined) {
        summary = `${toolName} ${detail}`;
      }
    }
  }
  const line = summary.replaceAll(/[\r\n\u2028\u2029]+/g, " ");
  return line.length > SUMMARY_MAX
    ? `${line.slice(0, SUMMARY_MAX - 1)}…`
    : line;
};

const takeoverText = (outcome: RequestOutcome): string => {
  if (outcome.status === "expired") {
    return "Nobody took over the computer in time. Go on without it or stop and say what you need.";
  }
  if (outcome.status === "cancelled") {
    return "The person cancelled the takeover request. Go on without the computer or stop and say what you need.";
  }
  const { answer } = outcome;
  if (
    "decision" in answer ||
    "answers" in answer ||
    "decisions" in answer ||
    "granted" in answer
  ) {
    throw new TypeError("Answer does not match request kind: takeover");
  }
  return `A person took over the computer and handed it back.${answer.note ? ` Note: ${answer.note}` : ""}`;
};

const browserGrantText = (outcome: RequestOutcome): string | null => {
  if (outcome.status === "expired") {
    return "Nobody granted a browser tab in time, so the call did not run.";
  }
  if (outcome.status === "cancelled") {
    return "The tab grant was withdrawn because the run is ending.";
  }
  const { answer } = outcome;
  if (!("granted" in answer)) {
    throw new TypeError("Answer does not match request kind: browser_grant");
  }
  return answer.granted
    ? null
    : `A person declined to share a browser tab.${answer.note ? ` ${answer.note}` : ""}`;
};

/** The model sees text only when the approval does not permit the tool to run. */
export const outcomeText = (
  kind: RequestKind,
  outcome: RequestOutcome
): string | null => {
  if (kind === "takeover") {
    return takeoverText(outcome);
  }
  if (kind === "browser_grant") {
    return browserGrantText(outcome);
  }
  if (outcome.status === "expired") {
    return kind === "approval"
      ? "Nobody answered within the time limit, so the call did not run."
      : "Nobody answered the question in time. Go on without it or stop and say what you need.";
  }
  if (outcome.status === "cancelled") {
    // Approval cancellation has no specified wording; mirror question cancellation.
    return kind === "approval"
      ? "The call was withdrawn because the run is ending."
      : "The question was withdrawn because the run is ending.";
  }
  const { answer } = outcome;
  if (kind === "decisions" && "decisions" in answer) {
    return Object.entries(answer.decisions)
      .map(([questionId, text]) => `${questionId}: ${text}`)
      .join("\n");
  }
  if (kind === "approval" && "decision" in answer) {
    if (answer.decision === "deny") {
      return `A person denied this call.${answer.note ? ` ${answer.note}` : ""}`;
    }
    return null;
  }
  if (kind === "question" && "answers" in answer) {
    return Object.entries(answer.answers)
      .map(([question, text]) => `Q: ${question} A: ${text}`)
      .join("\n");
  }
  // RequestOutcome does not correlate its answer union with the caller's kind.
  throw new TypeError(`Answer does not match request kind: ${kind}`);
};

/** Filter Claude Code's answers map to questions actually asked by this call. Multi-select answers arrive already joined with ", " (the answer schema holds strings), so this passes them through. */
export const askUserQuestionAnswers = (
  input: unknown,
  answer: QuestionAnswer
): Record<string, string> => {
  if (!(isRecord(input) && Array.isArray(input.questions))) {
    return {};
  }
  const entries: [string, string][] = [];
  for (const question of input.questions) {
    if (
      isRecord(question) &&
      typeof question.question === "string" &&
      Object.hasOwn(answer.answers, question.question)
    ) {
      const text = answer.answers[question.question];
      if (text !== undefined) {
        // QuestionAnswer already stores text, including multi-select choices joined
        // with ", ". Preserve it: splitting would corrupt free text containing commas.
        entries.push([question.question, text]);
      }
    }
  }
  return Object.fromEntries(entries);
};

/**
 * The platform MCP tools (`harbourmaster/<tool>`) that run the same kind of
 * action as a built-in tool, by the built-in rule key whose "Ask me before it"
 * switch also gates them. The platform shell is the library script sandbox and
 * a script there can write library files, so the write switch covers it too.
 */
export const SWITCH_COVERS: Readonly<Record<string, readonly string[]>> = {
  bash: [`${PLATFORM_KEY}/bash`, `${PLATFORM_KEY}/computer_exec`],
  edit: [`${PLATFORM_KEY}/computer_edit_file`],
  write: [
    `${PLATFORM_KEY}/library_write`,
    `${PLATFORM_KEY}/bash`,
    `${PLATFORM_KEY}/computer_write_file`,
  ],
};

/**
 * The tool keys a run must ask a person about, from the agent's rules: every
 * `ask` rule plus the platform tools its switch covers. A platform tool with a
 * rule of its own (an Always allow, say) keeps that rule. Sorted.
 */
export const effectiveAskKeys = (
  rules: readonly { mode: string; toolKey: string }[]
): string[] => {
  const ruled = new Set(rules.map(({ toolKey: key }) => key));
  const asking = new Set<string>();
  for (const { mode, toolKey: key } of rules) {
    if (mode !== "ask") {
      continue;
    }
    asking.add(key);
    for (const covered of Object.hasOwn(SWITCH_COVERS, key)
      ? (SWITCH_COVERS[key] ?? [])
      : []) {
      if (!ruled.has(covered)) {
        asking.add(covered);
      }
    }
  }
  return [...asking].sort();
};
