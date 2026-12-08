import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SkillSummary, SkillsPort } from "../pi-run-skills.ts";
import { bytesOf, createFakeVm, textOf } from "./fake-vm.ts";
import {
  placeInputFiles,
  placeSkills,
  removeRunScratch,
  runScratchCleanupScript,
  skillsSwapScript,
  withPlacedPaths,
} from "./vm-workdir.ts";

const WORKDIR = "/workspace";
const INPUT = "/workspace/input";
const RUN_INPUT = `${INPUT}/run-1`;

const portOf = (
  contents: Map<string, string>,
  unreadable: readonly string[] = [],
  executable: readonly string[] = []
): SkillsPort => ({
  list: () =>
    Promise.resolve(
      [...contents.keys()].map((path) => ({
        executable: executable.includes(path),
        path,
      }))
    ),
  read: (path) => {
    const text = contents.get(path);
    if (text === undefined || unreadable.includes(path)) {
      return Promise.reject(new Error(`cannot read ${path}`));
    }
    return Promise.resolve(bytesOf(text));
  },
});

const shout: SkillSummary = {
  description: "Shouts",
  files: ["shout/scripts/hello.ts", "shout/notes/a.md"],
  name: "shout",
};

/** A promise that stays pending until `open` is called. */
const gateOf = (): { gate: Promise<void>; open: () => void } => {
  let resolveGate: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    resolveGate = () => resolve();
  });
  return { gate, open: () => resolveGate() };
};

const shoutContents = (): Map<string, string> =>
  new Map([
    ["shout/SKILL.md", "---\nname: shout\n---\nShout things."],
    ["shout/scripts/hello.ts", "console.log('hi');"],
    ["shout/notes/a.md", "a note"],
  ]);

/** The command that points the skills link at the run's folder. */
const swapOf = (runId: string) => skillsSwapScript(WORKDIR, runId);

describe("placeSkills", () => {
  test("writes SKILL.md and nested skill files into the run's own folder, then points the link at it", async () => {
    const vm = createFakeVm();
    await placeSkills(vm, [shout], portOf(shoutContents()), "run-1");

    const staged = `${WORKDIR}/skills.run-1`;
    expect(textOf(vm.files.get(`${staged}/shout/SKILL.md`))).toBe(
      "---\nname: shout\n---\nShout things."
    );
    expect(textOf(vm.files.get(`${staged}/shout/scripts/hello.ts`))).toBe(
      "console.log('hi');"
    );
    expect(textOf(vm.files.get(`${staged}/shout/notes/a.md`))).toBe("a note");
    expect(vm.execCalls.map((call) => call.command)).toEqual([swapOf("run-1")]);
  });

  test("skips an unreadable file, places the rest, swaps, then throws an error naming it", async () => {
    const vm = createFakeVm();
    const port = portOf(shoutContents(), ["shout/scripts/hello.ts"]);

    await expect(placeSkills(vm, [shout], port, "run-1")).rejects.toThrow(
      "shout/scripts/hello.ts"
    );

    const staged = `${WORKDIR}/skills.run-1`;
    expect(vm.files.has(`${staged}/shout/SKILL.md`)).toBe(true);
    expect(vm.files.has(`${staged}/shout/notes/a.md`)).toBe(true);
    expect(vm.files.has(`${staged}/shout/scripts/hello.ts`)).toBe(false);
    expect(vm.execCalls.map((call) => call.command)).toEqual([swapOf("run-1")]);
  });

  test("two run ids stage in two different folders", async () => {
    const vm = createFakeVm();
    const { gate: firstGate, open: releaseFirst } = gateOf();
    const gatedPort = (gate: Promise<void>): SkillsPort => ({
      list: () => Promise.resolve([]),
      read: async (path) => {
        await gate;
        return bytesOf(path);
      },
    });
    const first = placeSkills(vm, [shout], gatedPort(firstGate), "run-1");
    await new Promise((resolve) => setTimeout(resolve, 0));
    await placeSkills(vm, [shout], portOf(shoutContents()), "run-2");
    releaseFirst();
    await first;

    expect(textOf(vm.files.get(`${WORKDIR}/skills.run-1/shout/SKILL.md`))).toBe(
      "shout/SKILL.md"
    );
    expect(textOf(vm.files.get(`${WORKDIR}/skills.run-2/shout/SKILL.md`))).toBe(
      "---\nname: shout\n---\nShout things."
    );
  });

  test("removes the staging folder and swaps nothing when a write fails", async () => {
    const vm = createFakeVm();
    const { writeFile } = vm;
    vm.writeFile = (path, bytes) =>
      path.startsWith(`${WORKDIR}/skills.run-1/shout/notes`)
        ? Promise.reject(new Error("disk full"))
        : writeFile(path, bytes);

    await expect(
      placeSkills(vm, [shout], portOf(shoutContents()), "run-1")
    ).rejects.toThrow("disk full");

    expect(vm.folders.has(`${WORKDIR}/skills.run-1`)).toBe(false);
    expect(vm.execCalls).toEqual([]);
  });

  test("removes the staging folder and throws with the stderr when the swap fails", async () => {
    const vm = createFakeVm();
    vm.onExec = () => ({
      exitCode: 1,
      stderr: "mv: cannot overwrite",
      stdout: "",
      timedOut: false,
      truncated: false,
    });

    await expect(
      placeSkills(vm, [shout], portOf(shoutContents()), "run-1")
    ).rejects.toThrow("mv: cannot overwrite");

    expect(vm.folders.has(`${WORKDIR}/skills.run-1`)).toBe(false);
  });

  test("sets the executable flag on flagged files in one command before the swap", async () => {
    const vm = createFakeVm();
    const flagged = ["shout/scripts/hello.ts", "shout/SKILL.md"];
    const executable: SkillSummary = { ...shout, executable: flagged };

    await placeSkills(
      vm,
      [executable],
      portOf(shoutContents(), [], flagged),
      "run-1"
    );

    expect(vm.execCalls[0]).toEqual({
      command: `chmod +x -- '/workspace/skills.run-1/shout/scripts/hello.ts' '/workspace/skills.run-1/shout/SKILL.md'`,
      cwd: "/workspace",
      maxOutputBytes: 4096,
      timeoutMs: 30_000,
    });
    expect(vm.execCalls[1]?.command).toBe(swapOf("run-1"));
  });

  test("quotes a path with a single quote for the shell", async () => {
    const vm = createFakeVm();
    const contents = new Map([
      ["odd/SKILL.md", "---\nname: odd\n---\nOdd."],
      ["odd/it's.sh", "echo"],
    ]);
    const odd: SkillSummary = {
      description: "Odd",
      executable: ["odd/it's.sh"],
      files: ["odd/it's.sh"],
      name: "odd",
    };

    await placeSkills(
      vm,
      [odd],
      portOf(contents, [], ["odd/it's.sh"]),
      "run-1"
    );

    expect(vm.execCalls[0]?.command).toBe(
      `chmod +x -- '/workspace/skills.run-1/odd/it'\\''s.sh'`
    );
  });

  test("throws with the stderr when the chmod fails, and swaps nothing", async () => {
    const vm = createFakeVm();
    vm.onExec = () => ({
      exitCode: 1,
      stderr: "chmod: cannot access 'x': No such file or directory",
      stdout: "",
      timedOut: false,
      truncated: false,
    });
    const flagged = ["shout/scripts/hello.ts"];

    await expect(
      placeSkills(
        vm,
        [{ ...shout, executable: flagged }],
        portOf(shoutContents(), [], flagged),
        "run-1"
      )
    ).rejects.toThrow(
      "Could not set the executable flag on skill files: chmod: cannot access 'x': No such file or directory"
    );
    expect(vm.folders.has(`${WORKDIR}/skills.run-1`)).toBe(false);
    expect(vm.execCalls).toHaveLength(1);
  });

  test("throws when the chmod times out", async () => {
    const vm = createFakeVm();
    vm.onExec = () => ({
      exitCode: 124,
      stderr: "",
      stdout: "",
      timedOut: true,
      truncated: false,
    });
    const flagged = ["shout/scripts/hello.ts"];

    await expect(
      placeSkills(
        vm,
        [{ ...shout, executable: flagged }],
        portOf(shoutContents(), [], flagged),
        "run-1"
      )
    ).rejects.toThrow("Could not set the executable flag on skill files");
  });

  test("makes an empty folder and links it when there are no skills", async () => {
    const vm = createFakeVm();

    await placeSkills(vm, [], portOf(new Map()), "run-1");

    expect(vm.folders.has(`${WORKDIR}/skills.run-1`)).toBe(true);
    expect(vm.files.size).toBe(0);
    expect(vm.execCalls.map((call) => call.command)).toEqual([swapOf("run-1")]);
  });
});

// The swap and cleanup scripts run in real bash on a temp folder that stands for the VM's /workspace.
describe("skillsSwapScript", () => {
  let root: string;
  const bash = (script: string) => {
    const done = spawnSync("bash", ["-c", script]);
    return { exitCode: done.status, stderr: done.stderr.toString() };
  };
  const OK = { exitCode: 0, stderr: "" };
  const stage = (runId: string, text: string) => {
    mkdirSync(join(root, `skills.${runId}`, "shout"), { recursive: true });
    writeFileSync(join(root, `skills.${runId}`, "shout", "SKILL.md"), text);
  };
  const skillText = () =>
    readFileSync(join(root, "skills", "shout", "SKILL.md"), "utf8");

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "vm-skills-"));
  });
  afterEach(() => {
    rmSync(root, { force: true, recursive: true });
  });

  test("a fresh VM gets the skills folder as a link to the run's folder", () => {
    stage("r1", "one");

    expect(bash(skillsSwapScript(root, "r1"))).toEqual(OK);

    expect(lstatSync(join(root, "skills")).isSymbolicLink()).toBe(true);
    expect(readlinkSync(join(root, "skills"))).toBe("skills.r1");
    expect(skillText()).toBe("one");
  });

  test("a real skills folder from before the link is replaced once", () => {
    mkdirSync(join(root, "skills", "shout"), { recursive: true });
    writeFileSync(join(root, "skills", "shout", "SKILL.md"), "legacy");
    stage("r1", "one");

    expect(bash(skillsSwapScript(root, "r1"))).toEqual(OK);

    expect(readlinkSync(join(root, "skills"))).toBe("skills.r1");
    expect(skillText()).toBe("one");
    expect(readdirSync(root).sort()).toEqual(["skills", "skills.r1"]);
  });

  test("the next run's swap points the link at its folder and removes the folder it replaced", () => {
    stage("r1", "one");
    stage("r2", "two");
    bash(skillsSwapScript(root, "r1"));

    expect(bash(skillsSwapScript(root, "r2"))).toEqual(OK);

    expect(readlinkSync(join(root, "skills"))).toBe("skills.r2");
    expect(skillText()).toBe("two");
    expect(existsSync(join(root, "skills.r1"))).toBe(false);
  });

  test("a reader never finds the skills folder missing while two sessions start runs", () => {
    stage("first", "first");
    bash(skillsSwapScript(root, "first"));
    // Each start stages its own folder and swaps once, as a run does. The scripts sit outside the folder that stands for /workspace.
    const scripts = mkdtempSync(join(tmpdir(), "vm-skills-scripts-"));
    const starts = (session: string) =>
      Array.from({ length: 15 }, (_, index) => {
        const runId = `${session}${index}`;
        const file = join(scripts, `${runId}.sh`);
        writeFileSync(
          file,
          `mkdir -p '${root}/skills.${runId}/shout' && echo ${runId} > '${root}/skills.${runId}/shout/SKILL.md'\n${skillsSwapScript(root, runId)}\n`
        );
        return `bash '${file}'`;
      }).join("; ");
    const finished = join(scripts, "finished");
    // Reads until both sessions are done, with a short pause between reads and a cap on the count.
    const reader = `missing=0; for i in $(seq 1 3000); do [ -e '${finished}' ] && break; [ -e '${root}/skills/shout/SKILL.md' ] || missing=$((missing + 1)); sleep 0.001; done; echo "$missing"`;

    const done = spawnSync("bash", [
      "-c",
      `( (${starts("a")}) & (${starts("b")}) & wait; touch '${finished}' ) & out=$(${reader}); wait; echo "$out"`,
    ]);
    rmSync(scripts, { force: true, recursive: true });

    expect(done.stdout.toString().trim()).toBe("0");
    expect(lstatSync(join(root, "skills")).isSymbolicLink()).toBe(true);
  });

  test("the cleanup removes the run's scratch, and its skills folder only when the link points elsewhere", () => {
    stage("r1", "one");
    stage("r2", "two");
    for (const run of ["r1", "r2"]) {
      mkdirSync(join(root, "tmp", run), { recursive: true });
      mkdirSync(join(root, "input", run), { recursive: true });
    }
    bash(skillsSwapScript(root, "r2"));

    expect(bash(runScratchCleanupScript(root, "r2"))).toEqual(OK);
    expect(existsSync(join(root, "tmp", "r2"))).toBe(false);
    expect(existsSync(join(root, "input", "r2"))).toBe(false);
    expect(existsSync(join(root, "skills.r2"))).toBe(true);

    expect(bash(runScratchCleanupScript(root, "r1"))).toEqual(OK);
    expect(existsSync(join(root, "skills.r1"))).toBe(false);
    expect(existsSync(join(root, "tmp", "r1"))).toBe(false);
    expect(skillText()).toBe("two");
  });
});

describe("removeRunScratch", () => {
  test("runs the cleanup script for the run, and a failure only warns", async () => {
    const vm = createFakeVm();
    await removeRunScratch(vm, "run-1");
    expect(vm.execCalls.map((call) => call.command)).toEqual([
      runScratchCleanupScript(WORKDIR, "run-1"),
    ]);

    vm.onExec = () => Promise.reject(new Error("vm gone"));
    const warn = spyOn(console, "warn").mockImplementation(() => undefined);
    await expect(removeRunScratch(vm, "run-1")).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});

describe("placeInputFiles", () => {
  test("writes each file and returns the paths in the given order", async () => {
    const vm = createFakeVm();

    const paths = await placeInputFiles(vm, "run-1", [
      { bytes: bytesOf("first"), name: "one.txt" },
      { bytes: bytesOf("second"), name: "dir/two.csv" },
    ]);

    expect(paths).toEqual([`${RUN_INPUT}/one.txt`, `${RUN_INPUT}/two.csv`]);
    expect(textOf(vm.files.get(`${RUN_INPUT}/one.txt`))).toBe("first");
    expect(textOf(vm.files.get(`${RUN_INPUT}/two.csv`))).toBe("second");
  });

  test("files of the same name from two runs go to two folders", async () => {
    const vm = createFakeVm();

    const first = await placeInputFiles(vm, "run-1", [
      { bytes: bytesOf("first run"), name: "report.pdf" },
    ]);
    const second = await placeInputFiles(vm, "run-2", [
      { bytes: bytesOf("second run"), name: "report.pdf" },
    ]);

    expect(first).toEqual([`${INPUT}/run-1/report.pdf`]);
    expect(second).toEqual([`${INPUT}/run-2/report.pdf`]);
    expect(textOf(vm.files.get(`${INPUT}/run-1/report.pdf`))).toBe("first run");
    expect(textOf(vm.files.get(`${INPUT}/run-2/report.pdf`))).toBe(
      "second run"
    );
  });

  test("renames duplicate names before the extension", async () => {
    const vm = createFakeVm();

    const paths = await placeInputFiles(vm, "run-1", [
      { bytes: bytesOf("1"), name: "a.txt" },
      { bytes: bytesOf("2"), name: "a.txt" },
      { bytes: bytesOf("3"), name: "a.txt" },
      { bytes: bytesOf("4"), name: "b" },
      { bytes: bytesOf("5"), name: "b" },
    ]);

    expect(paths).toEqual([
      `${RUN_INPUT}/a.txt`,
      `${RUN_INPUT}/a-2.txt`,
      `${RUN_INPUT}/a-3.txt`,
      `${RUN_INPUT}/b`,
      `${RUN_INPUT}/b-2`,
    ]);
    expect(textOf(vm.files.get(`${RUN_INPUT}/a-2.txt`))).toBe("2");
  });

  test("does not reuse a name that a renamed file already took", async () => {
    const vm = createFakeVm();

    const paths = await placeInputFiles(vm, "run-1", [
      { bytes: bytesOf("1"), name: "a.txt" },
      { bytes: bytesOf("2"), name: "a-2.txt" },
      { bytes: bytesOf("3"), name: "a.txt" },
    ]);

    expect(paths).toEqual([
      `${RUN_INPUT}/a.txt`,
      `${RUN_INPUT}/a-2.txt`,
      `${RUN_INPUT}/a-3.txt`,
    ]);
  });

  test("keeps hostile names inside the input folder", async () => {
    const vm = createFakeVm();

    const paths = await placeInputFiles(vm, "run-1", [
      { bytes: bytesOf("1"), name: "../../etc/passwd" },
      { bytes: bytesOf("2"), name: "dir/" },
      { bytes: bytesOf("3"), name: ".." },
      { bytes: bytesOf("4"), name: "." },
      { bytes: bytesOf("5"), name: "" },
      { bytes: bytesOf("6"), name: "/" },
      { bytes: bytesOf("7"), name: "x\0y.txt" },
      { bytes: bytesOf("8"), name: ".env" },
    ]);

    expect(paths).toEqual([
      `${RUN_INPUT}/passwd`,
      `${RUN_INPUT}/file`,
      `${RUN_INPUT}/file-2`,
      `${RUN_INPUT}/file-3`,
      `${RUN_INPUT}/file-4`,
      `${RUN_INPUT}/file-5`,
      `${RUN_INPUT}/xy.txt`,
      `${RUN_INPUT}/.env`,
    ]);
    for (const path of paths) {
      expect(path.startsWith(`${RUN_INPUT}/`)).toBe(true);
      expect(path.slice(RUN_INPUT.length + 1)).not.toContain("/");
    }
  });

  test("returns no paths and keeps the folder when there are no files", async () => {
    const vm = createFakeVm();

    const paths = await placeInputFiles(vm, "run-1", []);

    expect(paths).toEqual([]);
    expect(vm.folders.has(RUN_INPUT)).toBe(true);
    expect(vm.files.size).toBe(0);
  });
});

describe("withPlacedPaths", () => {
  test("adds the paths to a text message", () => {
    expect(withPlacedPaths("hello", ["/workspace/input/a.txt"])).toBe(
      "hello\n\nThe attached files are also in the Linux VM at: /workspace/input/a.txt"
    );
  });

  test("adds the paths to the first text block only and leaves images alone", () => {
    const image = { data: "x", mimeType: "image/png", type: "image" } as const;
    const result = withPlacedPaths(
      [{ text: "see", type: "text" }, image, { text: "more", type: "text" }],
      ["/workspace/input/a.png", "/workspace/input/b.txt"]
    );
    expect(result).toEqual([
      {
        text: "see\n\nThe attached files are also in the Linux VM at: /workspace/input/a.png, /workspace/input/b.txt",
        type: "text",
      },
      image,
      { text: "more", type: "text" },
    ]);
  });

  test("changes nothing when no file was placed", () => {
    expect(withPlacedPaths("hello", [])).toBe("hello");
  });
});
