import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { runTransfer } from "./transfer.ts";
import { ensureLibraryLink } from "./transfer-link.ts";

// `root` stands for the sandbox's `/`: the copy is `root/workspace/library`, the link `root/library`.
let root: string;
let dir: string;
let link: string;

const put = async (path: string, text: string) => {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, text);
};
const read = (path: string) => readFile(path, "utf8");
/** Whether `/library` is a link, and where it points. */
const linkState = async () => ({
  isLink: (await lstat(link)).isSymbolicLink(),
  target: await readlink(link),
});

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "transfer-link-"));
  dir = join(root, "workspace", "library");
  link = join(root, "library");
});

afterEach(async () => {
  await rm(root, { force: true, recursive: true });
});

describe("ensureLibraryLink", () => {
  test("links /library to the copy, which it makes when missing", async () => {
    expect(await ensureLibraryLink(dir, link)).toBeNull();
    expect(await linkState()).toEqual({ isLink: true, target: dir });
    await put(join(link, "agents/ada/tasks/r1/slide.png"), "png");
    expect(await read(join(dir, "agents/ada/tasks/r1/slide.png"))).toBe("png");
  });

  test("merges a real /library folder into the copy, its files winning, then links it", async () => {
    await put(join(dir, "agents/ada/notes.md"), "pulled");
    await put(join(dir, "agents/ada/other.md"), "kept");
    await put(join(link, "agents/ada/notes.md"), "edited");
    await put(join(link, "agents/ada/tasks/r1/slide.png"), "png");

    expect(await ensureLibraryLink(dir, link)).toBeNull();

    expect(await linkState()).toEqual({ isLink: true, target: dir });
    expect(await read(join(dir, "agents/ada/notes.md"))).toBe("edited");
    expect(await read(join(dir, "agents/ada/other.md"))).toBe("kept");
    expect(await read(join(dir, "agents/ada/tasks/r1/slide.png"))).toBe("png");
  });

  test("leaves a link that is already right alone, and replaces one that points elsewhere", async () => {
    expect(await ensureLibraryLink(dir, link)).toBeNull();
    expect(await ensureLibraryLink(dir, link)).toBeNull();
    expect(await linkState()).toEqual({ isLink: true, target: dir });

    const other = join(root, "elsewhere");
    await mkdir(other);
    await rm(link);
    await symlink(other, link);
    expect(await ensureLibraryLink(dir, link)).toBeNull();
    expect(await linkState()).toEqual({ isLink: true, target: dir });
  });

  test("a file at /library is left alone with a warning", async () => {
    await put(link, "not a folder");
    expect(await ensureLibraryLink(dir, link)).toContain("is a file");
    expect(await read(link)).toBe("not a folder");
  });
});

describe("runTransfer", () => {
  test("makes the link before it syncs, even when the library cannot be reached", async () => {
    await put(join(link, "agents/ada/tasks/r1/report.pdf"), "pdf");
    const logs: string[] = [];
    await runTransfer({
      argv: ["push", "--dir", dir, "--url", "http://127.0.0.1:9"],
      env: { HM_LIBRARY_TOKEN: "t" },
      link,
      log: (line) => {
        logs.push(line);
      },
    });
    expect(await linkState()).toEqual({ isLink: true, target: dir });
    expect(await read(join(dir, "agents/ada/tasks/r1/report.pdf"))).toBe("pdf");
  });

  test("a working copy given with --dir gets no /library link", async () => {
    await runTransfer({
      argv: ["push", "--dir", dir, "--url", "http://127.0.0.1:9"],
      env: { HM_LIBRARY_TOKEN: "t" },
      log: () => undefined,
    });
    await expect(lstat(link)).rejects.toThrow();
  });
});
