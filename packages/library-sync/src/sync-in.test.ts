import { describe, expect, test } from "bun:test";
import { sha256Of } from "./files.ts";
import { runSyncIn } from "./sync-in.ts";
import {
  bytesOf,
  createMemoryLocal,
  createMemoryManifest,
  createMemoryRemote,
  textOf,
} from "./testing.ts";
import type { SyncPorts } from "./types.ts";

const setup = () => {
  const remote = createMemoryRemote();
  const local = createMemoryLocal();
  const manifest = createMemoryManifest();
  const ports: SyncPorts = { local, manifest, remote };
  return { local, manifest, ports, remote };
};

const ADA = [{ mode: "write", path: "agents/ada" }] as const;

describe("runSyncIn", () => {
  test("a port with listTree walks each root in one call and never lists a folder", async () => {
    const { local, ports, remote } = setup();
    remote.put("agents/ada/notes.md", "hello");
    remote.put("agents/ada/tasks/r1/out.md", "one");
    remote.put("agents/ada/tasks/r2/deep/out.md", "two");
    const treeCalls: string[] = [];
    const listTree: NonNullable<typeof remote.listTree> = (dir) => {
      treeCalls.push(dir);
      return Promise.resolve(
        [...remote.files.entries()]
          .filter(([path]) => path.startsWith(`${dir}/`))
          .map(([path, file]) => ({
            etag: file.etag,
            kind: "file" as const,
            path,
            size: file.bytes.byteLength,
          }))
      );
    };
    const list = () => Promise.reject(new Error("list was called"));

    const result = await runSyncIn(
      { ...ports, remote: { ...remote, list, listTree } },
      { roots: ADA }
    );

    expect(treeCalls).toEqual(["agents/ada"]);
    expect(result.failed).toEqual([]);
    expect(result.pulled).toEqual([
      "agents/ada/notes.md",
      "agents/ada/tasks/r1/out.md",
      "agents/ada/tasks/r2/deep/out.md",
    ]);
    expect(textOf(local.files.get("agents/ada/tasks/r2/deep/out.md"))).toBe(
      "two"
    );
  });

  test("a first sync pulls several files at once and saves the manifest one write at a time", async () => {
    const { local, manifest, ports, remote } = setup();
    for (let index = 0; index < 20; index += 1) {
      remote.put(`agents/ada/tasks/t${index}/out.md`, `out ${index}`);
    }
    const counter = { max: 0, now: 0 };
    const slow =
      <A extends unknown[], R>(
        fn: (...args: A) => Promise<R>,
        seen = counter
      ) =>
      async (...args: A): Promise<R> => {
        seen.now += 1;
        seen.max = Math.max(seen.max, seen.now);
        await new Promise((resolve) => setTimeout(resolve, 5));
        seen.now -= 1;
        return fn(...args);
      };
    const saves = { max: 0, now: 0 };

    const result = await runSyncIn(
      {
        ...ports,
        local: { ...local, write: slow(local.write) },
        manifest: { ...manifest, save: slow(manifest.save, saves) },
      },
      { roots: ADA }
    );

    expect(result.failed).toEqual([]);
    expect(result.pulled).toHaveLength(20);
    expect(counter.max).toBeGreaterThan(1);
    expect(saves.max).toBe(1);
    expect(manifest.saved.map((entry) => entry.path)).toEqual(
      [...remote.files.keys()].sort()
    );
  });

  test("first sync copies the files under the root and writes the manifest", async () => {
    const { local, manifest, ports, remote } = setup();
    const etag = remote.put("agents/ada/notes.md", "hello");
    const deepEtag = remote.put("agents/ada/sub/deep.md", "deep");

    const result = await runSyncIn(ports, { roots: ADA });

    expect(result.pulled).toEqual([
      "agents/ada/notes.md",
      "agents/ada/sub/deep.md",
    ]);
    expect(textOf(local.files.get("agents/ada/notes.md"))).toBe("hello");
    expect(textOf(local.files.get("agents/ada/sub/deep.md"))).toBe("deep");
    expect(manifest.saved).toEqual([
      {
        etag,
        path: "agents/ada/notes.md",
        sha256: await sha256Of(bytesOf("hello")),
      },
      {
        etag: deepEtag,
        path: "agents/ada/sub/deep.md",
        sha256: await sha256Of(bytesOf("deep")),
      },
    ]);
  });

  test("a root that is a single file copies only that file", async () => {
    const { local, ports, remote } = setup();
    remote.put("agents/ada/notes.md", "one");
    remote.put("agents/ada/other.md", "two");

    const result = await runSyncIn(ports, {
      roots: [{ mode: "write", path: "agents/ada/notes.md" }],
    });

    expect(result.pulled).toEqual(["agents/ada/notes.md"]);
    expect([...local.files.keys()]).toEqual(["agents/ada/notes.md"]);
  });

  test("a root that does not exist adds nothing", async () => {
    const { local, manifest, ports, remote } = setup();
    remote.put("agents/ada/notes.md", "hello");

    const result = await runSyncIn(ports, {
      roots: [{ mode: "write", path: "agents/nobody" }],
    });

    expect(result).toEqual({
      conflicts: [],
      failed: [],
      kept: [],
      pulled: [],
      removed: [],
      skipped: [],
    });
    expect(local.files.size).toBe(0);
    expect(manifest.saved).toEqual([]);
  });

  test("files outside the roots are not copied", async () => {
    const { local, ports, remote } = setup();
    remote.put("agents/ada/notes.md", "in");
    remote.put("agents/bob/notes.md", "out");

    await runSyncIn(ports, { roots: ADA });

    expect([...local.files.keys()]).toEqual(["agents/ada/notes.md"]);
  });

  test("a second sync with nothing changed makes no read on the remote", async () => {
    const { ports, remote } = setup();
    remote.put("agents/ada/notes.md", "hello");
    await runSyncIn(ports, { roots: ADA });
    remote.calls.length = 0;

    const result = await runSyncIn(ports, { roots: ADA });

    expect(remote.calls.filter((call) => call.startsWith("read "))).toEqual([]);
    expect(result.pulled).toEqual([]);
    expect(result.kept).toEqual([]);
  });

  test("a remote change replaces an unedited local file and updates the manifest", async () => {
    const { local, manifest, ports, remote } = setup();
    remote.put("agents/ada/notes.md", "v1");
    await runSyncIn(ports, { roots: ADA });
    const etag = remote.put("agents/ada/notes.md", "v2");

    const result = await runSyncIn(ports, { roots: ADA });

    expect(result.pulled).toEqual(["agents/ada/notes.md"]);
    expect(textOf(local.files.get("agents/ada/notes.md"))).toBe("v2");
    expect(manifest.saved).toEqual([
      {
        etag,
        path: "agents/ada/notes.md",
        sha256: await sha256Of(bytesOf("v2")),
      },
    ]);
  });

  test("a remote change does not overwrite a local edit", async () => {
    const { local, manifest, ports, remote } = setup();
    remote.put("agents/ada/notes.md", "v1");
    await runSyncIn(ports, { roots: ADA });
    const before = structuredClone(manifest.saved);
    local.put("agents/ada/notes.md", "my edit");
    remote.put("agents/ada/notes.md", "v2");

    const result = await runSyncIn(ports, { roots: ADA });

    expect(result.kept).toEqual(["agents/ada/notes.md"]);
    expect(result.pulled).toEqual([]);
    expect(textOf(local.files.get("agents/ada/notes.md"))).toBe("my edit");
    expect(manifest.saved).toEqual(before);
  });

  test("a local file with no manifest entry and the same bytes is adopted without a pull", async () => {
    const { local, manifest, ports, remote } = setup();
    const etag = remote.put("agents/ada/notes.md", "same");
    local.put("agents/ada/notes.md", "same");

    const result = await runSyncIn(ports, { roots: ADA });

    expect(result.pulled).toEqual([]);
    expect(result.kept).toEqual([]);
    expect(remote.calls).not.toContain("write agents/ada/notes.md");
    expect(textOf(local.files.get("agents/ada/notes.md"))).toBe("same");
    expect(manifest.saved).toEqual([
      {
        etag,
        path: "agents/ada/notes.md",
        sha256: await sha256Of(bytesOf("same")),
      },
    ]);
  });

  test("a local file with no manifest entry and different bytes is kept", async () => {
    const { local, manifest, ports, remote } = setup();
    remote.put("agents/ada/notes.md", "library");
    local.put("agents/ada/notes.md", "mine");

    const result = await runSyncIn(ports, { roots: ADA });

    expect(result.kept).toEqual(["agents/ada/notes.md"]);
    expect(textOf(local.files.get("agents/ada/notes.md"))).toBe("mine");
    expect(manifest.saved).toEqual([]);
  });

  test("a manifest entry whose local file was deleted is not pulled back", async () => {
    const { local, ports, remote } = setup();
    remote.put("agents/ada/notes.md", "hello");
    await runSyncIn(ports, { roots: ADA });
    local.files.delete("agents/ada/notes.md");

    const result = await runSyncIn(ports, { roots: ADA });

    expect(result.kept).toEqual([]);
    expect(result.pulled).toEqual([]);
    expect(local.files.has("agents/ada/notes.md")).toBe(false);
  });

  test("a file over maxFileBytes is skipped and not copied", async () => {
    const { local, manifest, ports, remote } = setup();
    remote.put("agents/ada/small.md", "hi");
    remote.put("agents/ada/big.md", "x".repeat(20));

    const result = await runSyncIn(ports, { maxFileBytes: 10, roots: ADA });

    expect(result.skipped).toEqual(["agents/ada/big.md"]);
    expect(result.pulled).toEqual(["agents/ada/small.md"]);
    expect(local.files.has("agents/ada/big.md")).toBe(false);
    expect(manifest.saved.map((entry) => entry.path)).toEqual([
      "agents/ada/small.md",
    ]);
  });

  test("a file deleted in the library is removed when unedited and kept when edited", async () => {
    const { local, manifest, ports, remote } = setup();
    remote.put("agents/ada/a.md", "keep");
    remote.put("agents/ada/b.md", "gone");
    await runSyncIn(ports, { roots: ADA });
    remote.delete("agents/ada/a.md");
    remote.delete("agents/ada/b.md");
    local.put("agents/ada/a.md", "edited");

    const result = await runSyncIn(ports, { roots: ADA });

    expect(result.removed).toEqual(["agents/ada/b.md"]);
    expect(result.kept).toEqual(["agents/ada/a.md"]);
    expect(local.files.has("agents/ada/b.md")).toBe(false);
    expect(textOf(local.files.get("agents/ada/a.md"))).toBe("edited");
    expect(manifest.saved).toEqual([]);
  });

  test("conflict copies in the library are listed", async () => {
    const { ports, remote } = setup();
    remote.put("agents/ada/a.md", "base");
    remote.put("agents/ada/a.md.conflict-r1", "mine");

    const result = await runSyncIn(ports, { roots: ADA });

    expect(result.conflicts).toEqual(["agents/ada/a.md.conflict-r1"]);
  });

  test("a remote read that throws lands in failed while other files still copy", async () => {
    const { local, ports, remote } = setup();
    remote.put("agents/ada/bad.md", "bad");
    remote.put("agents/ada/good.md", "good");
    const { read } = remote;
    remote.read = (path) =>
      path === "agents/ada/bad.md"
        ? Promise.reject(new Error("boom"))
        : read(path);

    const result = await runSyncIn(ports, { roots: ADA });

    expect(result.failed).toEqual([
      { message: "boom", path: "agents/ada/bad.md" },
    ]);
    expect(result.pulled).toEqual(["agents/ada/good.md"]);
    expect(textOf(local.files.get("agents/ada/good.md"))).toBe("good");
  });

  test("a local edit made while the library file is being read is not overwritten", async () => {
    const { local, manifest, ports, remote } = setup();
    remote.put("agents/ada/notes.md", "v1");
    await runSyncIn(ports, { roots: ADA });
    remote.put("agents/ada/notes.md", "v2");
    const { read } = remote;
    remote.read = (path) => {
      local.put(path, "edited meanwhile");
      return read(path);
    };

    const result = await runSyncIn(ports, { roots: ADA });

    expect(result.kept).toEqual(["agents/ada/notes.md"]);
    expect(result.pulled).toEqual([]);
    expect(textOf(local.files.get("agents/ada/notes.md"))).toBe(
      "edited meanwhile"
    );
    expect(manifest.saved[0]?.sha256).toBe(await sha256Of(bytesOf("v1")));
  });
});

describe("targeted pulls and read roots", () => {
  const ROOTS = [{ mode: "read", path: "/agents/ada/" }] as const;
  const A = "agents/ada/a.md";
  const B = "agents/ada/sub/b.md";

  test("only pulls the selected file without reading or listing other paths", async () => {
    const { local, ports, remote } = setup();
    remote.put(A, "one");
    remote.put(B, "two");
    const result = await runSyncIn(ports, {
      only: [A, A, "agents/bob", "agents"],
      roots: ADA,
    });
    expect(result.pulled).toEqual([A]);
    expect([...local.files.keys()]).toEqual([A]);
    expect(remote.calls).toEqual([`stat ${A}`, `read ${A}`]);
  });

  test("only removes library deletions, keeps unsent edits, and leaves everything else alone", async () => {
    const { local, manifest, ports, remote } = setup();
    remote.put(A, "one");
    remote.put(B, "two");
    remote.put("agents/ada/outside.md", "outside");
    await runSyncIn(ports, { roots: ADA });
    remote.files.clear();
    local.put(B, "unsent");
    remote.calls.length = 0;
    const result = await runSyncIn(ports, {
      only: [A, "agents/ada/sub"],
      roots: ADA,
    });
    expect(result.removed).toEqual([A]);
    expect(result.kept).toEqual([B]);
    expect(textOf(local.files.get(B))).toBe("unsent");
    expect(textOf(local.files.get("agents/ada/outside.md"))).toBe("outside");
    expect(manifest.saved.map((entry) => entry.path)).toEqual([
      "agents/ada/outside.md",
    ]);
    expect(remote.calls).toEqual([`stat ${A}`, "stat agents/ada/sub"]);
  });

  test("empty only does no remote or local work", async () => {
    const { local, ports, remote } = setup();
    remote.put(A, "one");
    await runSyncIn(ports, { roots: ADA });
    remote.files.clear();
    remote.calls.length = 0;
    local.stat = () => {
      throw new Error("outside only");
    };
    const result = await runSyncIn(ports, { only: [], roots: ADA });
    expect(result.removed).toEqual([]);
    expect(remote.calls).toEqual([]);
  });

  test("read roots restore edits and deletes even with the same library etag", async () => {
    const { local, ports, remote } = setup();
    remote.put(A, "one");
    remote.put(B, "two");
    await runSyncIn(ports, { roots: ROOTS });
    local.put(A, "edited");
    local.files.delete(B);
    local.put("agents/ada/new.md", "local only");
    const result = await runSyncIn(ports, { roots: ROOTS });
    expect(result.pulled).toEqual([A, B]);
    expect(result.kept).toEqual([]);
    expect(textOf(local.files.get(A))).toBe("one");
    expect(textOf(local.files.get(B))).toBe("two");
    expect(textOf(local.files.get("agents/ada/new.md"))).toBe("local only");
    remote.calls.length = 0;
    expect((await runSyncIn(ports, { roots: ROOTS })).pulled).toEqual([]);
    expect(remote.calls.filter((call) => call.startsWith("read "))).toEqual([]);
  });

  test("the library wins collisions without a manifest and deletions under read roots", async () => {
    const { local, ports, remote } = setup();
    remote.put(A, "library");
    local.put(A, "mine");
    expect((await runSyncIn(ports, { roots: ROOTS })).pulled).toEqual([A]);
    remote.files.delete(A);
    local.put(A, "edited again");
    expect((await runSyncIn(ports, { roots: ROOTS })).removed).toEqual([A]);
    expect(local.files.has(A)).toBe(false);
  });

  test("nested modes apply even though only the outer root is walked", async () => {
    const { local, ports, remote } = setup();
    const roots = [
      ...ROOTS,
      { mode: "write", path: "agents/ada/sub" },
    ] as const;
    remote.put(A, "one");
    remote.put(B, "two");
    await runSyncIn(ports, { roots });
    local.put(A, "edited");
    local.put(B, "unsent");
    remote.put(B, "updated");
    const result = await runSyncIn(ports, { roots });
    expect(result.pulled).toEqual([A]);
    expect(result.kept).toEqual([B]);
    expect(textOf(local.files.get(B))).toBe("unsent");
  });
});

test("targeted folders walk descendants once and preserve edits under write roots", async () => {
  const { local, ports, remote } = setup();
  const path = "agents/ada/sub/a";
  remote.put(path, "base");
  remote.put("agents/ada/other", "outside");
  await runSyncIn(ports, { roots: ADA });
  local.put(path, "unsent");
  remote.put(path, "updated");
  remote.put("agents/ada/sub/new", "new");
  remote.put("agents/ada/other", "outside updated");
  remote.calls.length = 0;
  const result = await runSyncIn(ports, {
    only: ["agents/ada/sub", path, "agents/ada/sub/"],
    roots: ADA,
  });
  expect(result.kept).toEqual([path]);
  expect(result.pulled).toEqual(["agents/ada/sub/new"]);
  expect(textOf(local.files.get("agents/ada/other"))).toBe("outside");
  expect(remote.calls).toEqual([
    "stat agents/ada/sub",
    "list agents/ada/sub",
    "read agents/ada/sub/new",
  ]);
});
