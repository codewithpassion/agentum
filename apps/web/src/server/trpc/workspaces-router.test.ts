import { beforeEach, expect, test } from "bun:test";
import { sqliteAtomic } from "@repo/db/atomic";
import { artifacts } from "@repo/db/schema/artifacts";
import { workspaces } from "@repo/db/schema/workspaces";
import { migrated } from "@repo/db/test-db";
import { memoryFileBlobs } from "@repo/services/files/memory";
import { noopRelay } from "@repo/services/machines/types";
import { systemClock } from "@repo/services/runs/types";
import { eq } from "drizzle-orm";
import { type Composed, composeWith, type Infra } from "../compose.ts";
import { buildContext } from "./build-context.ts";
import { appRouter } from "./router.ts";

let db: ReturnType<typeof migrated>;
let made: { createdBy: string; name: string }[];
let invited: { clerkOrgId: string; redirectUrl: string; role: string }[];

beforeEach(() => {
  db = migrated(["org_a"]);
  made = [];
  invited = [];
});

const infra = (): Infra => {
  const store = new Map<string, string>();
  return {
    atomic: sqliteAtomic(db),
    blobs: {
      get: (key) => Promise.resolve(store.get(key) ?? null),
      put: (key, body) => {
        store.set(key, body);
        return Promise.resolve();
      },
    },
    clock: systemClock,
    devFakeRuntime: true,
    fileBlobs: memoryFileBlobs(),
    organizations: {
      create: (input) => {
        made.push(input);
        return Promise.resolve({ id: `org_new_${made.length}` });
      },
      invite: ({ clerkOrgId, redirectUrl, role }) => {
        invited.push({ clerkOrgId, redirectUrl, role });
        return Promise.resolve("invited");
      },
      remove: () => Promise.resolve(),
    },
    publicBaseUrl: "https://app.test",
    relay: noopRelay,
    userOrganizations: () =>
      Promise.resolve([
        { clerkOrgId: "org_a", role: "org:admin" },
        { clerkOrgId: "org_other_app", role: "org:member" },
      ]),
  };
};

const callerFor = async (session: {
  orgId?: string | null;
  orgRole?: string | null;
  userId: string | null;
}) => {
  const composed: Composed = composeWith({ db, infra: infra() });
  return appRouter.createCaller(await buildContext({ composed, session }));
};

test("mine answers a signed-in person with no active organisation, leaving out orgs with no row", async () => {
  const caller = await callerFor({ userId: "user_1" });
  const mine = await caller.workspaces.mine();
  expect(mine.map((entry) => [entry.clerkOrgId, entry.role])).toEqual([
    ["org_a", "org:admin"],
  ]);
});

test("mine answers 401 when signed out", async () => {
  const caller = await callerFor({ userId: null });
  await expect(caller.workspaces.mine()).rejects.toMatchObject({
    code: "UNAUTHORIZED",
  });
});

test("hasWorkspace answers for an org with and without a row, to a person with no active organisation", async () => {
  const caller = await callerFor({ userId: "user_1" });
  expect(await caller.workspaces.hasWorkspace({ org: "org_a" })).toEqual({
    exists: true,
  });
  expect(
    await caller.workspaces.hasWorkspace({ org: "org_other_app" })
  ).toEqual({ exists: false });
});

test("hasWorkspace answers 401 when signed out", async () => {
  const caller = await callerFor({ userId: null });
  await expect(
    caller.workspaces.hasWorkspace({ org: "org_a" })
  ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
});

test("create makes a workspace for an admin and returns its org id", async () => {
  const caller = await callerFor({
    orgId: "org_a",
    orgRole: "org:admin",
    userId: "user_1",
  });
  expect(await caller.workspaces.create({ name: " Fresh " })).toEqual({
    clerkOrgId: "org_new_1",
  });
  expect(made).toEqual([{ createdBy: "user_1", name: "Fresh" }]);
});

test("create answers FORBIDDEN to a non-admin and BAD_REQUEST to a blank name", async () => {
  const member = await callerFor({
    orgId: "org_a",
    orgRole: "org:member",
    userId: "user_2",
  });
  await expect(member.workspaces.create({ name: "X" })).rejects.toMatchObject({
    code: "FORBIDDEN",
  });
  const admin = await callerFor({
    orgId: "org_a",
    orgRole: "org:admin",
    userId: "user_1",
  });
  await expect(admin.workspaces.create({ name: "  " })).rejects.toMatchObject({
    code: "BAD_REQUEST",
  });
  expect(made).toEqual([]);
});

test("invite emails an invitation from the caller's workspace, for an admin only", async () => {
  const admin = await callerFor({
    orgId: "org_a",
    orgRole: "org:admin",
    userId: "user_1",
  });
  expect(
    await admin.workspaces.invite({
      email: "new@example.com",
      role: "org:member",
    })
  ).toEqual({ email: "new@example.com" });
  expect(invited).toEqual([
    {
      clerkOrgId: "org_a",
      redirectUrl: "https://app.test/accept-invitation?org=org_a",
      role: "org:member",
    },
  ]);
  const member = await callerFor({
    orgId: "org_a",
    orgRole: "org:member",
    userId: "user_2",
  });
  await expect(
    member.workspaces.invite({ email: "new@example.com", role: "org:member" })
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  await expect(
    admin.workspaces.invite({ email: "nope", role: "org:member" })
  ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  expect(invited).toHaveLength(1);
});

test("setTimezone changes the workspace zone for an admin and refuses a member", async () => {
  const admin = await callerFor({
    orgId: "org_a",
    orgRole: "org:admin",
    userId: "user_1",
  });
  expect(
    await admin.workspaces.setTimezone({ timezone: " Australia/Sydney " })
  ).toEqual({ timezone: "Australia/Sydney" });
  const [row] = db
    .select({ timezone: workspaces.timezone })
    .from(workspaces)
    .where(eq(workspaces.clerkOrgId, "org_a"))
    .all();
  expect(row?.timezone).toBe("Australia/Sydney");

  const member = await callerFor({
    orgId: "org_a",
    orgRole: "org:member",
    userId: "user_2",
  });
  await expect(
    member.workspaces.setTimezone({ timezone: "Europe/Paris" })
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  await expect(
    admin.workspaces.setTimezone({ timezone: "Not/AZone" })
  ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  const [after] = db
    .select({ timezone: workspaces.timezone })
    .from(workspaces)
    .where(eq(workspaces.clerkOrgId, "org_a"))
    .all();
  expect(after?.timezone).toBe("Australia/Sydney");
});

test("setTimezone answers 401 when signed out", async () => {
  const caller = await callerFor({ userId: null });
  await expect(
    caller.workspaces.setTimezone({ timezone: "UTC" })
  ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
});

test("timezone reads the workspace zone for an admin and a member, and answers 401 when signed out", async () => {
  const admin = await callerFor({
    orgId: "org_a",
    orgRole: "org:admin",
    userId: "user_1",
  });
  expect(await admin.workspaces.timezone()).toEqual({ timezone: "UTC" });
  await admin.workspaces.setTimezone({ timezone: "Australia/Sydney" });

  const member = await callerFor({
    orgId: "org_a",
    orgRole: "org:member",
    userId: "user_2",
  });
  expect(await member.workspaces.timezone()).toEqual({
    timezone: "Australia/Sydney",
  });
  expect(await admin.workspaces.timezone()).toEqual({
    timezone: "Australia/Sydney",
  });

  const signedOut = await callerFor({ userId: null });
  await expect(signedOut.workspaces.timezone()).rejects.toMatchObject({
    code: "UNAUTHORIZED",
  });
});

// artifacts.locate lives on the artifacts router but rests on the same
// membership lookup as `mine`, so it is tested with this composed setup.
const artifactIn = (workspaceId: string) => {
  const id = crypto.randomUUID();
  const at = new Date().toISOString();
  db.insert(artifacts)
    .values({
      audience: "workspace",
      createdAt: at,
      createdById: "user_owner",
      createdByKind: "user",
      id,
      kind: "page",
      title: "Report",
      updatedAt: at,
      workspaceId,
    })
    .run();
  return id;
};

test("locate gives a member with another org active the artifact's org", async () => {
  const artifactId = artifactIn("ws_org_a");
  const caller = await callerFor({ orgId: "org_other_app", userId: "user_1" });
  expect(await caller.artifacts.locate({ artifactId })).toEqual({
    clerkOrgId: "org_a",
    name: "org_a",
  });
});

test("locate answers null for an artifact in a workspace the person is not in, and for an unknown id", async () => {
  db.insert(workspaces)
    .values({
      clerkOrgId: "org_theirs",
      createdAt: new Date().toISOString(),
      id: "ws_org_theirs",
      name: "Theirs",
      timezone: "UTC",
    })
    .run();
  const caller = await callerFor({ userId: "user_1" });
  expect(
    await caller.artifacts.locate({ artifactId: artifactIn("ws_org_theirs") })
  ).toBeNull();
  expect(
    await caller.artifacts.locate({ artifactId: crypto.randomUUID() })
  ).toBeNull();
});

test("locate answers 401 when signed out", async () => {
  const caller = await callerFor({ userId: null });
  await expect(
    caller.artifacts.locate({ artifactId: crypto.randomUUID() })
  ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
});
