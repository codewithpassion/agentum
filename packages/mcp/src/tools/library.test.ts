import { expect, test } from "bun:test";
import { ToolError } from "../result";
import { textOf } from "../testing";
import { callTool, fakePorts } from "./library-wiki.test-helpers";

const entry = {
  etag: "e1",
  kind: "file" as const,
  mtime: "2026-10-27T00:00:00Z",
  path: "agents/ops/tasks/t1/file",
  size: 4,
  updatedBy: { id: "agent", kind: "agent" as const },
};

test("binary bytes round trip through base64 and forward ifEtag", async () => {
  let bytes = new Uint8Array();
  const ports = fakePorts({
    libraryRead: (input) => {
      expect(input).toEqual({ path: entry.path });
      return Promise.resolve({ bytes, entry });
    },
    libraryWrite: (input) => {
      expect(input.path).toBe(entry.path);
      expect(input.ifEtag).toBe("e0");
      bytes = new Uint8Array(input.bytes);
      return Promise.resolve(entry);
    },
  });
  const written = await callTool(ports, "library_write", {
    content: "AP+AQQ==",
    encoding: "base64",
    ifEtag: "e0",
    path: entry.path,
  });
  expect(written.isError).toBeFalsy();
  expect(written.structuredContent).toEqual({ entry });
  expect(bytes).toEqual(new Uint8Array([0, 255, 128, 65]));
  const read = await callTool(ports, "library_read", { path: entry.path });
  expect(read.structuredContent).toEqual({
    content: "AP+AQQ==",
    encoding: "base64",
    entry,
  });
  expect(textOf(read)).toContain("AP+AQQ==");
});

test("text writes default to UTF-8 and text reads preserve Unicode and BOM", async () => {
  const content = "\ufeffHello 🌊";
  const ports = fakePorts({
    libraryRead: () =>
      Promise.resolve({ bytes: new TextEncoder().encode(content), entry }),
    libraryWrite: (input) => {
      expect(input.bytes).toEqual(new TextEncoder().encode(content));
      expect(input.ifEtag).toBeUndefined();
      return Promise.resolve(entry);
    },
  });
  expect(
    (await callTool(ports, "library_write", { content, path: entry.path }))
      .isError
  ).toBeFalsy();
  expect(
    (await callTool(ports, "library_read", { path: entry.path }))
      .structuredContent
  ).toEqual({ content, encoding: "text", entry });
});

test("lists root by default and forwards directory and version paths", async () => {
  const dirs: string[] = [];
  const versions = [
    {
      authorId: "agent",
      authorKind: "agent",
      createdAt: entry.mtime,
      etag: "e1",
      id: "v1",
      op: "write" as const,
      path: entry.path,
      runId: "run",
      sha256: "hash",
      size: 4,
      version: 1,
    },
  ];
  const ports = fakePorts({
    libraryList: ({ dir }) => {
      dirs.push(dir);
      return Promise.resolve([entry]);
    },
    libraryVersions: ({ path }) => {
      expect(path).toBe(entry.path);
      return Promise.resolve(versions);
    },
  });
  expect((await callTool(ports, "library_list", {})).structuredContent).toEqual(
    { entries: [entry] }
  );
  await callTool(ports, "library_list", { dir: "agents/ops/tasks/t1" });
  expect(dirs).toEqual(["", "agents/ops/tasks/t1"]);
  expect(
    (await callTool(ports, "library_versions", { path: entry.path }))
      .structuredContent
  ).toEqual({ versions });
});

test("etag conflicts and refused paths retain actionable safe messages", async () => {
  const conflict = await callTool(
    fakePorts({
      libraryWrite: () =>
        Promise.reject(
          new ToolError("conflict", "The file changed since it was read")
        ),
    }),
    "library_write",
    { content: "new", ifEtag: "stale", path: entry.path }
  );
  expect(conflict.isError).toBe(true);
  expect(textOf(conflict)).toContain(
    "conflict: The file changed since it was read. Call library_read"
  );
  expect(textOf(conflict)).toContain("ifEtag");
  const refused = await callTool(
    fakePorts({
      libraryRead: () =>
        Promise.reject(
          new ToolError("forbidden", "Path is outside your library access.")
        ),
    }),
    "library_read",
    { path: "agents/other/private" }
  );
  expect(refused.isError).toBe(true);
  expect(textOf(refused)).toContain("forbidden: Path is outside");
});

test("a base64 write near the 10 MB limit round trips", async () => {
  const size = 10 * 1024 * 1024;
  const bytes = new Uint8Array(size).map((_, index) => index % 251);
  const written: Uint8Array[] = [];
  const result = await callTool(
    fakePorts({
      libraryWrite: (input) => {
        written.push(input.bytes);
        return Promise.resolve(entry);
      },
    }),
    "library_write",
    {
      content: Buffer.from(bytes).toString("base64"),
      encoding: "base64",
      path: entry.path,
    }
  );
  expect(result.isError).toBeUndefined();
  expect(written[0]).toEqual(bytes);
});

test("a write's text says where the file landed and whether it is in the task folder", async () => {
  const inFolder = await callTool(
    fakePorts({
      libraryWrite: () =>
        Promise.resolve({ ...entry, taskFolder: "agents/ops/tasks/t1" }),
    }),
    "library_write",
    { content: "abcd", path: entry.path }
  );
  expect(textOf(inFolder)).toStartWith(
    "Saved /library/agents/ops/tasks/t1/file (4 bytes). It is in this run's task folder, so it shows in the task's Files panel.\n"
  );
  // The task folder is for the receipt only, not part of the entry.
  expect(inFolder.structuredContent).toEqual({ entry });

  const elsewhere = await callTool(
    fakePorts({
      libraryWrite: () =>
        Promise.resolve({ ...entry, taskFolder: "agents/ops/tasks/t2" }),
    }),
    "library_write",
    { content: "abcd", path: entry.path }
  );
  expect(textOf(elsewhere)).toContain(
    "It is not in this run's task folder, /library/agents/ops/tasks/t2/, so it does not show in the task's Files panel."
  );

  const noRun = await callTool(
    fakePorts({ libraryWrite: () => Promise.resolve(entry) }),
    "library_write",
    { content: "abcd", path: entry.path }
  );
  expect(textOf(noRun)).toStartWith(
    "Saved /library/agents/ops/tasks/t1/file (4 bytes).\n{"
  );
});

test("malformed encodings and extra arguments fail before calling ports", async () => {
  const calls: unknown[] = [];
  const ports = fakePorts({
    libraryWrite: (input) => {
      calls.push(input);
      return Promise.resolve(entry);
    },
  });
  await Promise.all(
    [
      { content: "%%%", encoding: "base64" },
      { content: "abc", encoding: "hex" },
      { content: "ok", principal: "other" },
    ].map(async (args) => {
      expect(
        (await callTool(ports, "library_write", { path: entry.path, ...args }))
          .isError
      ).toBe(true);
    })
  );
  expect(calls).toEqual([]);
});

for (const bytes of [
  new Uint8Array([255, 128]),
  new Uint8Array([65, 0]),
  new Uint8Array(),
]) {
  test(`read preserves bytes ${bytes.join(",")} with the documented encoding rule`, async () => {
    const result = await callTool(
      fakePorts({ libraryRead: () => Promise.resolve({ bytes, entry }) }),
      "library_read",
      { path: entry.path }
    );
    expect(result.structuredContent).toEqual({
      content: bytes.length ? btoa(String.fromCharCode(...bytes)) : "",
      encoding: bytes.length ? "base64" : "text",
      entry,
    });
  });
}

test("file size limit counts UTF-8 bytes before calling the write port", async () => {
  let called = false;
  const result = await callTool(
    fakePorts({
      libraryWrite: () => {
        called = true;
        return Promise.resolve(entry);
      },
    }),
    "library_write",
    { content: "🌊".repeat((10 * 1024 * 1024) / 4 + 1), path: entry.path }
  );
  expect(result.isError).toBe(true);
  expect(textOf(result)).toContain("10 MB");
  expect(called).toBe(false);
});

/** A PNG header of that size; the tools read nothing past it. */
const pngOf = (width: number, height: number): Uint8Array =>
  Uint8Array.from([
    137,
    80,
    78,
    71,
    13,
    10,
    26,
    10,
    0,
    0,
    0,
    13,
    73,
    72,
    68,
    82,
    0,
    0,
    Math.floor(width / 256),
    width % 256,
    0,
    0,
    Math.floor(height / 256),
    height % 256,
    8,
    6,
    0,
    0,
    0,
  ]);
const base64Of = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");

test("an image comes back as metadata plus one image block, with no base64 text", async () => {
  const png = pngOf(640, 480);
  const result = await callTool(
    fakePorts({ libraryRead: () => Promise.resolve({ bytes: png, entry }) }),
    "library_read",
    { path: entry.path }
  );
  const data = {
    encoding: "image",
    entry,
    height: 480,
    mimeType: "image/png",
    width: 640,
  };
  expect(result.structuredContent).toEqual(data);
  expect(result.content).toEqual([
    { text: JSON.stringify(data, null, 2), type: "text" },
    { data: base64Of(png), mimeType: "image/png", type: "image" },
  ]);
});

test("the type comes from the magic bytes, whatever the file is called", async () => {
  // A GIF named .png, then a .png that holds text.
  const gif = Uint8Array.from([71, 73, 70, 56, 57, 97, 10, 0, 20, 0, 0, 0, 0]);
  const asGif = await callTool(
    fakePorts({ libraryRead: () => Promise.resolve({ bytes: gif, entry }) }),
    "library_read",
    { path: "a.png" }
  );
  expect(asGif.content?.[1]).toEqual({
    data: base64Of(gif),
    mimeType: "image/gif",
    type: "image",
  });
  const notImage = await callTool(
    fakePorts({
      libraryRead: () =>
        Promise.resolve({ bytes: new TextEncoder().encode("hi"), entry }),
    }),
    "library_read",
    { path: "b.png" }
  );
  expect(notImage.structuredContent).toEqual({
    content: "hi",
    encoding: "text",
    entry,
  });
});

test("an image over the caps comes back as metadata and the reason, with no bytes", async () => {
  const result = await callTool(
    fakePorts({
      libraryRead: () => Promise.resolve({ bytes: pngOf(2400, 100), entry }),
    }),
    "library_read",
    { path: entry.path }
  );
  expect(result.content?.every((part) => part.type === "text")).toBe(true);
  expect(result.structuredContent).toEqual({
    encoding: "image",
    entry,
    mimeType: "image/png",
    note: "The picture is not attached: 2400x100, larger than 2000x2000. Pass encoding base64 for the raw bytes.",
  });
});

test("encoding base64 forces the raw bytes, for an image too", async () => {
  const png = pngOf(10, 10);
  const result = await callTool(
    fakePorts({
      libraryRead: (input) => {
        expect(input).toEqual({ path: entry.path });
        return Promise.resolve({ bytes: png, entry });
      },
    }),
    "library_read",
    { encoding: "base64", path: entry.path }
  );
  expect(result.content?.every((part) => part.type === "text")).toBe(true);
  expect(result.structuredContent).toEqual({
    content: base64Of(png),
    encoding: "base64",
    entry,
  });
});

test("binary that is not an image stays base64", async () => {
  const pdf = new TextEncoder().encode("%PDF-1.7\n\u0000");
  const result = await callTool(
    fakePorts({ libraryRead: () => Promise.resolve({ bytes: pdf, entry }) }),
    "library_read",
    { path: entry.path }
  );
  expect(result.structuredContent).toEqual({
    content: base64Of(pdf),
    encoding: "base64",
    entry,
  });
});
