import { beforeEach, expect, test } from "bun:test";
import { sqliteAtomic } from "@repo/db/atomic";
import { agents } from "@repo/db/schema/agents";
import { machines } from "@repo/db/schema/machines";
import {
  managedSessions,
  workspaceAnthropicKeys,
} from "@repo/db/schema/managed";
import { runs } from "@repo/db/schema/runs";
import { sessions } from "@repo/db/schema/sessions";
import { workspaces } from "@repo/db/schema/workspaces";
import { migrated } from "@repo/db/test-db";
import { eq } from "drizzle-orm";
import { createAgentsService, type RuntimeConfig } from "./agents.ts";
import { ForbiddenError } from "./authz.ts";
import { cloudRunnerName } from "./cloud/runner-name.ts";
import { createEventsService } from "./events.ts";
import type { Principal } from "./workspaces.ts";

const WORKSPACE = "w1";
const NOW = "2026-01-01T00:00:00.000Z";
const OWNER = "u1";
const user: Principal = {
  kind: "user",
  userId: OWNER,
  via: "session",
  workspaceId: WORKSPACE,
};

let db: ReturnType<typeof migrated>;
let service: ReturnType<typeof createAgentsService>;
let events: ReturnType<typeof createEventsService>;
let dropped: string[];

const insertMachine = (id: string, credentialHash = `hash-${id}`) =>
  db
    .insert(machines)
    .values({
      capabilities: "{}",
      createdAt: NOW,
      credentialHash,
      enrolledBy: OWNER,
      id,
      name: id,
      singleUser: false,
      status: "online",
      workspaceId: WORKSPACE,
    })
    .run();

const insertKey = () =>
  db
    .insert(workspaceAnthropicKeys)
    .values({
      apiKeyEnc: "enc",
      createdAt: NOW,
      keyHint: "ANTH",
      setBy: OWNER,
      updatedAt: NOW,
      workspaceId: WORKSPACE,
    })
    .run();

const insertSession = (agentId: string, id = "ses1") =>
  db
    .insert(sessions)
    .values({
      actorId: OWNER,
      actorKind: "user",
      agentId,
      createdAt: NOW,
      id,
      origin: "ui",
      runtimeMachineId: null,
      runtimeRef: "claude-session-1",
      workspaceId: WORKSPACE,
    })
    .run();

const insertRun = (agentId: string, status: "done" | "waiting", id = "run1") =>
  db
    .insert(runs)
    .values({
      actorId: OWNER,
      actorKind: "user",
      agentId,
      createdAt: NOW,
      id,
      inputText: "",
      sessionId: "ses1",
      status,
      workspaceId: WORKSPACE,
    })
    .run();

const insertManagedSession = (sessionId = "ses1") =>
  db
    .insert(managedSessions)
    .values({
      agentFingerprint: "fp",
      anthropicSessionId: "sesn_1",
      createdAt: NOW,
      sessionId,
      tokenIssuedAt: 1,
      vaultId: "vlt_1",
      workspaceId: WORKSPACE,
    })
    .run();

const sessionRow = () =>
  db.select().from(sessions).where(eq(sessions.id, "ses1")).get();

beforeEach(() => {
  db = migrated();
  dropped = [];
  db.insert(workspaces)
    .values({
      clerkOrgId: "org_w1",
      createdAt: NOW,
      id: WORKSPACE,
      name: WORKSPACE,
      timezone: "UTC",
    })
    .run();
  const store = new Map<string, string>();
  events = createEventsService({
    blobs: {
      get: (key) => Promise.resolve(store.get(key) ?? null),
      put: (key, body) => {
        store.set(key, body);
        return Promise.resolve();
      },
    },
    db,
  });
  service = createAgentsService({
    atomic: sqliteAtomic(db),
    db,
    dropVaults: (_workspaceId, vaultIds) => {
      dropped.push(...vaultIds);
      return Promise.resolve();
    },
    events,
  });
});

const createCloud = (runtimeConfig = {}) =>
  service.create(user, {
    model: "claude-sonnet-5-5",
    name: "Digest",
    runtime: "cloud",
    runtimeConfig,
  });

test("cloud to managed keeps the model, drops cloud-only keys and clears the runtime ref", async () => {
  insertKey();
  const agent = await createCloud({
    environment: "isolate",
    networkAccess: true,
  });
  insertSession(agent.id);
  const moved = await service.changeRuntime(user, agent.id, {
    runtime: "managed",
  });
  expect(moved).toMatchObject({ machineId: null, runtime: "managed" });
  expect(moved.runtimeConfig).toEqual({ browserNewDestinations: true });
  expect(sessionRow()).toMatchObject({
    runtimeMachineId: null,
    runtimeRef: null,
  });
  const [event] = await events.query(user, WORKSPACE, {
    agentId: agent.id,
    types: ["agent.updated"],
  });
  expect(event?.payload).toMatchObject({
    changed: ["runtime"],
    from: "cloud",
    to: "managed",
  });
});

test("managed back to cloud closes its sessions and drops their vaults", async () => {
  insertKey();
  const agent = await createCloud();
  await service.changeRuntime(user, agent.id, { runtime: "managed" });
  insertSession(agent.id);
  insertManagedSession();
  const moved = await service.changeRuntime(user, agent.id, {
    runtime: "cloud",
  });
  expect(moved.runtime).toBe("cloud");
  const [managed] = db.select().from(managedSessions).all();
  expect(managed?.closedAt).not.toBeNull();
  expect(dropped).toEqual(["vlt_1"]);
});

test("moving to a machine sets the machine, clears the runtime ref and detaches the computer", async () => {
  insertMachine("m-host");
  insertMachine("m-comp");
  const agent = await createCloud();
  insertSession(agent.id);
  db.update(agents)
    .set({ computerMachineId: "m-comp" })
    .where(eq(agents.id, agent.id))
    .run();
  const moved = await service.changeRuntime(user, agent.id, {
    machineId: "m-host",
    model: "claude-haiku-5-5",
    runtime: "machine",
  });
  expect(moved).toMatchObject({
    computerMachineId: null,
    machineId: "m-host",
    model: "claude-haiku-5-5",
    runtime: "machine",
  });
  expect(sessionRow()?.runtimeRef).toBeNull();
});

test("machine to cloud clears the machine", async () => {
  insertMachine("m-host");
  const agent = await service.create(user, {
    machineId: "m-host",
    model: "claude-sonnet-5-5",
    name: "Box",
    runtime: "machine",
  });
  const moved = await service.changeRuntime(user, agent.id, {
    runtime: "cloud",
  });
  expect(moved).toMatchObject({ machineId: null, runtime: "cloud" });
});

test("machine to managed drops the machine and the turn limit managed cannot take", async () => {
  insertMachine("m-host");
  insertKey();
  const agent = await service.create(user, {
    machineId: "m-host",
    model: "claude-sonnet-5-5",
    name: "Box",
    runtime: "machine",
    runtimeConfig: { maxTurns: 10 },
  });
  const moved = await service.changeRuntime(user, agent.id, {
    runtime: "managed",
  });
  expect(moved).toMatchObject({ machineId: null, runtime: "managed" });
  expect(moved.runtimeConfig).toEqual({ browserNewDestinations: true });
});

test("a live run blocks the move and the refusal names it", async () => {
  insertKey();
  const agent = await createCloud();
  insertSession(agent.id);
  insertRun(agent.id, "waiting", "run-live");
  await expect(
    service.changeRuntime(user, agent.id, { runtime: "managed" })
  ).rejects.toMatchObject({
    code: "conflict",
    message: expect.stringContaining("run-live"),
  });
  expect((await service.get(user, agent.id)).runtime).toBe("cloud");
  expect(sessionRow()?.runtimeRef).toBe("claude-session-1");
});

test("several live runs block the move and the refusal counts them", async () => {
  insertKey();
  const agent = await createCloud();
  insertSession(agent.id);
  insertRun(agent.id, "waiting", "run-a");
  insertRun(agent.id, "waiting", "run-b");
  await expect(
    service.changeRuntime(user, agent.id, { runtime: "managed" })
  ).rejects.toMatchObject({
    code: "conflict",
    message: expect.stringContaining("2 runs are live"),
  });
});

test("a finished run does not block the move", async () => {
  insertKey();
  const agent = await createCloud();
  insertSession(agent.id);
  insertRun(agent.id, "done");
  expect(
    (await service.changeRuntime(user, agent.id, { runtime: "managed" }))
      .runtime
  ).toBe("managed");
});

test("managed needs the Anthropic key", async () => {
  const agent = await createCloud();
  await expect(
    service.changeRuntime(user, agent.id, { runtime: "managed" })
  ).rejects.toMatchObject({
    code: "invalid",
    message: expect.stringContaining("Anthropic API key"),
  });
});

test("managed and machine need an Anthropic model", async () => {
  insertKey();
  const agent = await service.create(user, {
    model: "openrouter:z-ai/glm-5.3",
    name: "Other",
    runtime: "cloud",
  });
  await expect(
    service.changeRuntime(user, agent.id, { runtime: "managed" })
  ).rejects.toMatchObject({ code: "invalid" });
  expect(
    (
      await service.changeRuntime(user, agent.id, {
        model: "claude-sonnet-5-5",
        runtime: "managed",
      })
    ).model
  ).toBe("claude-sonnet-5-5");
});

test("machine needs a machine in the workspace with the agent_host role", async () => {
  insertMachine("m-comp", "computer-only:abc");
  const agent = await createCloud();
  await expect(
    service.changeRuntime(user, agent.id, { runtime: "machine" })
  ).rejects.toMatchObject({ code: "invalid" });
  await expect(
    service.changeRuntime(user, agent.id, {
      machineId: "missing",
      runtime: "machine",
    })
  ).rejects.toMatchObject({ code: "invalid" });
  await expect(
    service.changeRuntime(user, agent.id, {
      machineId: "m-comp",
      runtime: "machine",
    })
  ).rejects.toMatchObject({ code: "invalid" });
  expect((await service.get(user, agent.id)).runtime).toBe("cloud");
});

test("only a machine target takes a machineId", async () => {
  insertMachine("m-host");
  const agent = await createCloud();
  await expect(
    service.changeRuntime(user, agent.id, {
      machineId: "m-host",
      runtime: "managed",
    })
  ).rejects.toMatchObject({ code: "invalid" });
});

test("moving to the runtime the agent already has is refused", async () => {
  const agent = await createCloud();
  await expect(
    service.changeRuntime(user, agent.id, { runtime: "cloud" })
  ).rejects.toMatchObject({ code: "invalid" });
});

test("only the owner or an admin on a browser session may move an agent", async () => {
  insertKey();
  const agent = await createCloud();
  const member: Principal = { ...user, userId: "u-member" };
  await expect(
    service.changeRuntime(member, agent.id, { runtime: "managed" })
  ).rejects.toThrow(ForbiddenError);
  await expect(
    service.changeRuntime({ ...user, via: "api_key" }, agent.id, {
      runtime: "managed",
    })
  ).rejects.toThrow(ForbiddenError);
  expect(
    (
      await service.changeRuntime({ ...member, isAdmin: true }, agent.id, {
        runtime: "managed",
      })
    ).runtime
  ).toBe("managed");
});

test("managed to a machine closes its sessions and detaches the computer", async () => {
  insertKey();
  insertMachine("m-host");
  insertMachine("m-comp");
  const agent = await createCloud();
  await service.changeRuntime(user, agent.id, { runtime: "managed" });
  insertSession(agent.id);
  insertManagedSession();
  db.update(agents)
    .set({ computerMachineId: "m-comp" })
    .where(eq(agents.id, agent.id))
    .run();
  const moved = await service.changeRuntime(user, agent.id, {
    machineId: "m-host",
    runtime: "machine",
  });
  expect(moved).toMatchObject({
    computerMachineId: null,
    machineId: "m-host",
    runtime: "machine",
  });
  expect(db.select().from(managedSessions).get()?.closedAt).not.toBeNull();
  expect(dropped).toEqual(["vlt_1"]);
});

test("a machine agent moves to another machine", async () => {
  insertMachine("m-a");
  insertMachine("m-b");
  const agent = await service.create(user, {
    machineId: "m-a",
    model: "claude-sonnet-5-5",
    name: "Box",
    runtime: "machine",
  });
  insertSession(agent.id);
  const moved = await service.changeRuntime(user, agent.id, {
    machineId: "m-b",
    runtime: "machine",
  });
  expect(moved.machineId).toBe("m-b");
  expect(sessionRow()?.runtimeRef).toBeNull();
});

test("each thread with a run gets a moved marker, and a thread without one does not", async () => {
  insertKey();
  const agent = await createCloud();
  insertSession(agent.id);
  insertRun(agent.id, "done");
  insertSession(agent.id, "ses-empty");
  await service.changeRuntime(user, agent.id, { runtime: "managed" });
  const markers = await events.query(user, WORKSPACE, {
    types: ["thread.moved"],
  });
  expect(markers).toHaveLength(1);
  expect(markers[0]).toMatchObject({
    agentId: agent.id,
    payload: { from: "cloud", to: "managed" },
    runId: null,
    sessionId: "ses1",
  });
});

test("a move to Cloud names a new Cloud conversation for each thread", async () => {
  insertKey();
  const agent = await createCloud();
  insertSession(agent.id);
  insertRun(agent.id, "done");
  db.update(sessions)
    .set({ runtimeRef: null })
    .where(eq(sessions.id, "ses1"))
    .run();
  const before = await cloudRunnerName(db, "ses1");
  expect(before).toBe("ses1");
  await service.changeRuntime(user, agent.id, { runtime: "managed" });
  expect(await cloudRunnerName(db, "ses1")).toBe("ses1");
  await service.changeRuntime(user, agent.id, { runtime: "cloud" });
  const first = await cloudRunnerName(db, "ses1");
  expect(first).not.toBe(before);
  expect(first.startsWith("ses1:")).toBe(true);
  await service.changeRuntime(user, agent.id, { runtime: "managed" });
  await service.changeRuntime(user, agent.id, { runtime: "cloud" });
  const second = await cloudRunnerName(db, "ses1");
  expect(second).not.toBe(first);
  expect(second.startsWith("ses1:")).toBe(true);
});

test("only an active agent can be moved", async () => {
  const agent = await createCloud();
  await service.archive(user, agent.id);
  await expect(
    service.changeRuntime(user, agent.id, { runtime: "managed" })
  ).rejects.toMatchObject({ code: "invalid" });
});

test("moving a cloud agent off cloud puts its live run limit back to 1", async () => {
  insertKey();
  const agent = await createCloud();
  await service.update(user, agent.id, { liveRunLimit: 3 });
  const moved = await service.changeRuntime(user, agent.id, {
    runtime: "managed",
  });
  expect(moved.liveRunLimit).toBe(1);
  const updates = await events.query(user, WORKSPACE, {
    agentId: agent.id,
    types: ["agent.updated"],
  });
  expect(updates.at(-1)?.payload).toMatchObject({
    changed: ["runtime", "liveRunLimit"],
  });
});

test("moving to cloud and back within cloud keeps a limit of 1", async () => {
  insertKey();
  const agent = await createCloud();
  await service.changeRuntime(user, agent.id, { runtime: "managed" });
  const back = await service.changeRuntime(user, agent.id, {
    runtime: "cloud",
  });
  expect(back.liveRunLimit).toBe(1);
});

// Browser settings (docs/v4/browser-control.md, open item 10): only
// `agents.browserSettings` changes them.

const setConfig = (agentId: string, runtimeConfig: object) =>
  db
    .update(agents)
    .set({ runtimeConfig: JSON.stringify(runtimeConfig) })
    .where(eq(agents.id, agentId))
    .run();

test("create refuses browser settings other than the defaults", async () => {
  await Promise.all(
    [
      { browserLocation: "vm" },
      { browserMode: "shared_tab" },
      { browserNewDestinations: true },
      { browserMachineId: "m1" },
      { browserAllowedHosts: ["example.com"] },
    ].map((runtimeConfig) =>
      expect(createCloud(runtimeConfig)).rejects.toThrow("browser settings")
    )
  );
  expect(
    (
      await createCloud({
        browserLocation: "browser_run",
        browserMode: "private",
        browserNewDestinations: false,
      })
    ).runtimeConfig
  ).toMatchObject({ browserLocation: "browser_run" });
});

test("activation refuses browser settings other than the defaults", async () => {
  const draft = await service.createDraft(user, { name: "Draft" });
  await expect(
    service.activate(user, draft.id, {
      model: "claude-sonnet-5-5",
      runtime: "cloud",
      runtimeConfig: { browserLocation: "machine" },
    })
  ).rejects.toThrow("browser settings");
});

test("update refuses a change of a browser key and passes it unchanged", async () => {
  const agent = await createCloud();
  setConfig(agent.id, {
    browser: false,
    browserAllowedHosts: ["example.com"],
    maxTurns: 50,
  });
  const changes: RuntimeConfig[] = [
    {
      browser: false,
      browserAllowedHosts: ["example.com"],
      browserLocation: "vm",
      maxTurns: 50,
    },
    { browser: false, browserAllowedHosts: ["other.com"], maxTurns: 50 },
  ];
  await Promise.all(
    changes.map((runtimeConfig) =>
      expect(service.update(user, agent.id, { runtimeConfig })).rejects.toThrow(
        "browser settings"
      )
    )
  );
  const saved = await service.update(user, agent.id, {
    runtimeConfig: {
      browser: false,
      browserAllowedHosts: ["example.com"],
      maxTurns: 60,
    },
  });
  expect(saved.runtimeConfig).toEqual({
    browser: false,
    browserAllowedHosts: ["example.com"],
    maxTurns: 60,
  });
});

test("a new agent gets browserNewDestinations true, from create, a draft and activation", async () => {
  expect((await createCloud()).runtimeConfig).toMatchObject({
    browserNewDestinations: true,
  });
  const draft = await service.createDraft(user, { name: "Draft" });
  expect(draft.runtimeConfig).toMatchObject({ browserNewDestinations: true });
  const active = await service.activate(user, draft.id, {
    model: "claude-sonnet-5-5",
    runtime: "cloud",
    runtimeConfig: { maxTurns: 50 },
  });
  expect(active.runtimeConfig).toEqual({
    browserNewDestinations: true,
    maxTurns: 50,
  });
});

test("an agent that already exists keeps browserNewDestinations as stored", async () => {
  const agent = await createCloud();
  setConfig(agent.id, { browserNewDestinations: false, maxTurns: 50 });
  const saved = await service.update(user, agent.id, {
    runtimeConfig: { maxTurns: 60 },
  });
  expect(saved.runtimeConfig).toEqual({
    browserNewDestinations: false,
    maxTurns: 60,
  });
});

test("update carries the browser keys a patch does not name and refuses a change of one it names", async () => {
  const agent = await createCloud();
  setConfig(agent.id, {
    browser: false,
    browserAllowedHosts: ["example.com"],
    browserNewDestinations: true,
    maxTurns: 50,
  });
  const saved = await service.update(user, agent.id, {
    runtimeConfig: { maxTurns: 60 },
  });
  expect(saved.runtimeConfig).toEqual({
    browser: false,
    browserAllowedHosts: ["example.com"],
    browserNewDestinations: true,
    maxTurns: 60,
  });
  await expect(
    service.update(user, agent.id, {
      runtimeConfig: { browser: true, maxTurns: 60 },
    })
  ).rejects.toThrow("browser settings");
  const same = await service.update(user, agent.id, {
    runtimeConfig: { browserAllowedHosts: ["example.com"], maxTurns: 70 },
  });
  expect(same.runtimeConfig).toMatchObject({
    browser: false,
    browserNewDestinations: true,
    maxTurns: 70,
  });
});

test("a patch that omits browser keys does not restore a setting the agent lost", async () => {
  const agent = await createCloud();
  setConfig(agent.id, { maxTurns: 50 });
  const saved = await service.update(user, agent.id, {
    runtimeConfig: { maxTurns: 60 },
  });
  expect(saved.runtimeConfig).toEqual({ maxTurns: 60 });
});

test("an update that does not name the runtime config leaves it as stored", async () => {
  const agent = await createCloud();
  setConfig(agent.id, { browser: false });
  await service.update(user, agent.id, { name: "Renamed" });
  expect((await service.get(user, agent.id)).runtimeConfig).toEqual({
    browser: false,
  });
});

test("changeRuntime drops the browser location and machine opt-in and keeps what only narrows", async () => {
  insertKey();
  const agent = await createCloud();
  setConfig(agent.id, {
    browser: false,
    browserAllowedHosts: ["example.com"],
    browserLocation: "machine",
    browserMachineId: "m-comp",
    browserMode: "shared_tab",
    browserNewDestinations: true,
  });
  const moved = await service.changeRuntime(user, agent.id, {
    runtime: "managed",
  });
  expect(moved.runtimeConfig).toEqual({
    browser: false,
    browserAllowedHosts: ["example.com"],
    browserNewDestinations: true,
  });
});

test("a machine agent moved to another machine loses its opt-in", async () => {
  insertMachine("m-a");
  insertMachine("m-b");
  const agent = await service.create(user, {
    machineId: "m-a",
    model: "claude-sonnet-5-5",
    name: "Box",
    runtime: "machine",
  });
  setConfig(agent.id, {
    browserLocation: "machine",
    browserMachineId: "m-a",
  });
  const moved = await service.changeRuntime(user, agent.id, {
    machineId: "m-b",
    runtime: "machine",
  });
  expect(moved.runtimeConfig).toEqual({});
  setConfig(agent.id, {
    browserLocation: "machine",
    browserMachineId: "m-b",
  });
  const updated = await service.update(user, agent.id, { machineId: "m-a" });
  expect(updated.runtimeConfig).toEqual({});
});

test("a move does not write back browser settings changed while it was in flight", async () => {
  insertKey();
  const agent = await createCloud();
  setConfig(agent.id, {
    browserAllowedHosts: ["example.com"],
    browserLocation: "vm",
  });
  const real = sqliteAtomic(db);
  const racing = createAgentsService({
    // The settings change lands between the move's read and its write.
    atomic: (statements, onResults) => {
      setConfig(agent.id, { browser: false, browserLocation: "vm" });
      return real(statements, onResults);
    },
    db,
    events,
  });
  const moved = await racing.changeRuntime(user, agent.id, {
    model: "claude-sonnet-5-5",
    runtime: "managed",
  });
  expect(moved.runtimeConfig).toEqual({ browser: false });
});
