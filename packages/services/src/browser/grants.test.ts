import { beforeEach, expect, test } from "bun:test";
import type { EngineCommand } from "@repo/browser-engine";
import { sqliteAtomic } from "@repo/db/atomic";
import { agents as agentRows } from "@repo/db/schema/agents";
import { browserStates } from "@repo/db/schema/browser";
import { machines } from "@repo/db/schema/machines";
import { runRequests } from "@repo/db/schema/requests";
import { runs as runRows } from "@repo/db/schema/runs";
import { workspaces } from "@repo/db/schema/workspaces";
import { migrated } from "@repo/db/test-db";
import { createMasker } from "@repo/protocol/masker";
import { eq } from "drizzle-orm";
import { createAgentsService } from "../agents.ts";
import type { EventRecord } from "../events.ts";
import { createEventsService } from "../events.ts";
import { memoryLibraryBlobs } from "../library/memory.ts";
import { createLibraryService } from "../library.ts";
import { createTakeoverLease } from "../machines/lease.ts";
import type { MachineRelayPort } from "../machines/types.ts";
import { createRequestsService } from "../requests.ts";
import type { RuntimeAdapter } from "../runs/types.ts";
import { createRunsService } from "../runs.ts";
import { createSecretsService } from "../secrets.ts";
import { createTakeoverService } from "../takeover.ts";
import { SYSTEM_PRINCIPAL as system } from "../workspaces.ts";
import { createBrowserStateStore } from "./browser-state.ts";
import { createBrowserCaptures } from "./captures.ts";
import { createBrowserGate } from "./gate.ts";
import {
  allowlistOrigins,
  createBrowserGrants,
  type GrantOffer,
  type LiveGrant,
} from "./grants.ts";
import { createBrowserIntents } from "./intents.ts";
import { memoryBrowserObjects } from "./ports.ts";
import { createBrowserSessions } from "./session.ts";

const SECRETS_KEY = btoa(String.fromCharCode(...new Uint8Array(32).fill(7)));
const member = (userId: string) =>
  ({ kind: "user", userId, via: "session", workspaceId: "w1" }) as const;
const machine = { machineId: "m1", workspaceId: "w1" };
const TABS = "harbourmaster/browser_tabs";

let db: ReturnType<typeof migrated>;
let now: number;
let agentId: string;
let runs: ReturnType<typeof createRunsService>;
let requests: ReturnType<typeof createRequestsService>;
let intents: ReturnType<typeof createBrowserIntents>;
let gate: ReturnType<typeof createBrowserGate>;
let api: ReturnType<typeof createBrowserSessions>;
let secrets: ReturnType<typeof createSecretsService>;
let library: ReturnType<typeof createLibraryService>;
let commands: EngineCommand[];
let calls: string[];
let takeover: ReturnType<typeof createTakeoverService>;
let grants: ReturnType<typeof createBrowserGrants>;
let offers: GrantOffer[];
let ends: LiveGrant[];

beforeEach(async () => {
  db = migrated();
  now = Date.parse("2026-12-16T00:00:00Z");
  offers = [];
  ends = [];
  await db.insert(workspaces).values({
    clerkOrgId: "org1",
    createdAt: new Date(now).toISOString(),
    id: "w1",
    name: "Test",
    timezone: "UTC",
  });
  for (const id of ["m1", "m2"]) {
    // biome-ignore lint/performance/noAwaitInLoops: two fixture rows
    await db.insert(machines).values({
      capabilities: "{}",
      createdAt: new Date(now).toISOString(),
      credentialHash: `hash-${id}`,
      enrolledBy: "u1",
      id,
      name: id,
      singleUser: false,
      status: "online",
      workspaceId: "w1",
    });
  }
  const clock = {
    now: () => new Date(now),
    sleep: (ms: number) => {
      now += ms;
      return Promise.resolve();
    },
  };
  const blobs = {
    get: () => Promise.resolve(null),
    put: () => Promise.resolve(),
  };
  const events = createEventsService({ blobs, db });
  const adapter: RuntimeAdapter = {
    cancel: () => Promise.resolve(),
    dispatch: () => Promise.resolve(),
    kind: "cloud",
    resume: () => Promise.resolve(),
  };
  runs = createRunsService({
    adapters: [adapter],
    atomic: sqliteAtomic(db),
    blobs,
    clock,
    db,
    devFakeRuntime: false,
    gateways: [],
  });
  agentId = (
    await createAgentsService({ db, events }).create(member("u1"), {
      model: "m",
      name: "Browser",
      runtime: "cloud",
    })
  ).id;
  await db
    .update(agentRows)
    .set({
      computerMachineId: "m1",
      runtimeConfig: JSON.stringify({
        browserAllowedHosts: ["example.com"],
        browserLocation: "machine",
        browserMachineId: "m1",
        browserMode: "shared_tab",
      }),
    })
    .where(eq(agentRows.id, agentId));
  const deps = {
    atomic: sqliteAtomic(db),
    clock,
    db,
    secretsKey: SECRETS_KEY,
  };
  intents = createBrowserIntents(deps);
  requests = createRequestsService({
    atomic: sqliteAtomic(db),
    browserIntents: createBrowserIntents(deps),
    clock,
    db,
    events,
    runs,
    secrets: { maskerFor: () => Promise.resolve(createMasker({})) },
  });
  const states = createBrowserStateStore({
    ...deps,
    objects: memoryBrowserObjects(),
  });
  grants = createBrowserGrants({
    clock,
    db,
    relay: {
      endGrant: (_machineId, grant) => {
        ends.push(grant);
        return Promise.resolve();
      },
      offer: (_machineId, offer) => {
        offers.push(offer);
        return Promise.resolve();
      },
    },
    requests,
    states,
  });
  requests.onBrowserGrant(grants.offer);
  commands = [];
  secrets = createSecretsService({ ...deps, events });
  library = createLibraryService({
    ...deps,
    blobs: memoryLibraryBlobs(),
    events,
  });
  gate = createBrowserGate({
    clock,
    db,
    intents,
    library,
    requests,
    secrets,
    states,
  });
  calls = [];
  const objects = memoryBrowserObjects();
  api = createBrowserSessions({
    ...deps,
    captures: createBrowserCaptures({
      ...deps,
      library: { write: () => Promise.reject(new Error("unused")) },
      objects,
    }),
    events,
    gate,
    hosts: {
      shared_tab: {
        capabilities: () =>
          Promise.resolve({
            enforcement: "shared",
            operations: [
              "browser_tabs",
              "browser_fill_secret",
              "browser_upload",
              "browser_new_tab",
              "browser_close_tab",
            ],
            popupsAttached: false,
            recording: "idle",
            restore: "restored",
            takeover: true,
          }),
        end: () => Promise.resolve(),
        execute: (_scope, command) => {
          calls.push(command.tool);
          commands.push(command);
          return Promise.resolve({
            newOrigins: [],
            outcome: { ok: true, tabs: [] },
          });
        },
        open: (scope) => {
          calls.push(`open:${scope.profileId}`);
          return Promise.resolve({ resumed: true });
        },
        release: (scope) => {
          calls.push(`release:${scope.grantEpoch}`);
          return Promise.resolve();
        },
        save: () => Promise.resolve({ reason: "unchanged", saved: false }),
      },
    },
    intents,
    library,
    objects,
    secrets,
    states,
  });
  runs.onEvent(api.onEvent);
  events.onAppend(api.onEvent);
  takeover = createTakeoverService({
    browser: api.takeovers,
    db,
    events,
    lease: createTakeoverLease({} as MachineRelayPort, api.takeovers),
    requests,
  });
});

/** Starts a run and has its first browser call wait on a tab grant. */
const waitOnGrant = async () => {
  const run = await runs.startRun(member("u1"), {
    agentId,
    input: { text: "go" },
    session: { origin: "mcp" },
  });
  await runs.claimRun(system, run.runId);
  const decision = await gate.evaluate(system, {
    input: {},
    runId: run.runId,
    toolKey: TABS,
    toolUseId: "g1",
  });
  if (decision.action !== "wait") {
    throw new Error("expected a wait");
  }
  const offered = offers.at(-1);
  if (!offered) {
    throw new Error("expected an offer");
  }
  return { offered, requestId: decision.requestId, runId: run.runId };
};

const consent = (requestId: string, userId = "u1") =>
  requests.answer(member(userId), {
    answer: { granted: true },
    requestId,
    via: "web",
  });

const pressGrant = (offer: GrantOffer, epoch = offer.grantEpoch) =>
  grants.granted(machine, {
    conversation_id: offer.conversationId,
    grant_epoch: epoch,
    kind: "granted",
    origin: "https://example.com",
    profile_id: offer.profileId,
    request_id: offer.requestId,
  });

const request = async (id: string) => {
  const [row] = await db
    .select()
    .from(runRequests)
    .where(eq(runRequests.id, id));
  return row;
};

const state = async () => {
  const [row] = await db.select().from(browserStates);
  return row;
};

test("the agent allowlist becomes HTTPS origins, without wildcards", () => {
  expect(allowlistOrigins(["Example.com.", "*.example.org", "a b"])).toEqual([
    "https://example.com",
  ]);
});

test("a grant needs the member's consent and the press in Chrome, then binds the epoch and the granter", async () => {
  const { offered, requestId } = await waitOnGrant();
  expect(offered).toMatchObject({
    allowedOrigins: ["https://example.com"],
    ready: false,
    requestId,
  });
  expect(offered.profileId).toBeTruthy();
  expect(JSON.parse((await request(requestId))?.display ?? "{}")).toMatchObject(
    { allowedOrigins: offered.allowedOrigins, pairingCode: offered.pairingCode }
  );

  // Pressing Grant before anyone allowed it in Needs you ends the grant at the machine.
  expect(await pressGrant(offered)).toBe(false);
  expect(ends).toHaveLength(1);
  expect((await request(requestId))?.status).toBe("pending");

  await consent(requestId);
  await expect(requests.outcome(member("u2"), requestId)).rejects.toMatchObject(
    { code: "not_found" }
  );
  expect(await requests.listPending(member("u2"))).toHaveLength(0);
  const ready = offers.at(-1);
  expect(ready?.ready).toBe(true);
  expect((await request(requestId))?.status).toBe("pending");

  expect(await pressGrant(ready as GrantOffer)).toBe(true);
  const closed = await request(requestId);
  expect(closed?.status).toBe("answered");
  expect(JSON.parse(closed?.answer ?? "{}")).toEqual({
    grantEpoch: ready?.grantEpoch,
    granted: true,
  });
  expect(await state()).toMatchObject({
    grantEpoch: ready?.grantEpoch,
    grantedByUserId: "u1",
  });
  // The call that waited is usable under the new epoch only.
  const take = (grantEpoch: number | null) =>
    intents.consume({
      grantEpoch,
      input: {},
      runId: closed?.runId as string,
      toolKey: TABS,
      workspaceId: "w1",
    });
  expect(await take(null)).toBeNull();
  expect(await take((ready?.grantEpoch as number) + 1)).toBeNull();
});

test("a member can't send the grant epoch", async () => {
  const { requestId } = await waitOnGrant();
  await expect(
    requests.answer(member("u1"), {
      answer: { grantEpoch: 5, granted: true },
      requestId,
      via: "web",
    })
  ).rejects.toMatchObject({ code: "invalid" });
});

test("a report from another machine, or for an old epoch, does not grant", async () => {
  const { requestId } = await waitOnGrant();
  await consent(requestId);
  const ready = offers.at(-1) as GrantOffer;
  expect(
    await grants.granted(
      { ...machine, machineId: "m2" },
      {
        conversation_id: ready.conversationId,
        grant_epoch: ready.grantEpoch,
        kind: "granted",
        origin: "https://example.com",
        profile_id: ready.profileId,
        request_id: requestId,
      }
    )
  ).toBe(false);
  expect(await pressGrant(ready, 1)).toBe(false);
  expect((await state())?.grantEpoch).toBe(0);
  expect(await pressGrant(ready)).toBe(true);
});

test("an origin outside the agent's allowlist does not grant", async () => {
  const { requestId } = await waitOnGrant();
  await consent(requestId);
  const ready = offers.at(-1) as GrantOffer;
  expect(
    await grants.granted(machine, {
      conversation_id: ready.conversationId,
      grant_epoch: ready.grantEpoch,
      kind: "granted",
      origin: "https://evil.example",
      profile_id: ready.profileId,
      request_id: requestId,
    })
  ).toBe(false);
});

test("the machine ending the grant, and the run ending, revoke it", async () => {
  const { requestId, runId } = await waitOnGrant();
  await consent(requestId);
  const ready = offers.at(-1) as GrantOffer;
  await pressGrant(ready);

  await grants.onMachineEvent(machine, {
    conversation_id: ready.conversationId,
    grant_epoch: ready.grantEpoch + 1,
    kind: "grant_ended",
    profile_id: ready.profileId,
    reason: "stop",
  });
  // Another epoch's end leaves this grant alone.
  expect((await state())?.grantEpoch).toBe(ready.grantEpoch);

  await api.onEvent({
    runId,
    type: "run.finished",
    workspaceId: "w1",
  } as EventRecord);
  expect(await state()).toMatchObject({ grantEpoch: 0, grantedByUserId: null });
  expect(calls).toEqual([`release:${ready.grantEpoch}`]);

  // Stop in Chrome ends a live grant too.
  await db.update(browserStates).set({ grantEpoch: 9, grantedByUserId: "u1" });
  await grants.onMachineEvent(machine, {
    conversation_id: ready.conversationId,
    grant_epoch: 9,
    kind: "grant_ended",
    profile_id: ready.profileId,
    reason: "navigation",
  });
  expect((await state())?.grantEpoch).toBe(0);
});

test("browser approvals in a granted conversation go only to the granting member", async () => {
  const { requestId, runId } = await waitOnGrant();
  await consent(requestId);
  await pressGrant(offers.at(-1) as GrantOffer);
  const approval = await requests.open(system, {
    input: {},
    kind: "approval",
    runId,
    summary: "type",
    toolKey: "harbourmaster/browser_type",
    toolName: "browser_type",
    toolUseId: "a1",
  });
  const pendingFor = async (userId: string) =>
    (await requests.listPending(member(userId))).map((row) => row.id);
  await expect(
    requests.outcome(member("u2"), approval.id)
  ).rejects.toMatchObject({ code: "not_found" });
  expect(await pendingFor("u1")).toContain(approval.id);
  expect(await pendingFor("u2")).not.toContain(approval.id);
  await expect(
    requests.answer(member("u2"), {
      answer: { decision: "allow_once" },
      requestId: approval.id,
      via: "web",
    })
  ).rejects.toBeDefined();
  await expect(
    requests.cancel(member("u2"), approval.id)
  ).rejects.toBeDefined();
  expect((await request(approval.id))?.status).toBe("pending");
  // Once the grant ends, any member may answer again.
  await db.update(browserStates).set({ grantEpoch: 0 });
  expect(await pendingFor("u2")).toContain(approval.id);
  await requests.answer(member("u2"), {
    answer: { decision: "allow_once" },
    requestId: approval.id,
    via: "web",
  });
  expect((await request(approval.id))?.status).toBe("answered");
});

test("browser service dispatches the waiting call and later reads, then releases the original epoch", async () => {
  const { offered, requestId, runId } = await waitOnGrant();
  const principal = { agentId, kind: "run", runId, workspaceId: "w1" } as const;
  const tabs = () => api.call(principal, { input: {}, tool: "browser_tabs" });
  expect((await tabs()).outcome).toMatchObject({
    code: "approval_required",
    requestId,
  });
  expect(
    (await api.call(principal, { input: {}, tool: "browser_close_tab" }))
      .outcome
  ).toMatchObject({ code: "unsupported" });
  expect(calls).toEqual([]);
  await consent(requestId);
  const ready = offers.at(-1) as GrantOffer;
  await pressGrant(ready);
  expect((await tabs()).outcome).toMatchObject({ ok: true });
  expect((await tabs()).outcome).toMatchObject({ ok: true });
  await runs.completeRun(system, runId, { status: "done" });
  expect(calls).toEqual([
    `open:${offered.profileId}`,
    "browser_tabs",
    `open:${offered.profileId}`,
    "browser_tabs",
    `release:${ready.grantEpoch}`,
  ]);
  expect(await state()).toMatchObject({
    claimRunId: null,
    grantEpoch: 0,
    grantedByUserId: null,
    runFence: 1,
  });
});

test("shared takeover detaches, stays with the claimant and requires a fresh grant", async () => {
  const { requestId, runId } = await waitOnGrant();
  await consent(requestId);
  const ready = offers.at(-1) as GrantOffer;
  await pressGrant(ready);
  const handoff = await requests.open(system, {
    kind: "takeover",
    reason: "Log in",
    runId,
    target: "browser",
    toolUseId: "take",
  });
  await expect(takeover.take(member("u2"), handoff.id)).rejects.toMatchObject({
    code: "not_found",
  });
  await takeover.take(member("u1"), handoff.id);
  expect(calls).toEqual([`release:${ready.grantEpoch}`]);
  await expect(
    takeover.handBack(member("u2"), handoff.id)
  ).rejects.toMatchObject({ code: "not_found" });
  await takeover.handBack(member("u1"), handoff.id);
  expect(
    await gate.evaluate(system, {
      input: {},
      runId,
      toolKey: TABS,
      toolUseId: "again",
    })
  ).toMatchObject({ action: "wait", requestKind: "browser_grant" });
});

test("a run closing before Grant withdraws the offer and rejects any late attachment", async () => {
  const { requestId, runId } = await waitOnGrant();
  await consent(requestId);
  const ready = offers.at(-1) as GrantOffer;
  await runs.completeRun(system, runId, { status: "done" });
  expect(offers.at(-1)).toMatchObject({ requestId, withdraw: true });
  expect(await pressGrant(ready)).toBe(false);
  expect((await state())?.grantEpoch).toBe(0);
});

test("shared fills require the current scoped env grant and the tab epoch", async () => {
  const { requestId, runId } = await waitOnGrant();
  const principal = { agentId, kind: "run", runId, workspaceId: "w1" } as const;
  const admin = { ...member("u1"), isAdmin: true };
  const input = { ref: "account", secret: "LOGIN_PASS" };
  const fill = () =>
    api.call(principal, { input, tool: "browser_fill_secret" });
  const ask = () =>
    gate.evaluate(system, {
      input,
      runId,
      toolKey: "harbourmaster/browser_fill_secret",
    });
  const secret = await secrets.create(admin, {
    mode: "env",
    name: input.secret,
    value: "fixture-123456789",
  });
  expect((await ask()).action).toBe("deny");
  await consent(requestId);
  expect(await pressGrant(offers.at(-1) as GrantOffer)).toBe(true);
  await secrets.grant(admin, agentId, secret.id);
  expect((await ask()).action).toBe("deny");
  await secrets.update(admin, secret.id, { allowedHosts: ["example.com"] });
  const first = await ask();
  if (first.action !== "wait") {
    throw new Error("expected fill approval");
  }
  await requests.answer(admin, {
    answer: { decision: "allow_once" },
    requestId: first.requestId,
    via: "web",
  });
  await secrets.update(admin, secret.id, { value: "rotated-123456789" });
  const retry = (await fill()).outcome;
  if (retry.ok || retry.code !== "approval_required" || !retry.requestId) {
    throw new Error("rotation must require fresh approval");
  }
  await requests.answer(admin, {
    answer: { decision: "allow_once" },
    requestId: retry.requestId,
    via: "web",
  });
  await db
    .update(runRows)
    .set({ accessScope: JSON.stringify({ secrets: [] }) })
    .where(eq(runRows.id, runId));
  expect((await ask()).action).toBe("deny");
  expect((await fill()).outcome).toMatchObject({ code: "denied" });
  expect(commands).toHaveLength(0);
  await db
    .update(runRows)
    .set({ accessScope: null })
    .where(eq(runRows.id, runId));
  expect((await fill()).outcome.ok).toBe(true);
  expect(commands[0]).toMatchObject({
    scope: { grantEpoch: offers.at(-1)?.grantEpoch },
    secret: {
      allowedHosts: ["example.com"],
      name: input.secret,
      value: "rotated-123456789",
    },
  });
  await secrets.update(admin, secret.id, {
    mode: "proxy",
    rules: [
      {
        header: "Authorization",
        host: "example.com",
        template: "Bearer {value}",
      },
    ],
  });
  expect((await ask()).action).toBe("deny");
  expect((await fill()).outcome).toMatchObject({ code: "denied" });
});

test("shared uploads bind the approved library digest and report one granted tab", async () => {
  const { requestId, runId } = await waitOnGrant();
  await consent(requestId);
  expect(await pressGrant(offers.at(-1) as GrantOffer)).toBe(true);
  const principal = { agentId, kind: "run", runId, workspaceId: "w1" } as const;
  expect(
    (await api.call(principal, { input: {}, tool: "browser_capabilities" }))
      .outcome
  ).toMatchObject({
    limits: { maxTabs: 1 },
    operations: ["browser_tabs", "browser_fill_secret", "browser_upload"],
  });
  const path = "agents/browser/upload.txt";
  const upload = () =>
    api.call(principal, {
      input: { path, ref: "file" },
      tool: "browser_upload",
    });
  expect((await upload()).outcome).toMatchObject({ code: "denied" });
  const approve = async (text: string) => {
    await library.write(member("u1"), path, new TextEncoder().encode(text));
    const result = (await upload()).outcome;
    if (result.ok || result.code !== "approval_required" || !result.requestId) {
      throw new Error("expected upload approval");
    }
    await requests.answer(member("u1"), {
      answer: { decision: "allow_once" },
      requestId: result.requestId,
      via: "web",
    });
  };
  await approve("first");
  await approve("replacement");
  expect(commands).toHaveLength(0);
  expect((await upload()).outcome.ok).toBe(true);
  expect(commands[0]?.upload?.bytes).toEqual(
    new TextEncoder().encode("replacement")
  );
});
