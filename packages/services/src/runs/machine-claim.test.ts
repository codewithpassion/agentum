import { beforeEach, expect, test } from "bun:test";
import { sqliteAtomic } from "@repo/db/atomic";
import {
  agentConnectors as agentConnectorRows,
  connectors as connectorRows,
} from "@repo/db/schema/connectors";
import { events as eventRows } from "@repo/db/schema/events";
import { inboxThreads as threadRows } from "@repo/db/schema/inbox";
import { agentLibraryAccess } from "@repo/db/schema/library";
import { machines } from "@repo/db/schema/machines";
import { runs as runRows } from "@repo/db/schema/runs";
import { sessions } from "@repo/db/schema/sessions";
import { slackApps } from "@repo/db/schema/slack";
import { teams as teamRows } from "@repo/db/schema/teams";
import { workspaces } from "@repo/db/schema/workspaces";
import { migrated } from "@repo/db/test-db";
import { eq } from "drizzle-orm";
import { ARTIFACT_INSTRUCTIONS, HANDOFF_NO_WAIT } from "../agent-prompt.ts";
import { createAgentsService } from "../agents.ts";
import { ForbiddenError } from "../authz.ts";
import { ServiceError } from "../errors.ts";
import { createEventsService } from "../events.ts";
import { memoryLibraryBlobs } from "../library/memory.ts";
import { createLibraryService, type LibraryService } from "../library.ts";
import { createMachineRuntime } from "../machines/runtime.ts";
import { noopRelay } from "../machines/types.ts";
import { serializeMemoryFile } from "../memory/codec.ts";
import { createRunsService, type RunsService } from "../runs.ts";
import { createSecretsService, type SecretsService } from "../secrets.ts";
import { SLACK_GUIDANCE } from "../slack/guidance.ts";
import type { Principal } from "../workspaces.ts";
import type { Clock } from "./types.ts";

const WORKSPACE = "w1";
const START = "2026-10-16T10:00:00.000Z";
const KEY = btoa(String.fromCharCode(...new Uint8Array(32).fill(7)));
const PLATFORM = "https://hm.example/";

const user: Principal = {
  kind: "user",
  userId: "u1",
  via: "session",
  workspaceId: WORKSPACE,
};
const machine = (machineId: string): Principal => ({
  kind: "machine",
  machineId,
  workspaceId: WORKSPACE,
});

let db: ReturnType<typeof migrated>;
let nowMs: number;
let runs: RunsService;
let secrets: SecretsService;
let agentId: string;
let otherAgentId: string;

const clock: Clock = {
  now: () => new Date(nowMs),
  sleep: () => Promise.resolve(),
};

const status = (runId: string) =>
  db.select().from(runRows).where(eq(runRows.id, runId)).get();

const start = async (agent: string, externalKey?: string) => {
  nowMs += 1000;
  return await runs.startRun(user, {
    agentId: agent,
    input: { text: "hi" },
    session: { externalKey, origin: "ui" },
  });
};

const addConnector = (id: string, name: string) => {
  db.insert(connectorRows)
    .values({
      authKind: "none",
      createdAt: START,
      createdBy: "u1",
      id,
      name,
      status: "ok",
      url: `https://${id}.example/mcp`,
      workspaceId: WORKSPACE,
    })
    .run();
};

const assign = (agent: string, connectorId: string, createdAt: string) => {
  db.insert(agentConnectorRows)
    .values({ agentId: agent, connectorId, createdAt, workspaceId: WORKSPACE })
    .run();
};

const installSlackApp = (agent: string) => {
  db.insert(slackApps)
    .values({
      agentId: agent,
      appId: "A0SLACK",
      botToken: null,
      botUserId: "U0BOT",
      createdAt: START,
      id: `app-${agent}`,
      signingSecret: "ciphertext",
      status: "installed",
      teamId: "T0TEAM",
      workspaceId: WORKSPACE,
    })
    .run();
};

const claim = (machineId: string, runId: string) =>
  runs.claimRunForMachine(machine(machineId), runId, {
    platformUrl: PLATFORM,
    teamRoomForDaemon: true,
  });

const rejection = async (promise: Promise<unknown>) => {
  try {
    await promise;
  } catch (error) {
    return error as Error & { code?: string };
  }
  throw new Error("Expected the call to reject");
};

beforeEach(async () => {
  db = migrated();
  nowMs = Date.parse(START);
  db.insert(workspaces)
    .values({
      clerkOrgId: "org_w1",
      createdAt: START,
      id: WORKSPACE,
      name: "w1",
      timezone: "UTC",
    })
    .run();
  for (const id of ["m1", "m2"]) {
    db.insert(machines)
      .values({
        capabilities: "{}",
        createdAt: START,
        credentialHash: id,
        enrolledBy: "u1",
        id,
        lastSeenAt: null,
        name: id,
        singleUser: false,
        status: "online",
        workspaceId: WORKSPACE,
      })
      .run();
  }
  const store = new Map<string, string>();
  const blobs = {
    get: (key: string) => Promise.resolve(store.get(key) ?? null),
    put: (key: string, body: string) => {
      store.set(key, body);
      return Promise.resolve();
    },
  };
  const events = createEventsService({ blobs, db });
  const agents = createAgentsService({ db, events });
  secrets = createSecretsService({
    atomic: sqliteAtomic(db),
    clock,
    db,
    events,
    secretsKey: KEY,
  });
  agentId = (
    await agents.create(user, {
      instructions: "Be brief.",
      machineId: "m1",
      model: "m",
      name: "Box",
      runtime: "machine",
    })
  ).id;
  otherAgentId = (
    await agents.create(user, {
      machineId: "m2",
      model: "m",
      name: "Other",
      runtime: "machine",
    })
  ).id;
  runs = createRunsService({
    adapters: [createMachineRuntime({ relay: noopRelay })],
    atomic: sqliteAtomic(db),
    blobs,
    clock,
    db,
    devFakeRuntime: false,
    gateways: [],
    runTokenKey: KEY,
    secrets,
  });
});

test("a claim returns the run, agent, session, token and platform entry", async () => {
  const started = await start(agentId);

  const claimed = await claim("m1", started.runId);

  expect(claimed.run).toEqual({
    agentId,
    id: started.runId,
    inputText: "hi",
    sessionId: started.sessionId,
    workspaceId: WORKSPACE,
  });
  expect(claimed.agent.name).toBe("Box");
  expect(claimed.instructions).toBe(`Be brief.\n\n${ARTIFACT_INSTRUCTIONS}`);
  expect(claimed.inputFileIds).toEqual([]);
  expect(claimed.session).toEqual({
    id: started.sessionId,
    runtimeMachineId: null,
    runtimeRef: null,
  });
  expect(claimed.runToken.startsWith("hm_run_")).toBe(true);
  expect(claimed.mcpServers.harbourmaster).toEqual({
    headers: { Authorization: `Bearer ${claimed.runToken}` },
    type: "http",
    url: "https://hm.example/mcp",
  });
  const row = status(started.runId);
  expect(row?.status).toBe("running");
  expect(row?.claimedBy).toBe("m1");
  expect(row?.leaseUntil).toBe(new Date(nowMs + 90_000).toISOString());
});

test("a lead's team-room run claim is marked teamRoom, and the same agent's ui run claim is not", async () => {
  db.insert(teamRows)
    .values({
      createdAt: START,
      id: "ops",
      leadAgentId: agentId,
      name: "ops",
      slug: "ops",
      workspaceId: WORKSPACE,
    })
    .run();
  db.insert(threadRows)
    .values({
      createdAt: START,
      createdBy: "u1",
      id: "t1",
      lastPostAt: START,
      teamId: "ops",
      title: "t1",
      workspaceId: WORKSPACE,
    })
    .run();
  const room = await start(agentId, "t1");
  db.update(sessions)
    .set({ origin: "inbox" })
    .where(eq(sessions.id, room.sessionId))
    .run();

  const roomClaim = await claim("m1", room.runId);
  expect(roomClaim.teamRoom).toBe(true);

  // A claim holds the agent's lane until the run ends, so end the room run first.
  db.update(runRows)
    .set({ status: "done" })
    .where(eq(runRows.id, room.runId))
    .run();
  const ui = await start(agentId);
  const uiClaim = await claim("m1", ui.runId);
  expect("teamRoom" in uiClaim).toBe(false);
});

test("a lead's team-room run is not claimed by a daemon without the team-room feature, and stays offered", async () => {
  db.insert(teamRows)
    .values({
      createdAt: START,
      id: "ops",
      leadAgentId: agentId,
      name: "ops",
      slug: "ops",
      workspaceId: WORKSPACE,
    })
    .run();
  db.insert(threadRows)
    .values({
      createdAt: START,
      createdBy: "u1",
      id: "t1",
      lastPostAt: START,
      teamId: "ops",
      title: "t1",
      workspaceId: WORKSPACE,
    })
    .run();
  const room = await start(agentId, "t1");
  db.update(sessions)
    .set({ origin: "inbox" })
    .where(eq(sessions.id, room.sessionId))
    .run();

  const error = await rejection(
    runs.claimRunForMachine(machine("m1"), room.runId, {
      platformUrl: PLATFORM,
    })
  );

  expect(error).toBeInstanceOf(ForbiddenError);
  expect(error.message).toContain("teamRoomRequired");
  expect(status(room.runId)?.status).not.toBe("running");
});

test("a claim adds a proxy entry for each connector the agent has", async () => {
  addConnector("c-github", "GitHub");
  addConnector("c-linear", "Linear");
  assign(agentId, "c-linear", "2026-10-16T10:00:01.000Z");
  assign(agentId, "c-github", "2026-10-16T10:00:02.000Z");
  const started = await start(agentId);

  const claimed = await claim("m1", started.runId);

  expect(Object.keys(claimed.mcpServers)).toEqual([
    "harbourmaster",
    "linear",
    "github",
  ]);
  const headers = { Authorization: `Bearer ${claimed.runToken}` };
  expect(claimed.mcpServers.linear).toEqual({
    headers,
    type: "http",
    url: "https://hm.example/api/proxy/c-linear",
  });
  expect(claimed.mcpServers.github).toEqual({
    headers,
    type: "http",
    url: "https://hm.example/api/proxy/c-github",
  });
});

test("a connector assigned to another agent is not in the claim", async () => {
  addConnector("c-mine", "Mine");
  addConnector("c-theirs", "Theirs");
  assign(agentId, "c-mine", START);
  assign(otherAgentId, "c-theirs", START);
  const started = await start(agentId);

  const claimed = await claim("m1", started.runId);

  expect(Object.keys(claimed.mcpServers)).toEqual(["harbourmaster", "mine"]);
});

test("a second claim of the same run conflicts", async () => {
  const started = await start(agentId);
  await claim("m1", started.runId);

  const error = await rejection(claim("m1", started.runId));

  expect(error.code).toBe("conflict");
});

test("two runs of one agent: the first claim wins and the second conflicts", async () => {
  const first = await start(agentId, "a");
  const second = await start(agentId, "b");

  const results = await Promise.allSettled([
    claim("m1", first.runId),
    claim("m1", second.runId),
  ]);

  expect(results.map((result) => result.status).sort()).toEqual([
    "fulfilled",
    "rejected",
  ]);
});

test("a newer run of a session waits for the older one", async () => {
  const older = await start(agentId, "s");
  const newer = await start(agentId, "s");

  const error = await rejection(claim("m1", newer.runId));

  expect(error.code).toBe("conflict");
  await claim("m1", older.runId);
});

test("a newer run in another session waits for the agent's older run", async () => {
  const older = await start(agentId, "s1");
  const newer = await start(agentId, "s2");

  const error = await rejection(claim("m1", newer.runId));

  expect(error.code).toBe("conflict");
  expect(status(newer.runId)?.status).toBe("offered");
  await claim("m1", older.runId);
});

test("a run of an agent on another machine is forbidden", async () => {
  const started = await start(otherAgentId);

  const error = await rejection(claim("m1", started.runId));

  expect(error.code).toBe("forbidden");
  expect(status(started.runId)?.status).toBe("offered");
});

test("a run with pending files cannot be claimed", async () => {
  const started = await start(agentId);
  db.update(runRows)
    .set({ pendingFiles: "[]" })
    .where(eq(runRows.id, started.runId))
    .run();

  const error = await rejection(claim("m1", started.runId));

  expect(error.code).toBe("conflict");
});

test("a heartbeat moves the lease and refuses a run that is not running", async () => {
  const started = await start(agentId);
  await claim("m1", started.runId);

  nowMs += 60_000;
  await runs.heartbeatRun(machine("m1"), started.runId);

  expect(status(started.runId)?.leaseUntil).toBe(
    new Date(nowMs + 90_000).toISOString()
  );
  await runs.completeRun(machine("m1"), started.runId, { status: "done" });
  const error = await rejection(
    runs.heartbeatRun(machine("m1"), started.runId)
  );
  expect(error.code).toBe("conflict");
});

test("only the machine that claimed a run may heartbeat it", async () => {
  const started = await start(agentId);
  await claim("m1", started.runId);

  const error = await rejection(
    runs.heartbeatRun(machine("m2"), started.runId)
  );

  expect(error.code).toBe("forbidden");
});

test("the claiming machine's aborted completion interrupts a running run", async () => {
  const started = await start(agentId);
  await claim("m1", started.runId);

  nowMs += 5000;
  await runs.completeRun(machine("m1"), started.runId, { status: "aborted" });

  const endedAt = new Date(nowMs).toISOString();
  expect(status(started.runId)).toMatchObject({
    error: "Aborted by the machine",
    finishedAt: endedAt,
    processEndedAt: endedAt,
    status: "interrupted",
  });
  const interrupted = db
    .select()
    .from(eventRows)
    .where(eq(eventRows.runId, started.runId))
    .all()
    .filter((event) => event.type === "run.interrupted");
  expect(interrupted).toHaveLength(1);

  const repeated = await rejection(
    runs.completeRun(machine("m1"), started.runId, { status: "aborted" })
  );
  expect(repeated.code).toBe("conflict");
});

test("another machine's aborted completion is forbidden and leaves the run running", async () => {
  const started = await start(agentId);
  await claim("m1", started.runId);

  const error = await rejection(
    runs.completeRun(machine("m2"), started.runId, { status: "aborted" })
  );

  expect(error.code).toBe("forbidden");
  expect(status(started.runId)).toMatchObject({
    processEndedAt: null,
    status: "running",
  });
});

const ENV_VALUE = "env-secret-value-0123";
const PROXY_VALUE = "proxy-secret-value-0123";

/** An env secret and a proxy secret, both granted to `agent`. */
const grantBoth = async (agent: string) => {
  const env = await secrets.create(
    { ...user, isAdmin: true },
    {
      mode: "env",
      name: "PLAIN_KEY",
      value: ENV_VALUE,
    }
  );
  const proxied = await secrets.create(
    { ...user, isAdmin: true },
    {
      mode: "proxy",
      name: "OPENAI_API_KEY",
      rules: [
        {
          header: "Authorization",
          host: "api.openai.com",
          template: "Bearer {value}",
        },
      ],
      value: PROXY_VALUE,
    }
  );
  await secrets.setGrants(user, agent, [env.id, proxied.id]);
};

test("a claim carries the agent's env secrets, the relay token and the relay guidance", async () => {
  await grantBoth(agentId);
  const started = await start(agentId);

  const claimed = await claim("m1", started.runId);

  expect(claimed.env).toEqual({
    AGENTUM_RELAY_TOKEN: claimed.runToken,
    PLAIN_KEY: ENV_VALUE,
  });
  expect(claimed.instructions.startsWith("Be brief.")).toBe(true);
  expect(claimed.instructions).toContain("PLAIN_KEY");
  expect(claimed.instructions).toContain(
    "https://hm.example/api/egress/api.openai.com/<path>"
  );
  expect(claimed.instructions).not.toContain(PROXY_VALUE);
  expect(claimed.instructions).not.toContain(ENV_VALUE);
  // The proxy secret itself never goes to the machine.
  expect(JSON.stringify(claimed)).not.toContain(PROXY_VALUE);
});

test("a claim announces the delivery with names and hosts only", async () => {
  await grantBoth(agentId);
  const started = await start(agentId);
  await claim("m1", started.runId);

  const delivered = db
    .select()
    .from(eventRows)
    .where(eq(eventRows.type, "secret.delivered"))
    .all();
  expect(delivered).toHaveLength(1);
  const text = JSON.stringify(delivered);
  expect(text).toContain("PLAIN_KEY");
  expect(text).toContain("api.openai.com");
  expect(text).not.toContain(ENV_VALUE);
  expect(text).not.toContain(PROXY_VALUE);
});

test("an agent with a proxy secret only gets the relay token, and one with no grant gets nothing", async () => {
  const proxied = await secrets.create(
    { ...user, isAdmin: true },
    {
      mode: "proxy",
      name: "OPENAI_API_KEY",
      rules: [
        { header: "x-api-key", host: "api.openai.com", template: "{value}" },
      ],
      value: PROXY_VALUE,
    }
  );
  await secrets.setGrants(user, agentId, [proxied.id]);

  const granted = await claim("m1", (await start(agentId)).runId);
  expect(Object.keys(granted.env ?? {})).toEqual(["AGENTUM_RELAY_TOKEN"]);

  const bare = await claim("m2", (await start(otherAgentId)).runId);
  expect(bare.env).toBeUndefined();
  expect(bare.instructions).toBe(ARTIFACT_INSTRUCTIONS);
  expect(
    db
      .select()
      .from(eventRows)
      .where(eq(eventRows.agentId, otherAgentId))
      .all()
      .some((event) => event.type === "secret.delivered")
  ).toBe(false);
});

test("a claim still succeeds when recording the delivery fails", async () => {
  await grantBoth(agentId);
  const failing = createRunsService({
    adapters: [createMachineRuntime({ relay: noopRelay })],
    atomic: sqliteAtomic(db),
    blobs: { get: () => Promise.resolve(null), put: () => Promise.resolve() },
    clock,
    db,
    devFakeRuntime: false,
    gateways: [],
    runTokenKey: KEY,
    secrets: {
      announceDelivery: () => Promise.reject(new Error("log down")),
      maskerFor: (workspaceId, agent) => secrets.maskerFor(workspaceId, agent),
      resolveForAgent: (workspaceId, agent) =>
        secrets.resolveForAgent(workspaceId, agent),
    },
  });
  const started = await start(agentId);
  const claimed = await failing.claimRunForMachine(
    machine("m1"),
    started.runId,
    { platformUrl: PLATFORM }
  );
  expect(claimed.env?.PLAIN_KEY).toBe(ENV_VALUE);
  expect(status(started.runId)?.status).toBe("running");
});

/**
 * A runs service whose claim lists the library, over a library service on the
 * test db. `claimLibrary` shapes the library the claim sees, for fakes.
 */
const runsWithLibrary = (
  claimLibrary: (
    library: LibraryService
  ) => Pick<LibraryService, "mkdir" | "pendingConflicts"> &
    Partial<Pick<LibraryService, "read">> = (library) => library
) => {
  const store = new Map<string, string>();
  const blobs = {
    get: (key: string) => Promise.resolve(store.get(key) ?? null),
    put: (key: string, body: string) => {
      store.set(key, body);
      return Promise.resolve();
    },
  };
  const library = createLibraryService({
    atomic: sqliteAtomic(db),
    blobs: memoryLibraryBlobs(),
    clock,
    db,
    events: createEventsService({ blobs, db }),
  });
  const service = createRunsService({
    adapters: [createMachineRuntime({ relay: noopRelay })],
    atomic: sqliteAtomic(db),
    blobs,
    clock,
    db,
    devFakeRuntime: false,
    gateways: [],
    library: claimLibrary(library),
    runTokenKey: KEY,
    secrets,
  });
  return { library, service };
};

const claimWith = async (service: RunsService, agent: string) => {
  const started = await start(agent);
  return await service.claimRunForMachine(machine("m1"), started.runId, {
    libraryForDaemon: true,
    platformUrl: PLATFORM,
  });
};

test("a claim without a library names no library paths", async () => {
  const started = await start(agentId);

  const claimed = await claim("m1", started.runId);

  expect(claimed.library).toBeUndefined();
});

test("a daemon that does not name the library feature gets a claim without library", async () => {
  const { library, service } = runsWithLibrary();
  await library.write(
    user,
    "agents/box/notes.md.conflict-r1",
    new TextEncoder().encode("x")
  );
  const started = await start(agentId);

  const claimed = await service.claimRunForMachine(
    machine("m1"),
    started.runId,
    { platformUrl: PLATFORM }
  );

  expect("library" in claimed).toBe(false);
});

test("a claim names the agent's folder and lists the conflict copies waiting in it", async () => {
  const { library, service } = runsWithLibrary();
  const bytes = new TextEncoder().encode("x");
  await library.write(user, "agents/box/notes.md", bytes);
  await library.write(user, "agents/box/notes.md.conflict-r1", bytes);
  await library.write(user, "agents/box/deep/a.txt.conflict-r2", bytes);
  await library.write(user, "agents/other/notes.md.conflict-r3", bytes);
  await library.write(user, "docs/b.md.conflict-r4", bytes);

  const claimed = await claimWith(service, agentId);

  expect(claimed.library).toEqual({
    conflicts: [
      "agents/box/deep/a.txt.conflict-r2",
      "agents/box/notes.md.conflict-r1",
    ],
    paths: ["agents/box", "wiki"],
  });
});

test("a claim uses grants and ignores legacy runtime paths", async () => {
  const { library, service } = runsWithLibrary();
  const configured = await createAgentsService({
    db,
    events: createEventsService({
      blobs: { get: () => Promise.resolve(null), put: () => Promise.resolve() },
      db,
    }),
  }).create(user, {
    machineId: "m1",
    model: "m",
    name: "Crate",
    runtime: "machine",
    runtimeConfig: { libraryPaths: ["docs", "agents/crate/inner"] },
  });
  await db.insert(agentLibraryAccess).values({
    agentId: configured.id,
    createdAt: clock.now().toISOString(),
    mode: "write",
    path: "docs",
    workspaceId: user.workspaceId,
  });
  const bytes = new TextEncoder().encode("x");
  await library.write(user, "docs/b.md.conflict-r4", bytes);
  await library.write(user, "elsewhere/c.md.conflict-r5", bytes);

  const claimed = await claimWith(service, configured.id);

  expect(claimed.library).toEqual({
    conflicts: ["docs/b.md.conflict-r4"],
    paths: ["agents/crate", "wiki", "docs"],
  });
});

test("a claim with no conflicts lists none", async () => {
  const { service } = runsWithLibrary();

  const claimed = await claimWith(service, agentId);

  expect(claimed.library).toEqual({
    conflicts: [],
    paths: ["agents/box", "wiki"],
  });
});

test("an agent with an installed Slack app gets the Slack line, and one without does not", async () => {
  installSlackApp(agentId);

  const withApp = await claim("m1", (await start(agentId)).runId);
  expect(withApp.instructions).toBe(
    `Be brief.\n\n${ARTIFACT_INSTRUCTIONS}\n\n${SLACK_GUIDANCE}`
  );

  const withoutApp = await claim("m2", (await start(otherAgentId)).runId);
  expect(withoutApp.instructions).toBe(ARTIFACT_INSTRUCTIONS);
});

test("machine claim composes voice and hands to before Slack guidance", async () => {
  const agents = createAgentsService({
    db,
    events: createEventsService({
      blobs: { get: () => Promise.resolve(null), put: () => Promise.resolve() },
      db,
    }),
  });
  await agents.update(user, agentId, {
    handsTo: [otherAgentId],
    soul: "Speak warmly.",
  });
  installSlackApp(agentId);
  const claimed = await claim("m1", (await start(agentId)).runId);
  expect(claimed.instructions).toBe(
    `Be brief.\n\n## Voice\nSpeak warmly.\n\nYou can hand work to: Other (use send_message). ${HANDOFF_NO_WAIT}\n\n${ARTIFACT_INSTRUCTIONS}\n\n${SLACK_GUIDANCE}`
  );
});

test("library-live claims carry modes, legacy claims keep paths only", async () => {
  const { service } = runsWithLibrary();
  await db.insert(agentLibraryAccess).values({
    agentId,
    createdAt: clock.now().toISOString(),
    mode: "read",
    path: "docs",
    workspaceId: user.workspaceId,
  });
  const started = await start(agentId);
  const claimed = await service.claimRunForMachine(
    machine("m1"),
    started.runId,
    { libraryLiveForDaemon: true, platformUrl: PLATFORM }
  );
  expect(claimed.library).toEqual({
    conflicts: [],
    paths: ["agents/box", "wiki", "docs"],
    roots: [
      { mode: "write", path: "agents/box" },
      { mode: "read", path: "wiki" },
      { mode: "read", path: "docs" },
    ],
    taskFolder: `agents/box/tasks/${started.runId}`,
  });

  const legacyStarted = await start(otherAgentId);
  const legacy = await service.claimRunForMachine(
    machine("m2"),
    legacyStarted.runId,
    { libraryForDaemon: true, platformUrl: PLATFORM }
  );
  expect(legacy.library).toBeDefined();
  expect(legacy.library).not.toHaveProperty("taskFolder");
  expect(legacy.library).not.toHaveProperty("roots");
});

test("an earlier artifact run cannot resume the newly selected agent's runtime session", async () => {
  const started = await start(agentId);
  db.update(sessions)
    .set({
      agentId: otherAgentId,
      origin: "artifact",
      runtimeMachineId: "m2",
      runtimeRef: "other-agent-runtime",
    })
    .where(eq(sessions.id, started.sessionId))
    .run();
  const claimed = await runs.claimRunForMachine(machine("m1"), started.runId, {
    currentApprovalsForDaemon: true,
    platformUrl: PLATFORM,
    requestsForDaemon: true,
  });
  expect(claimed.session).toEqual({
    id: started.sessionId,
    runtimeMachineId: null,
    runtimeRef: null,
  });
});

const makePeerRun = (runId: string) => {
  db.update(runRows)
    .set({ actorId: "conn-peer", actorKind: "peer" })
    .where(eq(runRows.id, runId))
    .run();
};

test("a peer run cannot be claimed by a daemon without current approvals, and stays offered", async () => {
  const started = await start(agentId);
  makePeerRun(started.runId);

  const error = await rejection(claim("m1", started.runId));

  expect(error).toBeInstanceOf(ForbiddenError);
  expect(status(started.runId)?.status).toBe("offered");
});

test("a peer run claimed by a daemon with current approvals carries currentApprovals", async () => {
  const started = await start(agentId);
  makePeerRun(started.runId);

  const claimed = await runs.claimRunForMachine(machine("m1"), started.runId, {
    currentApprovalsForDaemon: true,
    platformUrl: PLATFORM,
    requestsForDaemon: true,
  });

  expect(claimed.currentApprovals).toBe(true);
  expect(status(started.runId)?.status).toBe("running");
});

test("a run a peer's run handed work to cannot be claimed by a daemon without current approvals either", async () => {
  const parent = await start(agentId);
  makePeerRun(parent.runId);
  const child = await start(agentId);
  db.update(runRows)
    .set({ actorId: agentId, actorKind: "agent", parentRunId: parent.runId })
    .where(eq(runRows.id, child.runId))
    .run();

  const error = await rejection(claim("m1", child.runId));

  expect(error).toBeInstanceOf(ForbiddenError);
  expect(status(child.runId)?.status).toBe("offered");
});

/** A wake: a run a peer's answer started under the run that asked, its peer the connection that answered. */
const makeWake = async (caller: string) => {
  const wake = await start(agentId);
  db.update(runRows)
    .set({
      actorId: "conn-peer",
      actorKind: "peer",
      parentRunId: caller,
      requestId: `a2a-wake:${wake.runId}`,
    })
    .where(eq(runRows.id, wake.runId))
    .run();
  // The calling run has ended, so the wake is not queued behind it.
  db.update(runRows)
    .set({ status: "done" })
    .where(eq(runRows.id, caller))
    .run();
  return wake.runId;
};

test("a wake cannot be claimed by a daemon without current approvals, and stays offered", async () => {
  const caller = await start(agentId);
  const wakeId = await makeWake(caller.runId);

  const error = await rejection(claim("m1", wakeId));

  expect(error).toBeInstanceOf(ForbiddenError);
  expect(error.message).toContain("currentApprovalsRequired");
  expect(status(wakeId)?.status).toBe("offered");
});

test("a wake claimed by a daemon with current approvals carries currentApprovals", async () => {
  const caller = await start(agentId);
  const wakeId = await makeWake(caller.runId);

  const claimed = await runs.claimRunForMachine(machine("m1"), wakeId, {
    currentApprovalsForDaemon: true,
    platformUrl: PLATFORM,
    requestsForDaemon: true,
  });

  expect(claimed.currentApprovals).toBe(true);
  expect(status(wakeId)?.status).toBe("running");
});

test("an ordinary user run is claimed by a daemon without current approvals", async () => {
  const started = await start(agentId);

  const claimed = await claim("m1", started.runId);

  expect(claimed).not.toHaveProperty("currentApprovals");
  expect(status(started.runId)?.status).toBe("running");
});

test("the claim carries a subagent's override and can run it alongside its parent", async () => {
  const parent = await start(agentId);
  const child = await start(agentId);
  db.update(runRows)
    .set({ model: "haiku", parentRunId: parent.runId, subagentLevel: 1 })
    .where(eq(runRows.id, child.runId))
    .run();
  const claimedParent = await claim("m1", parent.runId);
  const claimedChild = await claim("m1", child.runId);
  expect(claimedParent.agent.model).toBe("m");
  expect(claimedChild.agent.model).toBe("haiku");
  expect(claimedChild.session.id).not.toBe(claimedParent.session.id);
  expect(status(parent.runId)?.status).toBe("running");
  expect(status(child.runId)?.status).toBe("running");
});

test("a claim carries the agent's thinking level and context budget in its runtime config", async () => {
  const configured = await createAgentsService({
    db,
    events: createEventsService({
      blobs: { get: () => Promise.resolve(null), put: () => Promise.resolve() },
      db,
    }),
  }).create(user, {
    machineId: "m1",
    model: "m",
    name: "Tuned",
    runtime: "machine",
    runtimeConfig: { contextBudget: "large", effort: "low" },
  });

  const claimed = await claim("m1", (await start(configured.id)).runId);

  expect(claimed.agent.runtimeConfig).toEqual({
    browserNewDestinations: true,
    contextBudget: "large",
    effort: "low",
  });
});

test("a claim of an agent with no setting has neither in its runtime config", async () => {
  const claimed = await claim("m1", (await start(agentId)).runId);

  expect(claimed.agent.runtimeConfig).not.toHaveProperty("effort");
  expect(claimed.agent.runtimeConfig).not.toHaveProperty("contextBudget");
});

test("a subagent's claim keeps its own settings and carries neither of the agent's", async () => {
  const configured = await createAgentsService({
    db,
    events: createEventsService({
      blobs: { get: () => Promise.resolve(null), put: () => Promise.resolve() },
      db,
    }),
  }).create(user, {
    machineId: "m1",
    model: "m",
    name: "Lead",
    runtime: "machine",
    runtimeConfig: { contextBudget: "large", effort: "high", maxTurns: 20 },
  });
  const parent = await start(configured.id);
  const child = await start(configured.id);
  db.update(runRows)
    .set({ parentRunId: parent.runId, subagentLevel: 1 })
    .where(eq(runRows.id, child.runId))
    .run();

  const claimedParent = await claim("m1", parent.runId);
  const claimedChild = await claim("m1", child.runId);

  expect(claimedParent.agent.runtimeConfig).toEqual({
    browserNewDestinations: true,
    contextBudget: "large",
    effort: "high",
    maxTurns: 20,
  });
  expect(claimedChild.agent.runtimeConfig).toEqual({
    browserNewDestinations: true,
    maxTurns: 20,
  });
});

/** A memory file as the library holds it: one note, written by a person. */
const memoryFile = (
  path: string,
  text: string,
  userScope: string | null
): string =>
  serializeMemoryFile(path, [
    {
      date: "2026-11-02",
      id: "01HZ7KQ3M8V2X4R6T9B1C50001",
      kind: "people",
      source: null,
      text,
      userScope,
      writtenBy: "person",
    },
  ]);

/** A library read that serves the given files and reports every other path as not found. */
const fileLibrary = (
  files: Record<string, string>
): Pick<LibraryService, "read"> => ({
  read: (_principal, path) => {
    const text = files[path];
    if (text === undefined) {
      return Promise.reject(
        new ServiceError("not_found", `No file at ${path}`)
      );
    }
    const bytes = new TextEncoder().encode(text);
    return Promise.resolve({
      bytes,
      entry: {
        etag: null,
        kind: "file",
        mtime: START,
        path,
        size: bytes.length,
        updatedBy: { id: "agent", kind: "agent" },
      },
    });
  },
});

test("a claim with a library read puts the agent's memory after its own instructions", async () => {
  const { service } = runsWithLibrary((library) => ({
    ...library,
    ...fileLibrary({
      "agents/box/memory/people.md": memoryFile(
        "people.md",
        "Dom takes calls at 9am",
        null
      ),
    }),
  }));

  const claimed = await claimWith(service, agentId);

  expect(claimed.instructions).toContain("## Memory");
  expect(claimed.instructions).toContain("Dom takes calls at 9am");
  expect(claimed.instructions.indexOf("Be brief.")).toBeLessThan(
    claimed.instructions.indexOf("## Memory")
  );
});

test("a private note shows when the run acts for the person it belongs to", async () => {
  const { service } = runsWithLibrary((library) => ({
    ...library,
    ...fileLibrary({
      "agents/box/memory/private/user_dom.md": memoryFile(
        "private/user_dom.md",
        "Dom wants short replies",
        "user_dom"
      ),
    }),
  }));
  const started = await service.startRun(
    { ...user, userId: "user_dom" },
    {
      agentId,
      input: { text: "hi" },
      session: { origin: "ui" },
    }
  );

  const claimed = await service.claimRunForMachine(
    machine("m1"),
    started.runId,
    { platformUrl: PLATFORM }
  );

  expect(claimed.instructions).toContain("Dom wants short replies");
});

test("a private note stays out of a run for another person", async () => {
  const { service } = runsWithLibrary((library) => ({
    ...library,
    ...fileLibrary({
      "agents/box/memory/people.md": memoryFile(
        "people.md",
        "Everyone sees this",
        null
      ),
      "agents/box/memory/private/user_dom.md": memoryFile(
        "private/user_dom.md",
        "Dom wants short replies",
        "user_dom"
      ),
    }),
  }));

  const claimed = await claimWith(service, agentId);

  expect(claimed.instructions).toContain("Everyone sees this");
  expect(claimed.instructions).not.toContain("Dom wants short replies");
});

test("a claim whose library has no read shows no memory section", async () => {
  const { library, service } = runsWithLibrary(
    ({ mkdir, pendingConflicts }) => ({ mkdir, pendingConflicts })
  );
  await library.write(
    user,
    "agents/box/memory/people.md",
    new TextEncoder().encode(
      memoryFile("people.md", "Dom takes calls at 9am", null)
    )
  );

  const claimed = await claimWith(service, agentId);

  expect(claimed.instructions).toBe(`Be brief.\n\n${ARTIFACT_INSTRUCTIONS}`);
});
