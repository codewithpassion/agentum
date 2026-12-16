import { beforeEach, expect, test } from "bun:test";
import { sqliteAtomic } from "@repo/db/atomic";
import { agents } from "@repo/db/schema/agents";
import { machines } from "@repo/db/schema/machines";
import { sessions } from "@repo/db/schema/sessions";
import { workspaces } from "@repo/db/schema/workspaces";
import { migrated } from "@repo/db/test-db";
import { eq } from "drizzle-orm";
import { createAgentsService } from "../agents.ts";
import { ForbiddenError } from "../authz.ts";
import { ServiceError } from "../errors.ts";
import { createEventsService } from "../events.ts";
import type { Principal } from "../workspaces.ts";
import {
  type BrowserSettingsService,
  createBrowserSettingsService,
  endAgentBrowsers,
  normalizeAllowedHost,
} from "./settings.ts";

const WORKSPACE = "w1";
const NOW = "2026-01-01T00:00:00.000Z";
const OWNER = "u1";
const owner: Principal = {
  kind: "user",
  userId: OWNER,
  via: "session",
  workspaceId: WORKSPACE,
};
const admin: Principal = {
  isAdmin: true,
  kind: "user",
  userId: "u9",
  via: "session",
  workspaceId: WORKSPACE,
};
const member: Principal = {
  kind: "user",
  userId: "u2",
  via: "session",
  workspaceId: WORKSPACE,
};
const ownerKey: Principal = {
  apiKey: { access: "admin", id: "k1" },
  kind: "user",
  userId: OWNER,
  via: "api_key",
  workspaceId: WORKSPACE,
};
const ownerOauth: Principal = {
  kind: "user",
  oauthClient: { access: "write", clientId: "c1" },
  userId: OWNER,
  via: "oauth",
  workspaceId: WORKSPACE,
};

let db: ReturnType<typeof migrated>;
let events: ReturnType<typeof createEventsService>;
let agentsService: ReturnType<typeof createAgentsService>;
let service: BrowserSettingsService;
let ended: { agentId: string; cause: string }[];

const insertMachine = (id: string) =>
  db
    .insert(machines)
    .values({
      capabilities: "{}",
      createdAt: NOW,
      credentialHash: `hash-${id}`,
      enrolledBy: OWNER,
      id,
      name: id,
      singleUser: false,
      status: "online",
      workspaceId: WORKSPACE,
    })
    .run();

beforeEach(() => {
  db = migrated();
  ended = [];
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
  agentsService = createAgentsService({
    atomic: sqliteAtomic(db),
    db,
    endMachineBrowsers: (agentId) => {
      ended.push({ agentId, cause: "machine_changed" });
      return Promise.resolve();
    },
    events,
  });
  service = createBrowserSettingsService({
    db,
    endBrowsers: (input) => {
      ended.push({ agentId: input.agentId, cause: input.cause });
      return Promise.resolve();
    },
    events,
  });
});

/** An agent as it existed before new agents got new destinations on: the key is absent. */
const createCloud = async (runtimeConfig = {}) => {
  const agent = await agentsService.create(owner, {
    model: "claude-sonnet-5-5",
    name: "Digest",
    runtime: "cloud",
    runtimeConfig,
  });
  await db
    .update(agents)
    .set({ runtimeConfig: JSON.stringify(runtimeConfig) })
    .where(eq(agents.id, agent.id));
  return agent;
};

const configOf = (agentId: string) =>
  JSON.parse(
    db.select().from(agents).where(eq(agents.id, agentId)).get()
      ?.runtimeConfig ?? "{}"
  );

test("get fills the defaults for any member", async () => {
  const agent = await createCloud();
  expect(await service.get(member, agent.id)).toEqual({
    agentId: agent.id,
    allowedHosts: [],
    enabled: true,
    location: "browser_run",
    machineId: null,
    mode: "private",
    newDestinations: false,
  });
});

test("get refuses an agent of another workspace", async () => {
  const agent = await createCloud();
  await expect(
    service.get({ ...member, workspaceId: "w2" }, agent.id)
  ).rejects.toThrow(ServiceError);
});

test("the owner and an org admin update; a plain member, an API key and an OAuth client are refused", async () => {
  const agent = await createCloud();
  expect(
    await service.update(owner, { agentId: agent.id, newDestinations: true })
  ).toMatchObject({ newDestinations: true });
  expect(
    await service.update(admin, { agentId: agent.id, newDestinations: false })
  ).toMatchObject({ newDestinations: false });
  await Promise.all(
    [member, ownerKey, ownerOauth].map((principal) =>
      expect(
        service.update(principal, { agentId: agent.id, newDestinations: true })
      ).rejects.toBeInstanceOf(ForbiddenError)
    )
  );
  expect(configOf(agent.id).browserNewDestinations).toBe(false);
});

test("an update keeps the other runtime config keys and appends agent.updated", async () => {
  const agent = await createCloud({ maxTurns: 50 });
  await service.update(owner, { agentId: agent.id, enabled: false });
  expect(configOf(agent.id)).toEqual({ browser: false, maxTurns: 50 });
  await service.update(owner, { agentId: agent.id, enabled: true });
  expect(configOf(agent.id)).toEqual({ maxTurns: 50 });
  const updates = await events.query(owner, WORKSPACE, {
    agentId: agent.id,
    types: ["agent.updated"],
  });
  expect(updates).toHaveLength(2);
  expect(updates[0]?.payload).toMatchObject({ browser: ["enabled"] });
});

test("the allowlist is lowercased, IDNA-normalised and checked against the Guardrails limits", async () => {
  const agent = await createCloud();
  expect(
    await service.update(owner, {
      agentId: agent.id,
      allowedHosts: ["Example.COM", "*.bücher.de"],
    })
  ).toMatchObject({ allowedHosts: ["example.com", "*.xn--bcher-kva.de"] });
  const refused = [
    ["https://example.com"],
    ["example.com:443"],
    ["example.com/path"],
    ["*.*.example.com"],
    ["ex*ample.com"],
    ["a..b"],
    ["example.com", "EXAMPLE.com"],
    Array.from({ length: 51 }, (_, index) => `h${index}.example.com`),
  ];
  await Promise.all(
    refused.map((allowedHosts) =>
      expect(
        service.update(owner, { agentId: agent.id, allowedHosts })
      ).rejects.toThrow()
    )
  );
  expect(configOf(agent.id).browserAllowedHosts).toEqual([
    "example.com",
    "*.xn--bcher-kva.de",
  ]);
  await service.update(owner, { agentId: agent.id, allowedHosts: [] });
  expect(configOf(agent.id)).toEqual({});
});

test("50 hosts fit", async () => {
  const agent = await createCloud();
  const allowedHosts = Array.from(
    { length: 50 },
    (_, index) => `h${index}.example.com`
  );
  expect(
    (await service.update(owner, { agentId: agent.id, allowedHosts }))
      .allowedHosts
  ).toHaveLength(50);
});

test("normalizeAllowedHost names what is wrong", () => {
  expect(normalizeAllowedHost(" Example.com ")).toBe("example.com");
  expect(() => normalizeAllowedHost("http://x.com")).toThrow("scheme");
  expect(() => normalizeAllowedHost("*.a.*.com")).toThrow("one wildcard");
});

test("vm needs the Linux VM environment", async () => {
  const isolate = await createCloud();
  await expect(
    service.update(owner, { agentId: isolate.id, location: "vm" })
  ).rejects.toThrow("Linux VM");
  const vm = await agentsService.create(owner, {
    model: "claude-sonnet-5-5",
    name: "Builder",
    runtime: "cloud",
    runtimeConfig: { environment: "linux-vm" },
  });
  expect(
    await service.update(owner, { agentId: vm.id, location: "vm" })
  ).toMatchObject({ location: "vm" });
  expect(ended).toEqual([{ agentId: vm.id, cause: "settings_changed" }]);
});

test("machine needs a computer, and the opt-in stores that machine", async () => {
  const agent = await createCloud();
  await expect(
    service.update(owner, { agentId: agent.id, location: "machine" })
  ).rejects.toThrow("no computer");
  insertMachine("m-comp");
  db.update(agents)
    .set({ computerMachineId: "m-comp" })
    .where(eq(agents.id, agent.id))
    .run();
  expect(
    await service.update(owner, {
      agentId: agent.id,
      location: "machine",
      mode: "shared_tab",
    })
  ).toMatchObject({
    location: "machine",
    machineId: "m-comp",
    mode: "shared_tab",
  });
  expect(configOf(agent.id)).toMatchObject({ browserMachineId: "m-comp" });
});

test("a machine agent opts in on its own machine", async () => {
  insertMachine("m-host");
  const agent = await agentsService.create(owner, {
    machineId: "m-host",
    model: "claude-sonnet-5-5",
    name: "Local",
    runtime: "machine",
  });
  expect(
    await service.update(owner, { agentId: agent.id, location: "machine" })
  ).toMatchObject({ machineId: "m-host" });
});

test("shared_tab needs the machine location, and leaving the machine drops the opt-in", async () => {
  const agent = await createCloud();
  await expect(
    service.update(owner, { agentId: agent.id, mode: "shared_tab" })
  ).rejects.toThrow("shared tab");
  insertMachine("m-comp");
  db.update(agents)
    .set({ computerMachineId: "m-comp" })
    .where(eq(agents.id, agent.id))
    .run();
  await service.update(owner, {
    agentId: agent.id,
    location: "machine",
    mode: "shared_tab",
  });
  await expect(
    service.update(owner, { agentId: agent.id, location: "browser_run" })
  ).rejects.toThrow("shared tab");
  await service.update(owner, {
    agentId: agent.id,
    location: "browser_run",
    mode: "private",
  });
  expect(configOf(agent.id)).toEqual({
    browserLocation: "browser_run",
    browserMode: "private",
  });
});

test("endBrowsers runs on a location, mode or Browser Run allowlist change only", async () => {
  const agent = await createCloud();
  await service.update(owner, { agentId: agent.id, newDestinations: true });
  await service.update(owner, { agentId: agent.id, enabled: false });
  expect(ended).toEqual([]);
  await service.update(owner, {
    agentId: agent.id,
    allowedHosts: ["example.com"],
  });
  expect(ended).toEqual([{ agentId: agent.id, cause: "guardrails_changed" }]);
  // Setting the stored values again changes nothing.
  await service.update(owner, {
    agentId: agent.id,
    allowedHosts: ["EXAMPLE.com"],
    location: "browser_run",
  });
  expect(ended).toHaveLength(1);
});

test("endBrowsers runs on a mode change, and not on an allowlist change off Browser Run", async () => {
  insertMachine("m-comp");
  const agent = await createCloud();
  db.update(agents)
    .set({ computerMachineId: "m-comp" })
    .where(eq(agents.id, agent.id))
    .run();
  await service.update(owner, { agentId: agent.id, location: "machine" });
  expect(ended).toHaveLength(1);
  await service.update(owner, { agentId: agent.id, mode: "shared_tab" });
  expect(ended).toHaveLength(2);
  await service.update(owner, {
    agentId: agent.id,
    allowedHosts: ["example.com"],
  });
  expect(ended).toHaveLength(2);
});

test("endAgentBrowsers ends each conversation of the agent", async () => {
  const agent = await createCloud();
  for (const id of ["s1", "s2", "s3"]) {
    db.insert(sessions)
      .values({
        actorId: OWNER,
        actorKind: "user",
        agentId: agent.id,
        archivedAt: id === "s3" ? NOW : null,
        createdAt: NOW,
        id,
        origin: "ui",
        workspaceId: WORKSPACE,
      })
      .run();
  }
  const calls: string[] = [];
  await endAgentBrowsers({
    db,
    endConversation: ({ conversationId }) => {
      calls.push(conversationId);
      return Promise.resolve();
    },
  })({ agentId: agent.id, cause: "settings_changed", workspaceId: WORKSPACE });
  expect(calls.sort()).toEqual(["s1", "s2"]);
});

test("reassignment ends the old machine browser and removes its opt-in", async () => {
  insertMachine("old");
  insertMachine("new");
  const agent = await agentsService.create(owner, {
    machineId: "old",
    model: "claude-sonnet-5-5",
    name: "Local",
    runtime: "machine",
  });
  await service.update(owner, { agentId: agent.id, location: "machine" });
  ended = [];
  await agentsService.update(owner, agent.id, { machineId: "new" });
  expect(configOf(agent.id)).not.toHaveProperty("browserMachineId");
  expect(ended).toEqual([{ agentId: agent.id, cause: "machine_changed" }]);
});

test("moving the agent to another machine ends the old machine browser", async () => {
  insertMachine("old");
  insertMachine("new");
  const agent = await agentsService.create(owner, {
    machineId: "old",
    model: "claude-sonnet-5-5",
    name: "Local",
    runtime: "machine",
  });
  await service.update(owner, { agentId: agent.id, location: "machine" });
  ended = [];
  await agentsService.changeRuntime(owner, agent.id, {
    machineId: "new",
    runtime: "machine",
  });
  expect(configOf(agent.id)).not.toHaveProperty("browserMachineId");
  expect(ended).toEqual([{ agentId: agent.id, cause: "machine_changed" }]);
});
