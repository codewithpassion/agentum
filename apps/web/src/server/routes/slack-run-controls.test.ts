/**
 * Stopping and steering a live run from its Slack thread (HX.3), through the
 * real routes and the composed services: the Stop button on the interactions
 * route, and a thread message on the events route that is steered into the
 * sender's running run or queued as the next one.
 */
import { beforeEach, expect, test } from "bun:test";
import { sqliteAtomic } from "@repo/db/atomic";
import { events as eventRows } from "@repo/db/schema/events";
import { runs as runRows } from "@repo/db/schema/runs";
import { slackApps, slackEventsSeen } from "@repo/db/schema/slack";
import { identityLinks } from "@repo/db/schema/workspaces";
import { migrated } from "@repo/db/test-db";
import { encryptSecret, importSecretsKey } from "@repo/services/crypto";
import { memoryFileBlobs } from "@repo/services/files/memory";
import { noopRelay } from "@repo/services/machines/types";
import type { Clock } from "@repo/services/runs/types";
import { slackSecretBinding } from "@repo/services/slack/apps";
import { signSlackBody } from "@repo/services/slack/signature";
import { SYSTEM_PRINCIPAL } from "@repo/services/workspaces";
import { asc, eq } from "drizzle-orm";
import { Hono } from "hono";
import { type Composed, composeWith, type Infra } from "../compose.ts";
import type { AppEnv } from "./groups.ts";
import { slackRoutes } from "./slack.ts";

const ORG = "org_a";
const SECRET = "test-signing-secret";
const SECRETS_KEY = btoa(String.fromCharCode(...new Uint8Array(32).fill(5)));
const BOT_TOKEN = "xoxb-test-token";
const APP_ID = "A0APP";
const TEAM = "T0TEAM";
const CHANNEL = "C0CHAN";
const THREAD_TS = "1789171300.000100";
const STOP_TS = "1789171301.000200";
const OWNER = "user_owner";
const DOM = "user_dom";
const MIA = "user_mia";
const SLACK_DOM = "U0DOM";
const SLACK_MIA = "U0MIA";
const SLACK_STRANGER = "U0STRANGER";
const SECOND_MS = 1000;
const OK = 200;
const CANT_STOP = "You can't stop this run.";

interface SlackCall {
  body: Record<string, unknown>;
  method: string;
}

let db: ReturnType<typeof migrated>;
let composed: Composed;
let app: Hono<AppEnv>;
let nowMs: number;
let workspaceId: string;
let cloudAgentId: string;
let machineAgentId: string;
/** Route jobs: each one runs a request's work after the answer when called. */
let routeJobs: (() => Promise<void>)[];
/** Service jobs: Slack calls already started when collected. */
let serviceJobs: Promise<void>[];
let slackCalls: SlackCall[];
let steers: { operationId: string; runId: string; text: string }[];
let steerTaken: boolean;

const clock: Clock = {
  now: () => new Date(nowMs),
  sleep: (ms) => {
    nowMs += ms;
    return Promise.resolve();
  },
};

/** Answers like Slack's Web API and records every call the app makes. */
const fakeSlack = (
  url: string | URL | Request,
  init?: RequestInit
): Promise<Response> => {
  const address = new URL(typeof url === "string" ? url : String(url));
  const method = address.pathname.replace("/api/", "");
  const body: Record<string, unknown> =
    typeof init?.body === "string" ? JSON.parse(init.body) : {};
  slackCalls.push({ body, method });
  const answers: Record<string, unknown> = {
    "chat.postMessage": { ok: true, ts: STOP_TS },
    "users.info": {
      ok: true,
      user: { id: SLACK_DOM, profile: { real_name: "Dom" }, team_id: TEAM },
    },
  };
  return Promise.resolve(Response.json(answers[method] ?? { ok: true }));
};

const testInfra = (): Infra => ({
  atomic: sqliteAtomic(db),
  blobs: {
    get: () => Promise.resolve(null),
    put: () => Promise.resolve(),
  },
  clock,
  cloudRunner: {
    cancel: () => Promise.resolve(),
    libraryChanged: () => Promise.resolve(),
    start: () => Promise.resolve(),
    steer: (runId, _sessionId, message) => {
      steers.push({ runId, ...message });
      return Promise.resolve(steerTaken);
    },
  },
  defer: (work) => {
    serviceJobs.push(work);
  },
  devFakeRuntime: true,
  fetch: fakeSlack,
  fileBlobs: memoryFileBlobs(),
  publicBaseUrl: "https://hm.test",
  relay: noopRelay,
  runTokenKey: btoa(String.fromCharCode(...new Uint8Array(32).fill(7))),
  secretsKey: SECRETS_KEY,
});

const link = async (clerkUserId: string, slackUserId: string) => {
  await db.insert(identityLinks).values({
    clerkUserId,
    createdAt: new Date(nowMs).toISOString(),
    email: `${clerkUserId}@example.com`,
    externalUserId: slackUserId,
    id: `link_${slackUserId}`,
    provider: "slack",
    teamId: TEAM,
    workspaceId,
  });
};

/** Points the one Slack app at `agentId`. */
const installApp = async (agentId: string) => {
  await db.delete(slackApps);
  const key = await importSecretsKey(SECRETS_KEY);
  const row = { id: "app_row_1", workspaceId };
  await db.insert(slackApps).values({
    agentId,
    appId: APP_ID,
    botToken: await encryptSecret(
      key,
      slackSecretBinding(row, "bot_token"),
      BOT_TOKEN
    ),
    botUserId: "U0BOT",
    createdAt: new Date(nowMs).toISOString(),
    id: row.id,
    signingSecret: await encryptSecret(
      key,
      slackSecretBinding(row, "signing_secret"),
      SECRET
    ),
    status: "installed",
    teamId: TEAM,
    workspaceId,
  });
};

beforeEach(async () => {
  db = migrated([ORG]);
  nowMs = Date.parse("2026-12-08T10:00:00.000Z");
  routeJobs = [];
  serviceJobs = [];
  slackCalls = [];
  steers = [];
  steerTaken = true;
  composed = composeWith({ db, infra: testInfra() });
  const workspace = await composed.services.workspaces.forOrg({
    clerkOrgId: ORG,
  });
  if (!workspace) {
    throw new Error("the test organisation is not allowed");
  }
  workspaceId = workspace.id;
  const owner = {
    kind: "user",
    userId: OWNER,
    via: "session",
    workspaceId,
  } as const;
  const { code } = await composed.services.machines.createEnrollToken(owner, {
    machineName: "box",
  });
  const machine = await composed.services.machines.enroll({
    code,
    singleUser: false,
  });
  if (!machine) {
    throw new Error("enrol failed");
  }
  machineAgentId = (
    await composed.services.agents.create(owner, {
      machineId: machine.machineId,
      model: "m",
      name: "Bruce",
      runtime: "machine",
    })
  ).id;
  cloudAgentId = (
    await composed.services.agents.create(owner, {
      model: "m",
      name: "Pia",
      runtime: "cloud",
    })
  ).id;
  await installApp(cloudAgentId);
  await link(DOM, SLACK_DOM);
  await link(MIA, SLACK_MIA);
  app = new Hono<AppEnv>();
  app.use("*", async (c, next) => {
    c.set("composed", composed);
    await next();
  });
  app.route(
    "/api/slack",
    slackRoutes({
      defer: (_c, job) => {
        routeJobs.push(job);
      },
    })
  );
  app.onError((_error, c) => c.text("error", 500));
});

const signed = async (body: string) => {
  const timestamp = String(Math.floor(nowMs / SECOND_MS));
  return {
    "X-Slack-Request-Timestamp": timestamp,
    "X-Slack-Signature": await signSlackBody({
      body,
      signingSecret: SECRET,
      timestamp,
    }),
  };
};

/** Runs the route's after-the-answer work, then the Slack calls it deferred. */
const settle = async () => {
  for (let round = 0; round < 5; round += 1) {
    const jobs = routeJobs.splice(0);
    const work = serviceJobs.splice(0);
    if (jobs.length === 0 && work.length === 0) {
      return;
    }
    // biome-ignore lint/performance/noAwaitInLoops: each round runs what the last one deferred
    await Promise.all([...jobs.map((job) => job()), ...work]);
  }
};

const sendEvent = async (event: Record<string, unknown>) => {
  const body = JSON.stringify({
    api_app_id: APP_ID,
    event: { channel: CHANNEL, team: TEAM, ...event },
    event_id: `Ev${String(event.ts)}`,
    team_id: TEAM,
    type: "event_callback",
  });
  const response = await app.request("/api/slack/events", {
    body,
    headers: { "Content-Type": "application/json", ...(await signed(body)) },
    method: "POST",
  });
  if (response.status !== OK) {
    throw new Error(`Slack route answered ${response.status}`);
  }
  return response;
};

/** Dom (or `user`) mentions the bot, which starts a run in a new thread. */
const mention = (user = SLACK_DOM) =>
  sendEvent({
    text: "<@U0BOT> summarise the launch notes",
    ts: THREAD_TS,
    type: "app_mention",
    user,
  });

/** A plain reply in the run's thread. */
const reply = (ts: string, text: string, user = SLACK_DOM) =>
  sendEvent({ text, thread_ts: THREAD_TS, ts, type: "message", user });

const clickStop = async (runId: string, slackUserId: string) => {
  const payload = {
    actions: [{ action_id: `ag_stop:${runId}`, type: "button" }],
    api_app_id: APP_ID,
    channel: { id: CHANNEL },
    container: { channel_id: CHANNEL, thread_ts: THREAD_TS },
    team: { id: TEAM },
    type: "block_actions",
    user: { id: slackUserId },
  };
  const body = `payload=${encodeURIComponent(JSON.stringify(payload))}`;
  const response = await app.request("/api/slack/interactions", {
    body,
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      ...(await signed(body)),
    },
    method: "POST",
  });
  if (response.status !== OK) {
    throw new Error(`Slack route answered ${response.status}`);
  }
  await settle();
};

const allRuns = () =>
  db.select().from(runRows).orderBy(asc(runRows.createdAt)).all();
const runRow = (runId: string) =>
  db.select().from(runRows).where(eq(runRows.id, runId)).get();
const callsTo = (method: string) =>
  slackCalls.filter((call) => call.method === method);
const runEvents = (runId: string) =>
  db
    .select()
    .from(eventRows)
    .where(eq(eventRows.runId, runId))
    .orderBy(asc(eventRows.id))
    .all();

/** Dom starts a run from Slack and it begins working, which posts the Stop message. */
const liveRun = async (user = SLACK_DOM): Promise<string> => {
  await mention(user);
  const [run] = allRuns();
  if (!run) {
    throw new Error("the mention started no run");
  }
  routeJobs = [];
  await composed.services.runs.claimRun(SYSTEM_PRINCIPAL, run.id);
  await settle();
  return run.id;
};

const stopButtons = () =>
  callsTo("chat.postMessage").filter((call) =>
    JSON.stringify(call.body.blocks ?? []).includes("ag_stop:")
  );

test("a run working in a Slack thread shows a Stop button there", async () => {
  const runId = await liveRun();

  expect(stopButtons()).toHaveLength(1);
  expect(stopButtons()[0]?.body).toMatchObject({
    channel: CHANNEL,
    thread_ts: THREAD_TS,
  });
  expect(JSON.stringify(stopButtons()[0]?.body.blocks)).toContain(
    `"action_id":"ag_stop:${runId}"`
  );
  expect(JSON.parse(runRow(runId)?.slackStopMessage ?? "null")).toEqual({
    appId: APP_ID,
    channel: CHANNEL,
    ts: STOP_TS,
  });
  // The post cleared the thread status in Slack, so it is shown again after it.
  const methods = slackCalls.map((call) => call.method);
  const posted = methods.findIndex(
    (method, index) =>
      method === "chat.postMessage" &&
      JSON.stringify(slackCalls[index]?.body.blocks ?? []).includes("ag_stop:")
  );
  expect(methods.slice(posted + 1)).toContain("assistant.threads.setStatus");
  expect(callsTo("assistant.threads.setStatus").at(-1)?.body).toMatchObject({
    channel_id: CHANNEL,
    status: "is thinking…",
    thread_ts: THREAD_TS,
  });
});

test("the linked person who clicks Stop cancels the run, and the message says who stopped it", async () => {
  const runId = await liveRun();

  await clickStop(runId, SLACK_DOM);

  expect(runRow(runId)?.status).toBe("cancelled");
  const cancelled = runEvents(runId).find(
    (event) => event.type === "run.cancelled"
  );
  expect(cancelled).toMatchObject({ actorId: DOM, actorKind: "user" });
  const update = callsTo("chat.update").at(-1);
  expect(update?.body).toMatchObject({
    channel: CHANNEL,
    text: "Stopped by Dom.",
    ts: STOP_TS,
  });
  expect(JSON.stringify(update?.body.blocks)).not.toContain("ag_stop");
  expect(callsTo("chat.postEphemeral")).toEqual([]);
});

test("an unlinked Slack user's click is refused and the run keeps working", async () => {
  const runId = await liveRun();

  await clickStop(runId, SLACK_STRANGER);

  expect(runRow(runId)?.status).toBe("running");
  expect(callsTo("chat.postEphemeral")).toEqual([
    {
      body: expect.objectContaining({
        channel: CHANNEL,
        text: CANT_STOP,
        thread_ts: THREAD_TS,
        user: SLACK_STRANGER,
      }),
      method: "chat.postEphemeral",
    },
  ]);
  expect(callsTo("chat.update")).toEqual([]);
});

test("a member who cannot see the run's private session is refused, as on the web", async () => {
  // A DM with the bot opens a private session that only Dom sees.
  await sendEvent({
    channel: "D0DM",
    channel_type: "im",
    text: "check my calendar",
    ts: THREAD_TS,
    type: "message",
    user: SLACK_DOM,
  });
  const [run] = allRuns();
  if (!run) {
    throw new Error("the DM started no run");
  }
  routeJobs = [];
  await composed.services.runs.claimRun(SYSTEM_PRINCIPAL, run.id);
  await settle();

  await clickStop(run.id, SLACK_MIA);

  expect(runRow(run.id)?.status).toBe("running");
  expect(callsTo("chat.postEphemeral").at(-1)?.body).toMatchObject({
    text: CANT_STOP,
    user: SLACK_MIA,
  });
});

test("the Stop message goes when the run finishes, and a late click does nothing harmful", async () => {
  const runId = await liveRun();
  await composed.services.runs.completeRun(SYSTEM_PRINCIPAL, runId, {
    status: "done",
    text: "Here is the summary.",
  });
  await settle();
  expect(callsTo("chat.delete")).toEqual([
    { body: { channel: CHANNEL, ts: STOP_TS }, method: "chat.delete" },
  ]);
  const finished = runRow(runId)?.status;

  await clickStop(runId, SLACK_DOM);
  await clickStop(runId, SLACK_DOM);

  expect(runRow(runId)?.status).toBe(finished);
  expect(
    runEvents(runId).filter((event) => event.type === "run.cancelled")
  ).toEqual([]);
  expect(callsTo("chat.postEphemeral")).toEqual([]);
  expect(callsTo("chat.update")).toEqual([]);
});

test("a second click after a stop changes nothing", async () => {
  const runId = await liveRun();
  await clickStop(runId, SLACK_DOM);
  const eventsAfterStop = runEvents(runId).length;

  const updatesAfterStop = callsTo("chat.update").length;

  await clickStop(runId, SLACK_DOM);

  expect(runRow(runId)?.status).toBe("cancelled");
  expect(runEvents(runId)).toHaveLength(eventsAfterStop);
  expect(callsTo("chat.postEphemeral")).toEqual([]);
  // The message keeps saying who stopped the run.
  expect(callsTo("chat.update")).toHaveLength(updatesAfterStop);
});

test("a click on a Stop button of another agent's run is ignored", async () => {
  const runId = await liveRun();
  // The same Slack app now belongs to another agent.
  await db.update(slackApps).set({ agentId: machineAgentId });

  await clickStop(runId, SLACK_DOM);

  expect(runRow(runId)?.status).toBe("running");
});

test("Dom's reply in the thread of his running run is steered into it on a runtime that steers", async () => {
  const runId = await liveRun();
  const runsBefore = allRuns().length;

  await reply("1789171302.000300", "use the Q4 notes instead");
  await settle();

  expect(allRuns()).toHaveLength(runsBefore);
  expect(steers).toEqual([
    expect.objectContaining({
      runId,
      text: expect.stringContaining("use the Q4 notes instead"),
    }),
  ]);
  const steered = runEvents(runId).findLast(
    (event) => event.type === "message.user"
  );
  expect(JSON.parse(steered?.payload ?? "{}")).toMatchObject({
    steered: true,
    text: expect.stringContaining("use the Q4 notes instead"),
  });
  expect(runEvents(runId).map((event) => event.type)).toContain(
    "slack.received"
  );
  expect(
    db
      .select()
      .from(slackEventsSeen)
      .all()
      .map((row) => row.runId)
  ).toEqual([runId, runId]);
});

test("a retried Slack event steers once", async () => {
  await liveRun();

  await reply("1789171302.000300", "use the Q4 notes instead");
  await reply("1789171302.000300", "use the Q4 notes instead");
  await settle();

  expect(steers).toHaveLength(1);
});

test("a steer the runtime refuses is queued as the thread's next run", async () => {
  steerTaken = false;
  const runId = await liveRun();

  await reply("1789171302.000300", "and then the budget");

  expect(steers).toHaveLength(1);
  const [, queued] = allRuns();
  expect(queued).toMatchObject({
    onBehalfOfUserId: DOM,
    sessionId: runRow(runId)?.sessionId,
    status: "queued",
  });
  expect(
    runEvents(runId).filter((event) => event.type === "message.user")
  ).toHaveLength(1);
});

test("another member's reply is queued as their own run, never steered into Dom's", async () => {
  const runId = await liveRun();

  await reply("1789171302.000300", "<@U0BOT> also check the budget", SLACK_MIA);

  expect(steers).toEqual([]);
  const [, queued] = allRuns();
  expect(queued).toMatchObject({
    onBehalfOfUserId: MIA,
    sessionId: runRow(runId)?.sessionId,
    status: "queued",
  });
});

test("a reply in the thread of a machine run is queued when its daemon does not take steers", async () => {
  await installApp(machineAgentId);
  const runId = await liveRun();

  await reply("1789171302.000300", "use the Q4 notes instead");

  expect(steers).toEqual([]);
  const [, queued] = allRuns();
  expect(queued).toMatchObject({
    agentId: machineAgentId,
    onBehalfOfUserId: DOM,
    sessionId: runRow(runId)?.sessionId,
    status: "queued",
  });
  expect(runRow(runId)?.status).toBe("running");
});

const postedTexts = () =>
  callsTo("chat.postMessage").map((call) => String(call.body.text ?? ""));

test("a failed run says so in its thread, with the error", async () => {
  const runId = await liveRun();

  await composed.services.runs.completeRun(SYSTEM_PRINCIPAL, runId, {
    error: "The model provider refused the request.\nstack trace here",
    status: "failed",
  });
  await settle();

  expect(callsTo("chat.postMessage").at(-1)?.body).toMatchObject({
    channel: CHANNEL,
    text: "I couldn't finish this. The model provider refused the request. Reply in this thread to have me carry on.",
    thread_ts: THREAD_TS,
  });
  expect(callsTo("chat.delete")).toHaveLength(1);
});

test("a run stopped by its turn limit says so in its thread", async () => {
  const runId = await liveRun();

  await composed.services.runs.completeRun(SYSTEM_PRINCIPAL, runId, {
    status: "failed",
    stop: { kind: "turn_limit", limit: 30 },
  });
  await settle();

  expect(postedTexts().at(-1)).toBe(
    "I couldn't finish this. Stopped after 30 turns, the agent's limit. Reply in this thread to have me carry on."
  );
});

test("a finished or cancelled run posts no failure note", async () => {
  const done = await liveRun();
  await composed.services.runs.completeRun(SYSTEM_PRINCIPAL, done, {
    status: "done",
    text: "Here is the summary.",
  });
  await settle();
  await clickStop(done, SLACK_DOM);

  expect(postedTexts().filter((text) => text.startsWith("I couldn't"))).toEqual(
    []
  );
});

test("a mention that waits behind the agent's running task is told how many are ahead", async () => {
  await liveRun();

  await sendEvent({
    text: "<@U0BOT> draft the invite",
    ts: "1789171400.000100",
    type: "app_mention",
    user: SLACK_MIA,
  });
  await settle();

  const [, queued] = allRuns();
  expect(queued?.status).not.toBe("running");
  expect(callsTo("chat.postMessage").at(-1)?.body).toMatchObject({
    channel: CHANNEL,
    text: "Queued: 1 task ahead of this one. I'll start on it as soon as I'm free.",
    thread_ts: "1789171400.000100",
  });
  // The post cleared the thread status, so the queued status follows it.
  expect(callsTo("assistant.threads.setStatus").at(-1)?.body).toMatchObject({
    status: "is queued…",
    thread_ts: "1789171400.000100",
  });
});

test("a mention gets no queued note when the agent has a free slot", async () => {
  await composed.services.agents.update(
    { kind: "user", userId: OWNER, via: "session", workspaceId },
    cloudAgentId,
    { liveRunLimit: 2 }
  );
  await liveRun();

  await sendEvent({
    text: "<@U0BOT> draft the invite",
    ts: "1789171400.000100",
    type: "app_mention",
    user: SLACK_MIA,
  });
  await settle();

  expect(postedTexts().filter((text) => text.startsWith("Queued"))).toEqual([]);
});

test("a follow-up queued behind its own thread's run counts that run as ahead", async () => {
  steerTaken = false;
  await liveRun();

  await reply("1789171302.000300", "and then the budget");
  await settle();

  expect(postedTexts().at(-1)).toBe(
    "Queued: 1 task ahead of this one. I'll start on it as soon as I'm free."
  );
});
