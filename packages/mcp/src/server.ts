import { McpServer } from "@modelcontextprotocol/server";
import packageJson from "../package.json";
import type { McpPorts } from "./ports";
import { registerTools } from "./register";
import { adminSetupTools, adminWriteTools } from "./tools/admin";
import {
  agentManagementReadTools,
  agentManagementWriteTools,
} from "./tools/agent-management";
import { agentTools, agentWriteTools, subagentTools } from "./tools/agents";
import { artifactTools } from "./tools/artifacts";
import { browserTools } from "./tools/browser";
import { computerTools } from "./tools/computer";
import { decisionsTools } from "./tools/decisions";
import { deckTools } from "./tools/deck";
import type { ToolDefinition } from "./tools/define";
import { inboxTools } from "./tools/inbox";
import { libraryTools } from "./tools/library";
import { liveTools } from "./tools/live";
import { mailTools } from "./tools/mail";
import { memoryTools } from "./tools/memory";
import { qaTools } from "./tools/qa";
import { routineTools } from "./tools/routines";
import { sessionTools } from "./tools/sessions";
import { skillReadTools } from "./tools/skills-read";
import { skillWriteTools } from "./tools/skills-write";
import { slackTools } from "./tools/slack";
import { takeoverTools } from "./tools/takeover";
import { teamTools } from "./tools/team";
import { triggerTools } from "./tools/triggers";
import { uploadTools } from "./tools/uploads";
import { wikiTools } from "./tools/wiki";

export interface ServerOptions {
  /** Management access: write/admin API keys, or a write OAuth connection (agents only). */
  admin?: "admin" | "write" | "oauth-write";
  browser?: boolean;
  computer?: { agentDesktop?: boolean; desktop: boolean };
  /** Record skipped writes without calling their ports. */
  dryRun?: {
    record: (skip: { summary: string; tool: string }) => Promise<void>;
  };
  /**
   * False for a run whose library is synced to its own disk (a Linux VM, a
   * machine): its file tools already reach every library file it may read, so
   * `library_list`, `library_read` and `library_write` are left out. Default true.
   */
  libraryFiles?: boolean;
  /** The route opts in only for a run principal whose agent has an active mailbox. */
  mail?: boolean;
  /** Q&A is available to every agent once the app supplies its bound port. */
  qa?: boolean;
  /**
   * The caller is a read-only API key or connected app. It then gets the
   * list tools for routines and triggers and the read tools for skills, and
   * none that change them.
   */
  readOnly?: boolean;
  /** False for a run that has a real shell of its own, which then gets no MCP `bash`. Default true. */
  shell?: boolean;
  subagents?: { start: boolean; message?: boolean };
  /**
   * A machine run whose browser allows takeover gets `request_human_takeover`.
   * Its hook answers the call through the gate, so the tool here only refuses.
   */
  takeover?: boolean;
  /** The run was woken by its team room and its agent leads that team: it gets the team tools and only read tools and send_message besides. */
  teamRoom?: boolean;
}

/**
 * The tools a team lead keeps in its team room: reads, send_message and
 * ask_decisions, because a lead raises decisions from its team room.
 */
const isRoomTool = (tool: ToolDefinition): boolean =>
  tool.annotations.readOnlyHint === true ||
  tool.name === "send_message" ||
  tool.name === "ask_decisions";

/** A room run gets the team tools and only the reads, send_message and ask_decisions of the rest. */
const scopeToTeamRoom = (
  ports: McpPorts,
  tools: ToolDefinition[],
  teamRoom: boolean
): ToolDefinition[] =>
  teamRoom ? [...teamTools(ports), ...tools.filter(isRoomTool)] : tools;

/** The tools that manage routines and triggers; a read-only caller gets the read ones. */
const automationTools = (
  ports: McpPorts,
  readOnly: boolean
): ToolDefinition[] => {
  const tools = [...routineTools(ports), ...triggerTools(ports)];
  return readOnly
    ? tools.filter((tool) => tool.annotations.readOnlyHint === true)
    : tools;
};

/** The tool that raises decisions; a read-only caller never gets it. */
const decisionTools = (ports: McpPorts, readOnly: boolean): ToolDefinition[] =>
  readOnly ? [] : decisionsTools(ports);

/** The library tools a run with its own shell or its own synced copy leaves out. */
const SYNCED_LIBRARY_TOOLS = new Set([
  "library_list",
  "library_read",
  "library_write",
]);

/** Whether a run keeps `tool`, given its own shell and its synced library copy. */
const keepsFileTool = (
  tool: ToolDefinition,
  shell: boolean,
  libraryFiles: boolean
): boolean =>
  (shell || tool.name !== "bash") &&
  (libraryFiles || !SYNCED_LIBRARY_TOOLS.has(tool.name));

/** The tools that read and change skills, and request_upload that feeds import_skill; a read-only caller gets the read ones. */
const skillTools = (ports: McpPorts, readOnly: boolean): ToolDefinition[] =>
  readOnly
    ? skillReadTools(ports)
    : [
        ...skillReadTools(ports),
        ...skillWriteTools(ports),
        ...(ports.requestUpload ? uploadTools(ports.requestUpload) : []),
      ];

/** The computer, browser and takeover tools a run opted into. A read-only caller gets none. */
const deviceTools = (
  ports: McpPorts,
  {
    browser,
    computer,
    readOnly,
    takeover,
  }: Pick<ServerOptions, "browser" | "computer" | "takeover"> & {
    readOnly: boolean;
  }
): ToolDefinition[] =>
  readOnly
    ? []
    : [
        ...(computer && ports.computer ? computerTools(ports, computer) : []),
        ...(browser && ports.browser ? browserTools(ports) : []),
        ...(takeover ? takeoverTools() : []),
      ];

/** Every tool this server offers, bound to the ports it calls. */
export const agentumTools = (
  ports: McpPorts,
  {
    subagents,
    readOnly = false,
    mail = false,
    qa = false,
    computer,
    browser = false,
    admin,
    teamRoom = false,
    shell = true,
    libraryFiles = true,
    takeover = false,
  }: ServerOptions = {}
): readonly ToolDefinition[] => {
  const tools = [
    ...deviceTools(ports, { browser, computer, readOnly, takeover }),
    ...agentTools(ports),
    ...(subagents && !readOnly
      ? subagentTools(ports, subagents.start, subagents.message)
      : []),
    ...(readOnly ? [] : agentWriteTools(ports)),
    ...sessionTools(ports),
    ...memoryTools(ports).filter(
      (tool) => !readOnly || tool.annotations.readOnlyHint === true
    ),
    ...decisionTools(ports, readOnly),
    ...inboxTools(ports),
    // Offered once the app wires the port; a read-only caller keeps the read tools.
    ...(ports.artifacts
      ? artifactTools(
          ports.artifacts,
          ports.live,
          ports.deckCreation,
          ports.takeUpload
        ).filter((tool) => !readOnly || tool.annotations.readOnlyHint === true)
      : []),
    ...(ports.deck
      ? deckTools(ports.deck).filter(
          (tool) => !readOnly || tool.annotations.readOnlyHint === true
        )
      : []),
    ...(ports.live
      ? liveTools(ports.live).filter(
          (tool) => !readOnly || tool.annotations.readOnlyHint === true
        )
      : []),
    // V4.13 leaves read-only callers unspecified: new writes follow the skills convention.
    // Keep the existing bash availability unchanged.
    ...[...libraryTools(ports), ...wikiTools(ports)].filter(
      (tool) =>
        (!readOnly ||
          tool.name === "bash" ||
          tool.annotations.readOnlyHint === true) &&
        keepsFileTool(tool, shell, libraryFiles)
    ),
    ...automationTools(ports, readOnly),
    ...skillTools(ports, readOnly),
    ...(readOnly ? [] : slackTools(ports)),
    ...(mail && !readOnly && ports.mail ? mailTools(ports) : []),
    ...(qa && ports.qa
      ? qaTools(ports).filter(
          (tool) => !readOnly || tool.annotations.readOnlyHint === true
        )
      : []),
    ...(ports.admin ? agentManagementReadTools(ports.admin) : []),
    ...(admin && !readOnly && ports.admin
      ? [
          ...adminWriteTools(ports.admin).filter(
            (tool) =>
              admin !== "oauth-write" || tool.name !== "create_inbox_thread"
          ),
          ...agentManagementWriteTools(ports.admin),
        ]
      : []),
    ...(admin === "admin" && !readOnly && ports.admin
      ? adminSetupTools(ports.admin)
      : []),
  ];
  // A lead woken in its team room gets the team tools and only the reads, send_message and ask_decisions of the rest.
  return scopeToTeamRoom(ports, tools, teamRoom);
};

/** Ports for reading tool names: the names do not depend on them, so none is ever called. */
const unusedPort = (): Promise<never> =>
  Promise.reject(new Error("Only the tool names are read."));

/** Default tool names in registration order; mail, Q&A, computer, browser and takeover groups require opt-in. */
export const TOOL_NAMES = agentumTools({
  approveSkillVersion: unusedPort,
  artifacts: {
    create: unusedPort,
    list: unusedPort,
    promote: unusedPort,
    read: unusedPort,
    test: unusedPort,
    update: unusedPort,
  },
  assignSkill: unusedPort,
  cancelRun: unusedPort,
  commitSkill: unusedPort,
  createRoutine: unusedPort,
  createSkill: unusedPort,
  createTrigger: unusedPort,
  deck: { read: unusedPort, write: unusedPort },
  deckCreation: { create: unusedPort },
  deleteRoutine: unusedPort,
  deleteSkill: unusedPort,
  deleteTrigger: unusedPort,
  exportSkill: unusedPort,
  getRun: unusedPort,
  importSkill: unusedPort,
  inboxList: unusedPort,
  inboxPost: unusedPort,
  inboxRead: unusedPort,
  libraryBash: unusedPort,
  libraryList: unusedPort,
  libraryRead: unusedPort,
  libraryVersions: unusedPort,
  libraryWrite: unusedPort,
  listAgents: unusedPort,
  listRoutines: unusedPort,
  listSessions: unusedPort,
  listSkills: unusedPort,
  listTriggers: unusedPort,
  live: {
    comment: unusedPort,
    comments: unusedPort,
    create: unusedPort,
    edit: unusedPort,
    read: unusedPort,
  },
  pinSkill: unusedPort,
  readSession: unusedPort,
  rejectSkillVersion: unusedPort,
  revertSkill: unusedPort,
  searchSessions: unusedPort,
  sendMessage: unusedPort,
  setRoutineEnabled: unusedPort,
  setTriggerEnabled: unusedPort,
  skillDiff: unusedPort,
  skillLog: unusedPort,
  skillShow: unusedPort,
  slackDestinations: unusedPort,
  slackHistory: unusedPort,
  slackSearch: unusedPort,
  slackSend: unusedPort,
  unassignSkill: unusedPort,
  wikiRead: unusedPort,
  wikiSuggestEdit: unusedPort,
}).map((tool) => tool.name);

/**
 * A fresh MCP server. This package knows nothing about Workers, Hono or
 * Clerk; the web app owns HTTP and authentication, and passes the ports the
 * tools call.
 */
export const createAgentumMcpServer = (
  ports: McpPorts,
  options: ServerOptions = {}
): McpServer => {
  // The tool list never changes after the server starts, so do not advertise
  // list changes: a client then never opens a `subscriptions/listen` stream
  // that could not receive an event anyway.
  const server = new McpServer(
    { name: "agentum", title: "Agentum", version: packageJson.version },
    { capabilities: { tools: { listChanged: false } } }
  );
  registerTools(server, agentumTools(ports, options), options);
  return server;
};
