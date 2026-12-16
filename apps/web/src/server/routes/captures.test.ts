import { expect, test } from "bun:test";
import { sqliteAtomic } from "@repo/db/atomic";
import { migrated } from "@repo/db/test-db";
import { notFound } from "@repo/services/errors";
import { memoryFileBlobs } from "@repo/services/files/memory";
import { noopRelay } from "@repo/services/machines/types";
import { systemClock } from "@repo/services/runs/types";
import { Hono } from "hono";
import { composeWith } from "../compose.ts";
import { captureRoutes } from "./captures.ts";
import type { AppEnv } from "./groups.ts";

test("capture routes require a session, never cache bytes and protect Keep against cross-site posts", async () => {
  const db = migrated(["org"]);
  const composed = composeWith({
    db,
    infra: {
      atomic: sqliteAtomic(db),
      blobs: { get: () => Promise.resolve(null), put: () => Promise.resolve() },
      clock: systemClock,
      devFakeRuntime: false,
      fileBlobs: memoryFileBlobs(),
      relay: noopRelay,
    },
  });
  const bytes = new Uint8Array([1, 2, 3]);
  const { browserCaptures } = composed.services;
  browserCaptures.read = (principal, id) =>
    id === "id" && principal.kind === "user" && principal.userId === "u"
      ? Promise.resolve({ bytes, mimeType: "image/png" })
      : Promise.reject(notFound());
  browserCaptures.keep = (_, id) => Promise.resolve({ path: `${id}.png` });
  const app = new Hono<AppEnv>();
  app.use("*", async (c, next) => {
    c.set("composed", composed);
    await next();
  });
  let userId: string | null = null;
  app.route(
    "/api/browser/captures",
    captureRoutes({ session: () => ({ orgId: "org", userId }) })
  );
  const url = "/api/browser/captures/id";
  expect((await app.request(url)).status).toBe(401);
  userId = "u";
  expect((await app.request(`${url}-missing`)).status).toBe(404);
  const response = await app.request(url);
  expect(response.headers.get("Cache-Control")).toBe("private, no-store");
  expect(response.headers.get("Content-Type")).toBe("image/png");
  expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
  expect(
    (
      await app.request(`${url}/keep`, {
        method: "POST",
        headers: {
          Origin: "https://elsewhere.example",
          "Content-Type": "text/plain",
        },
      })
    ).status
  ).toBe(403);
  const kept = await app.request(`${url}/keep`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
  });
  expect(await kept.json()).toEqual({ path: "id.png" });
});
