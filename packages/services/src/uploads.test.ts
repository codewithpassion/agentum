import { expect, test } from "bun:test";
import type { Clock } from "./runs/types.ts";
import {
  createUploadsService,
  memoryUploadBlobs,
  UPLOAD_MAX_BYTES,
  UPLOAD_TTL_MS,
} from "./uploads.ts";
import type { Principal } from "./workspaces.ts";

const user: Principal = {
  kind: "user",
  userId: "user_1",
  via: "oauth",
  workspaceId: "ws_a",
};
const otherUser: Principal = { ...user, userId: "user_2" };
const otherWorkspace: Principal = { ...user, workspaceId: "ws_b" };
const run: Principal = {
  agentId: "agent_1",
  kind: "run",
  runId: "run_1",
  workspaceId: "ws_a",
};

const setup = () => {
  let now = Date.UTC(2026, 11, 16);
  const clock: Clock = {
    now: () => new Date(now),
    sleep: () => Promise.resolve(),
  };
  const blobs = memoryUploadBlobs();
  const uploads = createUploadsService({ blobs, clock, signingKey: "k1" });
  return {
    advance: (ms: number) => {
      now += ms;
    },
    blobs,
    uploads,
  };
};

const bytes = new Uint8Array([1, 2, 3]);

test("the issuer takes back what was stored, once", async () => {
  const { blobs, uploads } = setup();
  const issued = await uploads.issue(user);
  expect(issued.token.startsWith("ag_upl_")).toBe(true);
  expect(issued.maxBytes).toBe(UPLOAD_MAX_BYTES);
  expect(await uploads.store(issued.token, bytes)).toEqual({
    uploadId: issued.uploadId,
  });
  expect([...blobs.objects.keys()]).toEqual([
    `uploads/ws_a/${issued.uploadId}`,
  ]);
  expect(await uploads.take(user, issued.uploadId)).toEqual(bytes);
  expect(blobs.objects.size).toBe(0);
  await expect(uploads.take(user, issued.uploadId)).rejects.toThrow(
    "No upload"
  );
});

test("a run's upload is the run's alone", async () => {
  const { uploads } = setup();
  const issued = await uploads.issue(run);
  await uploads.store(issued.token, bytes);
  await expect(uploads.take(user, issued.uploadId)).rejects.toThrow(
    "No upload"
  );
  expect(await uploads.take(run, issued.uploadId)).toEqual(bytes);
});

test("another person or workspace cannot take an upload", async () => {
  const { uploads } = setup();
  const issued = await uploads.issue(user);
  await uploads.store(issued.token, bytes);
  await expect(uploads.take(otherUser, issued.uploadId)).rejects.toThrow(
    "No upload"
  );
  await expect(uploads.take(otherWorkspace, issued.uploadId)).rejects.toThrow(
    "No upload"
  );
  expect(await uploads.take(user, issued.uploadId)).toEqual(bytes);
});

test("a tampered or foreign-key token stores nothing", async () => {
  const { blobs, uploads } = setup();
  const issued = await uploads.issue(user);
  const [payload, mac] = issued.token.split(".");
  const flipped = `${payload}.${mac?.startsWith("A") ? "B" : "A"}${mac?.slice(1)}`;
  expect(await uploads.store(flipped, bytes)).toBeNull();
  const other = createUploadsService({
    blobs,
    clock: { now: () => new Date(), sleep: () => Promise.resolve() },
    signingKey: "k2",
  });
  expect(await other.store(issued.token, bytes)).toBeNull();
  expect(await uploads.store("ag_upl_garbage", bytes)).toBeNull();
  expect(blobs.objects.size).toBe(0);
});

test("an expired token stores nothing, and an expired slot is refused", async () => {
  const { advance, blobs, uploads } = setup();
  const late = await uploads.issue(user);
  advance(UPLOAD_TTL_MS + 1);
  expect(await uploads.store(late.token, bytes)).toBeNull();
  expect(blobs.objects.size).toBe(0);

  const stale = await uploads.issue(user);
  await uploads.store(stale.token, bytes);
  advance(UPLOAD_TTL_MS + 1);
  await expect(uploads.take(user, stale.uploadId)).rejects.toThrow("No upload");
});

test("a body over the limit is refused", async () => {
  const { uploads } = setup();
  const issued = await uploads.issue(user);
  await expect(
    uploads.store(issued.token, new Uint8Array(UPLOAD_MAX_BYTES + 1))
  ).rejects.toThrow("too big");
});

test("a machine cannot stage an upload", async () => {
  const { uploads } = setup();
  await expect(
    uploads.issue({ kind: "machine", machineId: "m1", workspaceId: "ws_a" })
  ).rejects.toThrow("Only a person or a run");
});
