import { beforeEach, expect, test } from "bun:test";
import { sqliteAtomic } from "@repo/db/atomic";
import { migrated } from "@repo/db/test-db";
import type { UploadSlot } from "@repo/mcp/ports";
import { createAgentumMcpServer } from "@repo/mcp/server";
import { connectClient } from "@repo/mcp/testing";
import { memoryFileBlobs } from "@repo/services/files/memory";
import { noopRelay } from "@repo/services/machines/types";
import { systemClock } from "@repo/services/runs/types";
import type { Principal } from "@repo/services/workspaces";
import { Hono } from "hono";
import { type Composed, composeWith } from "../compose.ts";
import type { AppEnv } from "../routes/groups.ts";
import { uploadRoutes } from "../routes/uploads.ts";
import { createMcpPorts } from "./ports.ts";

const BASE = "https://agentum.example";

let composed: Composed;
let person: Extract<Principal, { kind: "user" }>;
let app: Hono<AppEnv>;

const compose = (runTokenKey?: string) => {
  const db = migrated(["org_a"]);
  const store = new Map<string, string>();
  return composeWith({
    db,
    infra: {
      atomic: sqliteAtomic(db),
      blobs: {
        get: (key) => Promise.resolve(store.get(key) ?? null),
        put: (key, body) => {
          store.set(key, body);
          return Promise.resolve();
        },
      },
      clock: { now: () => new Date(), sleep: systemClock.sleep },
      devFakeRuntime: true,
      fileBlobs: memoryFileBlobs(),
      relay: noopRelay,
      ...(runTokenKey ? { runTokenKey } : {}),
    },
  });
};

beforeEach(async () => {
  composed = compose("a2V5LWZvci10ZXN0cw==");
  const workspace = await composed.services.workspaces.forOrg({
    clerkOrgId: "org_a",
  });
  if (!workspace) {
    throw new Error("the test organisation is not allowed");
  }
  person = {
    kind: "user",
    userId: "user_1",
    via: "oauth",
    workspaceId: workspace.id,
  };
  app = new Hono<AppEnv>();
  app.use("*", async (c, next) => {
    c.set("composed", composed);
    await next();
  });
  app.route("/api/uploads", uploadRoutes());
});

const connect = async (principal: Principal, publicBaseUrl = BASE) => {
  const ports = createMcpPorts({
    principal,
    publicBaseUrl,
    services: composed.services,
  });
  const { client, close } = await connectClient(createAgentumMcpServer(ports));
  return {
    call: (name: string, args: Record<string, unknown>) =>
      client.callTool({ arguments: args, name }),
    close,
    names: async () => (await client.listTools()).tools.map((t) => t.name),
  };
};

type Session = Awaited<ReturnType<typeof connect>>;

const skillMd = (name: string) =>
  `---\nname: ${name}\ndescription: Describes ${name}.\n---\n\n# ${name}\n`;

/** A real `.skill` archive, with a binary file, from a skill made and exported here. */
const archiveOf = async (session: Session, name: string) => {
  const created = await session.call("create_skill", {
    files: [
      { content: skillMd(name), path: "SKILL.md" },
      {
        content: Buffer.from(new Uint8Array(4096).map((_, i) => i)).toString(
          "base64"
        ),
        encoding: "base64",
        path: "fonts/font.bin",
      },
    ],
    message: "First",
    name,
  });
  const { skillId } = (
    created.structuredContent as {
      version: { skillId: string };
    }
  ).version;
  const exported = await session.call("export_skill", { skillId, version: 1 });
  const { archiveBase64 } = exported.structuredContent as {
    archiveBase64: string;
  };
  await session.call("delete_skill", { skillId });
  return new Uint8Array(Buffer.from(archiveBase64, "base64"));
};

const slotOf = async (session: Session): Promise<UploadSlot> => {
  const result = await session.call("request_upload", {});
  if (result.isError) {
    throw new Error("request_upload failed");
  }
  return (result.structuredContent as { upload: UploadSlot }).upload;
};

const put = (url: string, body: Uint8Array<ArrayBuffer> | string) =>
  app.request(new URL(url).pathname, { body, method: "PUT" });

test("a skill goes in through an upload URL and is imported by id, once", async () => {
  const session = await connect(person);
  const archive = await archiveOf(session, "carousel");
  const slot = await slotOf(session);
  expect(slot.url.startsWith(`${BASE}/api/uploads/ag_upl_`)).toBe(true);

  const stored = await put(slot.url, archive);
  expect(stored.status).toBe(200);
  expect(await stored.json()).toEqual({
    bytes: archive.byteLength,
    uploadId: slot.uploadId,
  });

  const imported = await session.call("import_skill", {
    uploadId: slot.uploadId,
  });
  expect(imported.isError).toBeFalsy();
  expect((imported.structuredContent as { name: string }).name).toBe(
    "carousel"
  );

  const again = await session.call("import_skill", { uploadId: slot.uploadId });
  expect(again.isError).toBe(true);
  await session.close();
});

test("another person cannot import someone's upload", async () => {
  const owner = await connect(person);
  const slot = await slotOf(owner);
  await put(slot.url, await archiveOf(owner, "mine"));
  const other = await connect({ ...person, userId: "user_2" });
  const taken = await other.call("import_skill", { uploadId: slot.uploadId });
  expect(taken.isError).toBe(true);
  expect(
    (await owner.call("import_skill", { uploadId: slot.uploadId })).isError
  ).toBeFalsy();
});

test("the route refuses a bad token and an empty body", async () => {
  const session = await connect(person);
  const slot = await slotOf(session);
  expect((await put(`${BASE}/api/uploads/ag_upl_forged.sig`, "x")).status).toBe(
    401
  );
  expect((await put(slot.url, "")).status).toBe(400);
});

test("request_upload is offered only with a base URL and a signing key", async () => {
  expect(await (await connect(person)).names()).toContain("request_upload");
  expect(await (await connect(person, "")).names()).not.toContain(
    "request_upload"
  );
  composed = compose();
  expect(await (await connect(person)).names()).not.toContain("request_upload");
});

/** Bytes that start like an MP4, `size` long. */
const videoOf = (size: number) => {
  const bytes = new Uint8Array(size).map((_, i) => i % 251);
  bytes.set([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32]);
  return bytes;
};

const PAGE = '<!doctype html><video src="video.mp4" controls></video>';
const MB = 1024 * 1024;

const staged = async (session: Session, bytes: Uint8Array<ArrayBuffer>) => {
  const slot = await slotOf(session);
  const stored = await put(slot.url, bytes);
  if (stored.status !== 200) {
    throw new Error(`upload failed with ${stored.status}`);
  }
  return slot.uploadId;
};

const pageWith = (uploadId: string) => ({
  files: [
    { path: "index.html", text: PAGE },
    { path: "video.mp4", uploadId },
  ],
  kind: "page",
  title: "Video",
});

const textOf = (result: Awaited<ReturnType<Session["call"]>>) =>
  (result.content as { text: string }[]).map((part) => part.text).join("\n");

test("an artifact page holds a video from a staged upload, used once", async () => {
  const session = await connect(person);
  const video = videoOf(2 * MB);
  const uploadId = await staged(session, video);

  const created = await session.call("artifact_create", pageWith(uploadId));
  expect(created.isError).toBeFalsy();
  const published = created.structuredContent as {
    artifactId: string;
    bytes: number;
    files: number;
  };
  expect(published.files).toBe(2);
  expect(published.bytes).toBe(
    video.byteLength + new TextEncoder().encode(PAGE).byteLength
  );
  const stored = await composed.services.artifacts.fileBytes(person, {
    artifactId: published.artifactId,
    path: "video.mp4",
  });
  expect(stored.contentType).toBe("video/mp4");
  expect(Buffer.from(stored.bytes).equals(Buffer.from(video))).toBe(true);

  const again = await session.call("artifact_update", {
    artifactId: published.artifactId,
    baseVersion: 1,
    files: pageWith(uploadId).files,
  });
  expect(again.isError).toBe(true);
  expect(textOf(again)).toContain(`No upload ${uploadId}`);
  await session.close();
});

test("artifact_update publishes a new version with a staged upload", async () => {
  const session = await connect(person);
  const created = await session.call(
    "artifact_create",
    pageWith(await staged(session, videoOf(1024)))
  );
  const { artifactId } = created.structuredContent as { artifactId: string };
  const video = videoOf(4 * MB);
  const updated = await session.call("artifact_update", {
    artifactId,
    baseVersion: 1,
    files: pageWith(await staged(session, video)).files,
  });
  expect(updated.isError).toBeFalsy();
  expect((updated.structuredContent as { version: number }).version).toBe(2);
  const stored = await composed.services.artifacts.fileBytes(person, {
    artifactId,
    path: "video.mp4",
  });
  expect(stored.bytes.byteLength).toBe(video.byteLength);
});

test("staged files count toward the 16 MB version limit", async () => {
  const session = await connect(person);
  const result = await session.call("artifact_create", {
    files: [
      { path: "index.html", text: PAGE },
      { path: "a.mp4", uploadId: await staged(session, videoOf(9 * MB)) },
      { path: "b.mp4", uploadId: await staged(session, videoOf(9 * MB)) },
    ],
    kind: "page",
    title: "Too big",
  });
  expect(result.isError).toBe(true);
  expect(textOf(result)).toContain("A version holds at most 16 MB");
});

test("artifact_create refuses another person's upload", async () => {
  const owner = await connect(person);
  const uploadId = await staged(owner, videoOf(1024));
  const other = await connect({ ...person, userId: "user_2" });
  const taken = await other.call("artifact_create", pageWith(uploadId));
  expect(taken.isError).toBe(true);
  expect(textOf(taken)).toContain(`No upload ${uploadId}`);
  expect(
    (await owner.call("artifact_create", pageWith(uploadId))).isError
  ).toBeFalsy();
});

test("artifact_create refuses a staged file over 10 MB", async () => {
  const session = await connect(person);
  const uploadId = await staged(session, videoOf(10 * MB + 1));
  const result = await session.call("artifact_create", pageWith(uploadId));
  expect(result.isError).toBe(true);
  expect(textOf(result)).toContain('File "video.mp4" is over 10 MB');
});

test("artifact_create takes exactly one of text, base64 or uploadId", async () => {
  const session = await connect(person);
  const result = await session.call("artifact_create", {
    files: [{ path: "index.html", text: PAGE, uploadId: "x" }],
    kind: "page",
    title: "Both",
  });
  expect(result.isError).toBe(true);
  expect(textOf(result)).toContain("exactly one of text, base64 or uploadId");
});

test("library_write stores a staged upload, used once", async () => {
  const session = await connect(person);
  const video = videoOf(3 * MB);
  const uploadId = await staged(session, video);
  const path = "people/user_1/video.mp4";

  const written = await session.call("library_write", { path, uploadId });
  expect(written.isError).toBeFalsy();
  const { bytes } = await composed.services.library.read(person, path);
  expect(Buffer.from(bytes).equals(Buffer.from(video))).toBe(true);

  const again = await session.call("library_write", { path, uploadId });
  expect(again.isError).toBe(true);
  expect(textOf(again)).toContain(`No upload ${uploadId}`);
});

test("library_write refuses another person's upload", async () => {
  const owner = await connect(person);
  const uploadId = await staged(owner, videoOf(1024));
  const other = await connect({ ...person, userId: "user_2" });
  const taken = await other.call("library_write", {
    path: "people/user_2/video.mp4",
    uploadId,
  });
  expect(taken.isError).toBe(true);
  expect(textOf(taken)).toContain(`No upload ${uploadId}`);
});

test("library_write refuses a staged file over 10 MB", async () => {
  const session = await connect(person);
  const uploadId = await staged(session, videoOf(10 * MB + 1));
  const result = await session.call("library_write", {
    path: "people/user_1/big.mp4",
    uploadId,
  });
  expect(result.isError).toBe(true);
  expect(textOf(result)).toContain("limited to 10 MB");
});

test("library_write takes exactly one of content or uploadId", async () => {
  const session = await connect(person);
  const both = await session.call("library_write", {
    content: "x",
    path: "people/user_1/a.txt",
    uploadId: "x",
  });
  expect(both.isError).toBe(true);
  const neither = await session.call("library_write", {
    path: "people/user_1/a.txt",
  });
  expect(neither.isError).toBe(true);
});

test("an uploadId without uploads set up says to send the bytes inline", async () => {
  composed = compose();
  const session = await connect(person);
  const result = await session.call("library_write", {
    path: "people/user_1/a.txt",
    uploadId: crypto.randomUUID(),
  });
  expect(result.isError).toBe(true);
  expect(textOf(result)).toContain("Uploads are not set up here");
});
