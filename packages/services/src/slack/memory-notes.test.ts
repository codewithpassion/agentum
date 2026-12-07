import { beforeEach, expect, test } from "bun:test";
import { memoryChanges } from "@repo/db/schema/memory";
import { runs } from "@repo/db/schema/runs";
import { slackApps } from "@repo/db/schema/slack";
import { identityLinks } from "@repo/db/schema/workspaces";
import type { LearnLevel } from "@repo/db/shared";
import { eq } from "drizzle-orm";
import { encryptSecret, importSecretsKey } from "../crypto.ts";
import {
  AGENT,
  makeWorld,
  OWNER,
  person,
  RUN,
  run,
  USER_A,
  USER_B,
  WORKSPACE,
  type World,
} from "../memory/test-world.ts";
import { slackSecretBinding } from "./apps.ts";
import type { SlackFetch } from "./client.ts";
import { parseMemoryClick } from "./memory-cards.ts";
import { createSlackMemoryNotes } from "./memory-notes.ts";
import { createSlackRequests, type InteractResult } from "./requests.ts";
import { signSlackBody } from "./signature.ts";

const TEAM = "T0TEAM";
const APP_ID = "A0APP";
const APP_ROW = "sa1";
const BOT_TOKEN = "xoxb-test";
const SIGNING_SECRET = "signing-test";
const SECRETS_KEY = Buffer.from(new Uint8Array(32).fill(7)).toString("base64");
const SLACK_API = "https://slack.com/api/";
const DM_CHANNEL = "D0DM";
const POSTED_TS = "1700000000.000200";
const THREAD_CHANNEL = "C0CHAN";
const THREAD_TS = "1700000000.000100";
const OWNER_SLACK = "U0OWNER";
const USER_A_SLACK = "U0USERA";
const USER_B_SLACK = "U0USERB";
const MS_PER_SECOND = 1000;

interface Recorded {
  body: Record<string, unknown> | null;
  url: string;
}

let calls: Recorded[];
let world: World;
let requests: ReturnType<typeof createSlackRequests>;

const slackFetch: SlackFetch = (url, init) => {
  const body =
    typeof init.body === "string"
      ? (JSON.parse(init.body) as Record<string, unknown>)
      : null;
  calls.push({ body, url });
  const method = url.replace(SLACK_API, "");
  if (method === "chat.postMessage") {
    return Promise.resolve(Response.json({ ok: true, ts: POSTED_TS }));
  }
  if (method === "conversations.open") {
    const users = String(body?.users);
    return Promise.resolve(
      Response.json({ channel: { id: `${DM_CHANNEL}_${users}` }, ok: true })
    );
  }
  return Promise.resolve(Response.json({ ok: true }));
};

const callsTo = (method: string) =>
  calls.filter((call) => call.url === `${SLACK_API}${method}`);

const setLevel = async (learnLevel: LearnLevel) => {
  await world.service.rules.set(person(OWNER), {
    agentId: AGENT,
    rules: {
      dreamSchedule: "nightly",
      learnLevel,
      never: [],
      remember: [],
      shareWithTeam: true,
    },
  });
};

const link = (clerkUserId: string, slackUserId: string) =>
  world.db
    .insert(identityLinks)
    .values({
      clerkUserId,
      createdAt: new Date().toISOString(),
      email: `${clerkUserId}@example.com`,
      externalUserId: slackUserId,
      id: `link-${slackUserId}`,
      provider: "slack",
      teamId: TEAM,
      workspaceId: WORKSPACE,
    })
    .run();

const note = {
  agentId: AGENT,
  kind: "people",
  text: "Mia wants Docs",
} as const;

const rowOf = (id: string) =>
  world.db.select().from(memoryChanges).where(eq(memoryChanges.id, id)).get();

const signedClick = async (
  changeId: string,
  slackUserId: string,
  decision = "approve"
) => {
  const payload = {
    actions: [{ action_id: `ag_mem:${changeId}:${decision}` }],
    api_app_id: APP_ID,
    channel: { id: DM_CHANNEL },
    team: { id: TEAM },
    type: "block_actions",
    user: { id: slackUserId },
  };
  const rawBody = `payload=${encodeURIComponent(JSON.stringify(payload))}`;
  const timestamp = String(
    Math.floor(world.clock.now().getTime() / MS_PER_SECOND)
  );
  return {
    rawBody,
    signature: await signSlackBody({
      body: rawBody,
      signingSecret: SIGNING_SECRET,
      timestamp,
    }),
    timestamp,
  };
};

const runAfter = async (result: InteractResult) => {
  if (result.kind !== "accepted") {
    throw new Error(`expected accepted, got ${result.kind}`);
  }
  await result.after?.();
};

beforeEach(async () => {
  calls = [];
  // The memory service is built inside the world, so the Slack side reaches it lazily.
  let notes: ReturnType<typeof createSlackMemoryNotes> | undefined;
  world = makeWorld({
    onHeldChange: (event) => notes?.onHeldChange(event) ?? Promise.resolve(),
  });
  const built = world;
  notes = createSlackMemoryNotes({
    clock: world.clock,
    db: world.db,
    fetch: slackFetch,
    memory: {
      decide: (principal, input) => built.service.decide(principal, input),
    },
    secretsKey: SECRETS_KEY,
  });
  requests = createSlackRequests({
    clock: world.clock,
    db: world.db,
    events: { append: () => Promise.reject(new Error("not used")) },
    fetch: slackFetch,
    memoryNotes: notes,
    requests: {
      answer: () => Promise.reject(new Error("not used")),
      answerDecisions: () => Promise.reject(new Error("not used")),
      cancel: () => Promise.reject(new Error("not used")),
      outcome: () => Promise.reject(new Error("not used")),
    },
    secretsKey: SECRETS_KEY,
  });
  const key = await importSecretsKey(SECRETS_KEY);
  const ref = { id: APP_ROW, workspaceId: WORKSPACE };
  world.db
    .insert(slackApps)
    .values({
      agentId: AGENT,
      appId: APP_ID,
      botToken: await encryptSecret(
        key,
        slackSecretBinding(ref, "bot_token"),
        BOT_TOKEN
      ),
      botUserId: "U0BOT",
      createdAt: new Date().toISOString(),
      id: ref.id,
      signingSecret: await encryptSecret(
        key,
        slackSecretBinding(ref, "signing_secret"),
        SIGNING_SECRET
      ),
      status: "installed",
      teamId: TEAM,
      workspaceId: WORKSPACE,
    })
    .run();
  link(OWNER, OWNER_SLACK);
  link(USER_A, USER_A_SLACK);
  link(USER_B, USER_B_SLACK);
});

test("a note held under ask_first is DMed to the agent's owner with Approve and Reject", async () => {
  await setLevel("ask_first");
  const held = await world.service.add(run(RUN.room), note);

  expect(callsTo("conversations.open").map((call) => call.body?.users)).toEqual(
    [OWNER_SLACK]
  );
  const [posted] = callsTo("chat.postMessage");
  expect(posted?.body?.channel).toBe(`${DM_CHANNEL}_${OWNER_SLACK}`);
  const blocks = JSON.stringify(posted?.body?.blocks);
  expect(blocks).toContain("wants to remember");
  expect(blocks).toContain("Mia wants Docs");
  expect(blocks).toContain(`ag_mem:${held.id}:approve`);
  expect(blocks).toContain(`ag_mem:${held.id}:reject`);
  expect(JSON.parse(rowOf(held.id)?.slackMessage ?? "null")).toEqual({
    appId: APP_ID,
    channel: `${DM_CHANNEL}_${OWNER_SLACK}`,
    ts: POSTED_TS,
  });
});

test("nothing goes to Slack when the note applies", async () => {
  await setLevel("tell_after");
  await world.service.add(run(RUN.web), note);

  expect(calls).toEqual([]);
});

const startInThread = (onBehalfOfUserId: string) =>
  world.db
    .update(runs)
    .set({
      onBehalfOfUserId,
      reply: JSON.stringify({
        channel: THREAD_CHANNEL,
        kind: "slack",
        teamId: TEAM,
        threadTs: THREAD_TS,
      }),
    })
    .where(eq(runs.id, RUN.room))
    .run();

test("a note from a run the owner started in a Slack thread is posted in that thread", async () => {
  await setLevel("ask_first");
  startInThread(OWNER);

  await world.service.add(run(RUN.room), note);

  expect(callsTo("conversations.open")).toEqual([]);
  const [posted] = callsTo("chat.postMessage");
  expect(posted?.body?.channel).toBe(THREAD_CHANNEL);
  expect(posted?.body?.thread_ts).toBe(THREAD_TS);
});

test("a shared note from a thread another member started goes to the owner's DM, since only the owner may decide it", async () => {
  await setLevel("ask_first");
  startInThread(USER_B);

  await world.service.add(run(RUN.room), note);

  expect(callsTo("conversations.open").map((call) => call.body?.users)).toEqual(
    [OWNER_SLACK]
  );
  const [posted] = callsTo("chat.postMessage");
  expect(posted?.body?.channel).toBe(`${DM_CHANNEL}_${OWNER_SLACK}`);
  expect(posted?.body?.thread_ts).toBeUndefined();
});

test("a private note goes by DM to the person it belongs to, never to the owner", async () => {
  await setLevel("ask_first");
  const held = await world.service.add(run(RUN.privateA), note);

  expect(held.userScope).toBe(USER_A);
  expect(callsTo("conversations.open").map((call) => call.body?.users)).toEqual(
    [USER_A_SLACK]
  );
  expect(
    JSON.stringify(callsTo("chat.postMessage")[0]?.body?.blocks)
  ).toContain("A private note");
});

test("the owner's Approve click in Slack applies the note and closes the card", async () => {
  await setLevel("ask_first");
  const held = await world.service.add(run(RUN.room), note);

  await runAfter(
    await requests.interact(await signedClick(held.id, OWNER_SLACK))
  );

  expect(rowOf(held.id)?.status).toBe("applied");
  expect(
    await world.service.list(person(OWNER), { agentId: AGENT })
  ).toMatchObject([{ id: held.noteId }]);
  const [update] = callsTo("chat.update");
  expect(update?.body?.ts).toBe(POSTED_TS);
  expect(JSON.stringify(update?.body?.blocks)).toContain("Approved");
  expect(JSON.stringify(update?.body?.blocks)).not.toContain("ag_mem:");
});

test("a member who is not the owner gets a private refusal and the note stays held", async () => {
  await setLevel("ask_first");
  const held = await world.service.add(run(RUN.room), note);

  await runAfter(
    await requests.interact(await signedClick(held.id, USER_B_SLACK))
  );

  expect(rowOf(held.id)?.status).toBe("held");
  const [ephemeral] = callsTo("chat.postEphemeral");
  expect(ephemeral?.body?.user).toBe(USER_B_SLACK);
  expect(ephemeral?.body?.text).toBe("You can't decide this one.");
  expect(callsTo("chat.update")).toEqual([]);
});

test("a Slack user with no Agentum link cannot decide", async () => {
  await setLevel("ask_first");
  const held = await world.service.add(run(RUN.room), note);

  await runAfter(
    await requests.interact(await signedClick(held.id, "U0NOBODY"))
  );

  expect(rowOf(held.id)?.status).toBe("held");
  expect(callsTo("chat.postEphemeral")).toHaveLength(1);
});

test("a click with a bad signature is refused before anything is read", async () => {
  await setLevel("ask_first");
  const held = await world.service.add(run(RUN.room), note);
  const signed = await signedClick(held.id, OWNER_SLACK);

  const result = await requests.interact({
    ...signed,
    signature: `v0=${"0".repeat(64)}`,
  });

  expect(result.kind).toBe("unauthorized");
  expect(rowOf(held.id)?.status).toBe("held");
});

test("a change of another agent is not this app's to decide", async () => {
  await setLevel("ask_first");
  const held = await world.service.add(run(RUN.room), note);
  world.db
    .update(slackApps)
    .set({ agentId: "agent_other" })
    .where(eq(slackApps.id, APP_ROW))
    .run();

  const result = await requests.interact(
    await signedClick(held.id, OWNER_SLACK)
  );

  expect(result).toEqual({ kind: "accepted" });
  expect(rowOf(held.id)?.status).toBe("held");
});

test("a note rejected in the web closes its Slack card", async () => {
  await setLevel("ask_first");
  const held = await world.service.add(run(RUN.room), note);

  await world.service.decide(person(OWNER), {
    changeId: held.id,
    decision: "reject",
  });

  const [update] = callsTo("chat.update");
  expect(update?.body?.channel).toBe(`${DM_CHANNEL}_${OWNER_SLACK}`);
  expect(JSON.stringify(update?.body?.blocks)).toContain("Rejected");
});

test("parseMemoryClick reads only memory card buttons", () => {
  const click = (actionId: string) => ({ actions: [{ action_id: actionId }] });
  expect(parseMemoryClick(click("ag_mem:c1:approve"))).toEqual({
    changeId: "c1",
    decision: "approve",
  });
  expect(parseMemoryClick(click("ag_mem:c1:reject"))).toEqual({
    changeId: "c1",
    decision: "reject",
  });
  expect(parseMemoryClick(click("ag_req:q1:deny"))).toBeNull();
  expect(parseMemoryClick(click("ag_mem:c1:always"))).toBeNull();
  expect(parseMemoryClick(click("ag_mem:c1:approve:x"))).toBeNull();
  expect(parseMemoryClick({})).toBeNull();
});
