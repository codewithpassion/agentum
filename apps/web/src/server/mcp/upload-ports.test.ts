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
