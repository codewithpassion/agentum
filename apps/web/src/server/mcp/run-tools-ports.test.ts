import { beforeEach, expect, test } from "bun:test";
import { sqliteAtomic } from "@repo/db/atomic";
import { agents } from "@repo/db/schema/agents";
import { machines } from "@repo/db/schema/machines";
import { runs } from "@repo/db/schema/runs";
import { migrated } from "@repo/db/test-db";
import { createAgentumMcpServer } from "@repo/mcp/server";
import { connectClient } from "@repo/mcp/testing";
import type { BrowserRunHost } from "@repo/services/browser/ports";
import { memoryFileBlobs } from "@repo/services/files/memory";
import { noopRelay } from "@repo/services/machines/types";
import { systemClock } from "@repo/services/runs/types";
import type { Principal } from "@repo/services/workspaces";
import { eq, sql } from "drizzle-orm";
import { type Composed, composeWith } from "../compose.ts";
import {
  createMcpPorts,
  resolveRunBrowser,
  resolveRunComputer,
  resolveRunFiles,
  resolveRunTakeover,
} from "./ports.ts";

const PAGE_URL = "https://example.com/";
const MACHINE_ID = "machine_1";

let composed: Composed;
let db: Composed["db"];
let workspaceId: string;
let userPrincipal: Principal;
let navigations: string[];
let relayCalls: string[];

const browserRun: BrowserRunHost = {
  capabilities: () =>
    Promise.resolve({
      enforcement: "enforced",
      operations: [],
      popupsAttached: true,
      recording: "idle",
      restore: "fresh",
      takeover: true,
    }),
  claim: () => Promise.resolve({ ok: true }),
  claimant: () => Promise.resolve(null),
  end: () => Promise.resolve(),
  execute: (_scope, _policy, command) => {
    if (command.tool === "browser_navigate") {
      navigations.push(command.input.url);
    }
    return Promise.resolve({
      newOrigins: [],
      outcome: {
        documentId: "doc1",
        ok: true,
        origin: new URL(PAGE_URL).origin,
        summary: "Example Domain",
        tabId: "tab1",
      },
    });
  },
  handBack: () => Promise.resolve({ claimant: null }),
  liveView: () =>
    Promise.resolve({ code: "denied", message: "No.", ok: false }),
  open: () => Promise.resolve({ resumed: false }),
  release: () => Promise.resolve(),
  save: () => Promise.resolve({ reason: "unchanged", saved: false }),
};

beforeEach(async () => {
  navigations = [];
  relayCalls = [];
  const database = migrated(["org_a"]);
  db = database;
  const store = new Map<string, string>();
  composed = composeWith({
    db: database,
    infra: {
      atomic: sqliteAtomic(database),
      blobs: {
        get: (key) => Promise.resolve(store.get(key) ?? null),
        put: (key, body) => {
          store.set(key, body);
          return Promise.resolve();
        },
      },
      browserHosts: { browser_run: browserRun },
      clock: { now: () => new Date(), sleep: systemClock.sleep },
      devFakeRuntime: true,
      fileBlobs: memoryFileBlobs(),
      relay: {
        ...noopRelay,
        computerExec: (machineId) => {
          relayCalls.push(machineId);
          return Promise.resolve({
            ok: true,
            resultJson: JSON.stringify({
              bytes_total: 3,
              duration_ms: 4,
              exit_code: 0,
              stderr: "",
              stdout: "hi\n",
              truncated: false,
            }),
          });
        },
        computerStatus: () =>
          Promise.resolve({
            ...{
              capabilities: null,
              connected: true,
              control: null,
              hostname: "box",
              inFlightExec: 0,
              lastSeenAt: null,
              queued: 0,
              version: "1",
            },
            workdir: "/work",
          }),
      },
    },
  });
  const workspace = await composed.services.workspaces.forOrg({
    clerkOrgId: "org_a",
  });
  if (!workspace) {
    throw new Error("the test organisation is not allowed");
  }
  workspaceId = workspace.id;
  userPrincipal = {
    kind: "user",
    userId: "user_1",
    via: "session",
    workspaceId,
  };
});

const runAs = async (attachComputer: boolean): Promise<Principal> => {
  const agent = await composed.services.agents.create(userPrincipal, {
    model: "fake",
    name: "Agent",
    runtime: "fake",
  });
  if (attachComputer) {
    db.insert(machines)
      .values({
        capabilities: "{}",
        computerCapabilities: JSON.stringify({ desktop: true }),
        computerStatus: "online",
        createdAt: new Date().toISOString(),
        credentialHash: "computer-only:x",
        enrolledBy: "user_1",
        id: MACHINE_ID,
        name: "Box",
        singleUser: false,
        status: "offline",
        workspaceId,
      })
      .run();
    db.update(agents)
      .set({ computerMachineId: MACHINE_ID })
      .where(eq(agents.id, agent.id))
      .run();
  }
  const { runId } = await composed.services.runs.startRun(userPrincipal, {
    agentId: agent.id,
    input: { text: "x" },
    session: { origin: "mcp" },
  });
  // This file tests the tool wiring, not the new-destination rule.
  db.update(agents)
    .set({
      runtimeConfig: sql`json_set(${agents.runtimeConfig}, '$.browserNewDestinations', json('false'))`,
    })
    .where(eq(agents.id, agent.id))
    .run();
  // The fake runtime finishes at once; the browser serves only a live run.
  db.update(runs).set({ status: "running" }).where(eq(runs.id, runId)).run();
  return { agentId: agent.id, kind: "run", runId, workspaceId };
};

/** An MCP session the way `/mcp` builds one for `principal`. */
const connect = async (principal: Principal) => {
  const computer = await resolveRunComputer(composed.services, principal);
  const ports = createMcpPorts({
    computerMachineId: computer?.machineId,
    principal,
    relay: composed.relay,
    services: composed.services,
  });
  const server = createAgentumMcpServer(ports, {
    browser: await resolveRunBrowser(composed.services, principal),
    computer: computer ? { desktop: computer.desktop } : undefined,
  });
  const { client, close } = await connectClient(server);
  return {
    call: (name: string, args: Record<string, unknown>) =>
      client.callTool({ arguments: args, name }),
    close,
    listToolNames: async () =>
      (await client.listTools()).tools.map((tool) => tool.name),
  };
};

test("a run with no computer gets the browser tools and no computer tools", async () => {
  const session = await connect(await runAs(false));
  const names = await session.listToolNames();
  expect(names).toContain("browser_navigate");
  expect(names).toContain("browser_snapshot");
  expect(names).not.toContain("computer_exec");
  expect(names).not.toContain("desktop_input");
  const result = await session.call("browser_navigate", { url: PAGE_URL });
  expect(result.isError).toBeFalsy();
  expect(navigations).toEqual([PAGE_URL]);
  await session.close();
});

test("a run whose agent has a computer gets the computer tools, desktop included", async () => {
  const principal = await runAs(true);
  expect(await resolveRunComputer(composed.services, principal)).toEqual({
    agentDesktop: false,
    desktop: true,
    machineId: MACHINE_ID,
  });
  const session = await connect(principal);
  const names = await session.listToolNames();
  expect(names).toContain("computer_exec");
  expect(names).toContain("desktop_input");
  const result = await session.call("computer_exec", { command: "echo hi" });
  expect(result.isError).toBeFalsy();
  expect(JSON.stringify(result.structuredContent)).toContain("hi");
  expect(relayCalls).toEqual([MACHINE_ID]);
  await session.close();
});

test("a revoked computer is no computer", async () => {
  const principal = await runAs(true);
  db.update(machines)
    .set({ status: "revoked" })
    .where(eq(machines.id, MACHINE_ID))
    .run();
  expect(await resolveRunComputer(composed.services, principal)).toBeNull();
});

test("a person gets neither the browser nor the computer tools", async () => {
  expect(await resolveRunComputer(composed.services, userPrincipal)).toBeNull();
  const session = await connect(userPrincipal);
  const names = await session.listToolNames();
  expect(names.some((name) => name.startsWith("browser_"))).toBe(false);
  expect(names).not.toContain("computer_exec");
  await session.close();
});

test("a run whose agent has the browser unplugged gets no browser tools", async () => {
  const principal = await runAs(false);
  if (principal.kind !== "run") {
    throw new Error("expected a run principal");
  }
  await composed.services.browserSettings.update(userPrincipal, {
    agentId: principal.agentId,
    enabled: false,
  });
  expect(await resolveRunBrowser(composed.services, principal)).toBe(false);
  const session = await connect(principal);
  const names = await session.listToolNames();
  expect(names.some((name) => name.startsWith("browser_"))).toBe(false);
  await session.close();
});

test("a run keeps the browser when runtimeConfig does not mention it", async () => {
  const principal = await runAs(false);
  expect(await resolveRunBrowser(composed.services, principal)).toBe(true);
  expect(await resolveRunBrowser(composed.services, userPrincipal)).toBe(false);
});

/** A run of an agent moved to `runtime` with `runtimeConfig`, written straight to its row. */
const runOn = async (
  runtime: "cloud" | "machine" | "managed",
  runtimeConfig: Record<string, unknown> = {},
  dryRun = false
): Promise<Principal> => {
  const principal = await runAs(false);
  if (principal.kind !== "run") {
    throw new Error("runAs gives a run");
  }
  db.update(agents)
    .set({ runtime, runtimeConfig: JSON.stringify(runtimeConfig) })
    .where(eq(agents.id, principal.agentId))
    .run();
  return dryRun ? { ...principal, dryRun: true } : principal;
};

const ALL_FILE_TOOLS = [
  "bash",
  "library_list",
  "library_read",
  "library_write",
];
const LIBRARY_FILE_TOOLS = ["library_list", "library_read", "library_write"];

/** The overlapping file tools `/mcp` lists for `principal`, with or without the runner's synced header. */
const fileToolsOf = async (principal: Principal, synced: boolean) => {
  const files = await resolveRunFiles(composed.services, principal, synced);
  const ports = createMcpPorts({ principal, services: composed.services });
  const { client, close } = await connectClient(
    createAgentumMcpServer(ports, files)
  );
  const names = (await client.listTools()).tools.map((tool) => tool.name);
  await close();
  return ALL_FILE_TOOLS.filter((name) => names.includes(name));
};

test("an isolate run keeps MCP bash and the library tools, with or without the header", async () => {
  const principal = await runOn("cloud");
  expect(await fileToolsOf(principal, false)).toEqual(ALL_FILE_TOOLS);
  expect(await fileToolsOf(principal, true)).toEqual(ALL_FILE_TOOLS);
});

test("a managed run has its own shell, so it loses MCP bash and keeps the library tools", async () => {
  const principal = await runOn("managed");
  expect(await fileToolsOf(principal, false)).toEqual(LIBRARY_FILE_TOOLS);
  expect(await fileToolsOf(principal, true)).toEqual(LIBRARY_FILE_TOOLS);
});

test("a Linux VM run loses MCP bash, and the library tools once its runner says the library is synced", async () => {
  const principal = await runOn("cloud", { environment: "linux-vm" });
  expect(await fileToolsOf(principal, false)).toEqual(LIBRARY_FILE_TOOLS);
  expect(await fileToolsOf(principal, true)).toEqual([]);
});

test("a dry run of a Linux VM agent runs in the isolate and keeps every file tool", async () => {
  const principal = await runOn("cloud", { environment: "linux-vm" }, true);
  expect(await fileToolsOf(principal, true)).toEqual(ALL_FILE_TOOLS);
});

test("a machine run loses MCP bash, and the library tools once its client says the library syncs live", async () => {
  const principal = await runOn("machine");
  expect(await fileToolsOf(principal, false)).toEqual(LIBRARY_FILE_TOOLS);
  expect(await fileToolsOf(principal, true)).toEqual([]);
});

test("a person's key keeps every file tool, even with the header", async () => {
  expect(await fileToolsOf(userPrincipal, true)).toEqual(ALL_FILE_TOOLS);
});

/** Whether `/mcp` lists `request_human_takeover` for `principal`, and what a call of it answers. */
const takeoverOf = async (principal: Principal) => {
  const takeover = await resolveRunTakeover(composed.services, principal);
  const ports = createMcpPorts({ principal, services: composed.services });
  const { client, close } = await connectClient(
    createAgentumMcpServer(ports, { takeover })
  );
  try {
    const listed = (await client.listTools()).tools.some(
      (tool) => tool.name === "request_human_takeover"
    );
    return { listed, takeover };
  } finally {
    await close();
  }
};

/** Moves the run's agent to `runtime` with `runtimeConfig`, written straight to its row. */
const moveAgent = (
  principal: Principal,
  runtime: "cloud" | "machine" | "managed",
  runtimeConfig: Record<string, unknown> = {}
) => {
  if (principal.kind !== "run") {
    throw new Error("expected a run principal");
  }
  db.update(agents)
    .set({ runtime, runtimeConfig: JSON.stringify(runtimeConfig) })
    .where(eq(agents.id, principal.agentId))
    .run();
};

test("a machine run whose browser allows takeover lists request_human_takeover", async () => {
  const principal = await runOn("machine");
  expect(await takeoverOf(principal)).toEqual({ listed: true, takeover: true });
  moveAgent(principal, "machine", { browserLocation: "machine" });
  expect(await takeoverOf(principal)).toEqual({ listed: true, takeover: true });
});

test("no takeover tool on /mcp for a VM browser, an unplugged browser, other runtimes or a person", async () => {
  const principal = await runOn("machine");
  const cases: ["cloud" | "machine" | "managed", Record<string, unknown>][] = [
    ["machine", { browserLocation: "vm" }],
    ["machine", { browser: false }],
    ["cloud", {}],
    ["managed", {}],
  ];
  for (const [runtime, runtimeConfig] of cases) {
    moveAgent(principal, runtime, runtimeConfig);
    // biome-ignore lint/performance/noAwaitInLoops: one MCP session at a time
    expect(await takeoverOf(principal)).toEqual({
      listed: false,
      takeover: false,
    });
  }
  expect(await takeoverOf(userPrincipal)).toEqual({
    listed: false,
    takeover: false,
  });
});
