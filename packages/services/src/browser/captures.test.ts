import { expect, test } from "bun:test";
import { BROWSER_STATE_TTL_MS } from "@repo/db/shared";
import { createEventsService } from "../events.ts";
import { memoryLibraryBlobs } from "../library/memory.ts";
import { createLibraryService } from "../library.ts";
import { fixture, input } from "./browser-state-fixture.ts";
import { createBrowserCaptures } from "./captures.ts";

const member = {
  kind: "user",
  userId: "u",
  via: "session",
  workspaceId: input.workspaceId,
} as const;
const bytes = new Uint8Array([137, 80, 78, 71]);
const setup = () => {
  const deps = fixture();
  const events = createEventsService({
    blobs: { get: () => Promise.resolve(null), put: () => Promise.resolve() },
    db: deps.db,
  });
  const library = createLibraryService({
    ...deps,
    blobs: memoryLibraryBlobs(),
    clock: { ...deps.clock, sleep: () => Promise.resolve() },
    events,
  });
  return {
    ...deps,
    captures: createBrowserCaptures({ ...deps, library }),
    library,
  };
};

test("Keep copies a private capture to the agent library, expiry only removes the capture", async () => {
  const { captures, library, advance, objects } = setup();
  const handle = await captures.store({
    ...input,
    bytes,
    kind: "screenshot",
    runId: "r",
  });
  const { captureId } = handle;
  expect(handle.mimeType).toBe("image/png");
  expect(handle.byteSize).toBe(bytes.length);
  expect(await captures.read(member, captureId)).toEqual({
    bytes,
    mimeType: "image/png",
  });
  const { path } = await captures.keep(member, captureId);
  expect(path).toBe(`agents/example/browser-captures/${captureId}.png`);
  advance(BROWSER_STATE_TTL_MS);
  await expect(captures.read(member, captureId)).rejects.toThrow();
  await expect(captures.keep(member, captureId)).rejects.toThrow();
  await objects.put("captures/orphan", bytes);
  expect(await captures.sweep()).toBe(1);
  expect((await objects.list("captures/")).keys).toEqual([]);
  expect((await library.read(member, path)).bytes).toEqual(bytes);
});
test("capture access requires membership and visibility of the conversation", async () => {
  const { captures } = setup();
  const { captureId, mimeType } = await captures.store({
    ...input,
    bytes,
    kind: "gif",
    runId: "r",
  });
  expect(mimeType).toBe("image/gif");
  await expect(
    captures.read({ ...member, userId: "other" }, captureId)
  ).rejects.toThrow();
  await expect(
    captures.keep({ ...member, workspaceId: "other" }, captureId)
  ).rejects.toThrow();
  await expect(
    captures.read(
      { agentId: "a", kind: "run", runId: "r", workspaceId: input.workspaceId },
      captureId
    )
  ).rejects.toThrow();
});
