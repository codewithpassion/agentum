import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createFakeVm } from "./fake-vm.ts";
import { libraryLinkScript, linkLibrary } from "./vm-library-link.ts";
import {
  VM_LEGACY_LIBRARY_DIR,
  VM_LIBRARY_DIR,
  VM_LIBRARY_MANIFEST,
} from "./vm-port.ts";

// The script runs in real bash on a temp folder that stands for the VM's `/`.
let root: string;
let lib: string;
let old: string;

const put = (path: string, text: string) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
};
const read = (path: string) => readFileSync(path, "utf8");
/** Runs the script in real bash and answers its exit code and stderr. */
const run = () => {
  const done = spawnSync("bash", ["-c", libraryLinkScript(lib, old)]);
  return { exitCode: done.status, stderr: done.stderr.toString() };
};
const OK = { exitCode: 0, stderr: "" };
/** Where the two paths stand: `/library` a folder, the old path a link to it. */
const linkState = () => ({
  libIsFolder: lstatSync(lib).isDirectory(),
  oldIsLink: lstatSync(old).isSymbolicLink(),
  target: readlinkSync(old),
});
const linked = () => ({ libIsFolder: true, oldIsLink: true, target: lib });

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "vm-library-link-"));
  lib = join(root, "library");
  old = join(root, "workspace", "library");
});

afterEach(() => {
  rmSync(root, { force: true, recursive: true });
});

describe("libraryLinkScript", () => {
  test("a fresh VM gets /library and the old path as a link to it", () => {
    expect(run()).toEqual(OK);
    expect(linkState()).toEqual(linked());
  });

  test("an old copy moves to /library with its manifest, and bruce-ops' /workspace/library paths still resolve", () => {
    put(join(old, "agents/bruce-ops/runbook.md"), "steps");
    put(`${old}.manifest.json`, '[{"path":"agents/bruce-ops/runbook.md"}]');

    expect(run()).toEqual(OK);

    expect(linkState()).toEqual(linked());
    expect(read(join(lib, "agents/bruce-ops/runbook.md"))).toBe("steps");
    expect(read(`${lib}.manifest.json`)).toContain("runbook.md");
    expect(() => lstatSync(`${old}.manifest.json`)).toThrow();
    // The paths bruce-ops' commands use read and write the same files.
    expect(read(join(old, "agents/bruce-ops/runbook.md"))).toBe("steps");
    put(join(old, "agents/bruce-ops/tasks/r1/report.md"), "done");
    expect(read(join(lib, "agents/bruce-ops/tasks/r1/report.md"))).toBe("done");
  });

  test("when /library is a real folder too, its files win and the old copy's other files stay", () => {
    put(join(old, "agents/ada/notes.md"), "old");
    put(join(old, "agents/ada/only-old.md"), "kept");
    put(`${old}.manifest.json`, "old manifest");
    put(join(lib, "agents/ada/notes.md"), "new");
    put(`${lib}.manifest.json`, "new manifest");

    expect(run()).toEqual(OK);

    expect(linkState()).toEqual(linked());
    expect(read(join(lib, "agents/ada/notes.md"))).toBe("new");
    expect(read(join(lib, "agents/ada/only-old.md"))).toBe("kept");
    expect(read(`${lib}.manifest.json`)).toBe("new manifest");
    expect(() => lstatSync(`${old}.manifest.json`)).toThrow();
  });

  test("a /library a model made before any sync is merged, and the old manifest moves with the copy", () => {
    put(join(old, "agents/ada/notes.md"), "synced");
    put(`${old}.manifest.json`, "old manifest");
    put(join(lib, "agents/ada/tasks/r1/slide.png"), "png");

    expect(run()).toEqual(OK);

    expect(linkState()).toEqual(linked());
    expect(read(join(lib, "agents/ada/notes.md"))).toBe("synced");
    expect(read(join(lib, "agents/ada/tasks/r1/slide.png"))).toBe("png");
    expect(read(`${lib}.manifest.json`)).toBe("old manifest");
  });

  test("running it again on a linked VM changes nothing", () => {
    expect(run()).toEqual(OK);
    put(join(lib, "agents/ada/notes.md"), "kept");
    expect(run()).toEqual(OK);
    expect(linkState()).toEqual(linked());
    expect(read(join(old, "agents/ada/notes.md"))).toBe("kept");
  });
});

describe("linkLibrary", () => {
  test("runs the script for /library and /workspace/library in the VM", async () => {
    const vm = createFakeVm();
    expect(await linkLibrary(vm)).toBe(true);
    expect(vm.execCalls).toHaveLength(1);
    expect(vm.execCalls[0]?.command).toBe(
      libraryLinkScript(VM_LIBRARY_DIR, VM_LEGACY_LIBRARY_DIR)
    );
    expect(VM_LIBRARY_DIR).toBe("/library");
    expect(VM_LEGACY_LIBRARY_DIR).toBe("/workspace/library");
    // The manifest dies with the copy: never in home, which a snapshot keeps.
    expect(VM_LIBRARY_MANIFEST).toBe("/library.manifest.json");
  });

  test("a failed script is logged and answers false", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => undefined);
    const vm = createFakeVm();
    vm.onExec = () => ({
      exitCode: 1,
      stderr: "mv: cannot move",
      stdout: "",
      timedOut: false,
      truncated: false,
    });
    expect(await linkLibrary(vm)).toBe(false);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});
