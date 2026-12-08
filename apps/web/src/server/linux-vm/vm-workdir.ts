import { type PiInput, uniqueFileNames, withNote } from "../pi-run-files.ts";
import type { SkillSummary, SkillsPort } from "../pi-run-skills.ts";
import { type LinuxVm, VM_WORKDIR } from "./vm-port.ts";

const INPUT_DIR = `${VM_WORKDIR}/input`;
const SKILL_FILE = "SKILL.md";
const CHMOD_TIMEOUT_MS = 30_000;
const CHMOD_OUTPUT_BYTES = 4096;

export interface InputFile {
  bytes: Uint8Array;
  name: string;
}

const parentOf = (path: string): string => path.slice(0, path.lastIndexOf("/"));

/** Writes one skill file under `folder`. Returns its path when the port cannot read it. */
const placeSkillFile = async (
  vm: LinuxVm,
  port: SkillsPort,
  folder: string,
  path: string
): Promise<string | undefined> => {
  let bytes: Uint8Array;
  try {
    bytes = await port.read(path);
  } catch {
    return path;
  }
  const target = `${folder}/${path}`;
  await vm.mkdir(parentOf(target), { recursive: true });
  await vm.writeFile(target, bytes);
};

/** Writes a skill's SKILL.md and other files under `folder`. Returns the paths that could not be read. */
const placeSkill = async (
  vm: LinuxVm,
  port: SkillsPort,
  folder: string,
  skill: SkillSummary
): Promise<string[]> => {
  const paths = [`${skill.name}/${SKILL_FILE}`, ...skill.files];
  const results = await Promise.all(
    paths.map((path) => placeSkillFile(vm, port, folder, path))
  );
  return results.filter((path): path is string => path !== undefined);
};

const shellQuote = (text: string): string =>
  `'${text.replaceAll("'", "'\\''")}'`;

/** Sets the executable flag on the placed files under `folder` in one command. */
const markExecutable = async (
  vm: LinuxVm,
  folder: string,
  paths: readonly string[]
): Promise<void> => {
  const targets = paths
    .map((path) => shellQuote(`${folder}/${path}`))
    .join(" ");
  const result = await vm.exec({
    command: `chmod +x -- ${targets}`,
    cwd: VM_WORKDIR,
    maxOutputBytes: CHMOD_OUTPUT_BYTES,
    timeoutMs: CHMOD_TIMEOUT_MS,
  });
  if (result.timedOut || result.exitCode !== 0) {
    throw new Error(
      `Could not set the executable flag on skill files: ${result.stderr}`
    );
  }
};

const SWAP_TIMEOUT_MS = 30_000;
const SWAP_OUTPUT_BYTES = 4096;

/**
 * The bash script that points `<workdir>/skills` at the run's folder
 * `skills.<runId>`. The link is made under a name of the run's own and moved
 * onto `skills` with `mv -T`, which is one rename(2), so a reader never finds
 * `skills` missing. A real `skills` folder from before the link is moved aside
 * once and removed. The folder the link pointed at before is removed after
 * the swap: nothing reads it by its own name. Another run's staging folder is
 * never touched, because a folder is a link target only once it is complete.
 */
export const skillsSwapScript = (workdir: string, runId: string): string =>
  [
    "set -eu",
    `cd ${shellQuote(workdir)}`,
    `own=${shellQuote(`skills.${runId}`)}`,
    `next=${shellQuote(`skills.next.${runId}`)}`,
    `legacy=${shellQuote(`skills.legacy.${runId}`)}`,
    "old=$(readlink skills 2>/dev/null || true)",
    `ln -sfn "$own" "$next"`,
    // Another run may move the old folder first, so a failed move here is fine; the next move fails if the folder is still there.
    `if [ -d skills ] && [ ! -L skills ]; then mv -T skills "$legacy" 2>/dev/null || true; fi`,
    `mv -T "$next" skills`,
    `rm -rf "$legacy"`,
    `case "$old" in skills.*) if [ "$old" != "$own" ]; then rm -rf -- "$old"; fi ;; esac`,
  ].join("\n");

/**
 * The bash script that removes a run's scratch when it ends: its temp and
 * input folders, and its skills folder unless the skills link still points at
 * it. Running it twice changes nothing.
 */
export const runScratchCleanupScript = (
  workdir: string,
  runId: string
): string =>
  [
    "set -u",
    `cd ${shellQuote(workdir)} || exit 0`,
    `rm -rf -- ${shellQuote(`tmp/${runId}`)} ${shellQuote(`input/${runId}`)} ${shellQuote(`skills.next.${runId}`)}`,
    `if [ "$(readlink skills 2>/dev/null)" != ${shellQuote(`skills.${runId}`)} ]; then rm -rf -- ${shellQuote(`skills.${runId}`)}; fi`,
  ].join("\n");

/**
 * Removes a run's scratch from the VM once the run is over. Never throws: a
 * folder left behind is scratch, and a VM restart clears it.
 */
export const removeRunScratch = async (
  vm: LinuxVm,
  runId: string
): Promise<void> => {
  try {
    const result = await vm.exec({
      command: runScratchCleanupScript(VM_WORKDIR, runId),
      maxOutputBytes: SWAP_OUTPUT_BYTES,
      timeoutMs: SWAP_TIMEOUT_MS,
    });
    if (result.exitCode !== 0) {
      console.warn(
        `PiRun: removing the scratch of run ${runId} from the VM failed (exit ${result.exitCode}): ${result.stderr.slice(0, 500)}`
      );
    }
  } catch (error) {
    console.warn(
      `PiRun: removing the scratch of run ${runId} from the VM failed`,
      error instanceof Error ? error.message : String(error)
    );
  }
};

/** Points the skills link at the run's folder. Throws with the script's stderr when it fails. */
const swapIn = async (vm: LinuxVm, runId: string): Promise<void> => {
  const result = await vm.exec({
    command: skillsSwapScript(VM_WORKDIR, runId),
    maxOutputBytes: SWAP_OUTPUT_BYTES,
    timeoutMs: SWAP_TIMEOUT_MS,
  });
  if (result.timedOut || result.exitCode !== 0) {
    throw new Error(`Could not put the skills in place: ${result.stderr}`);
  }
};

/**
 * Puts the run's skills at `${VM_WORKDIR}/skills`. The files are written to
 * the run's own folder, `${VM_WORKDIR}/skills.${runId}`, and the skills folder
 * is then a link that is pointed at it in one rename (`skillsSwapScript`).
 * The VM is shared by every session of an agent, so a run must never leave
 * the skills folder missing or half written for another run's call. A skill
 * that was deleted does not stay, because the run's folder starts empty.
 * Files that cannot be read are skipped. The folder is still put in place,
 * and then an error naming them is thrown. Files flagged as executable get the
 * executable flag in one command before the swap. If anything fails before
 * the swap, the run's folder is removed and the link stays as it was.
 */
export const placeSkills = async (
  vm: LinuxVm,
  skills: readonly SkillSummary[],
  port: SkillsPort,
  runId: string
): Promise<void> => {
  const staging = `${VM_WORKDIR}/skills.${runId}`;
  let skipped: string[];
  try {
    await vm.remove(staging, { force: true, recursive: true });
    await vm.mkdir(staging, { recursive: true });
    skipped = (
      await Promise.all(
        skills.map((skill) => placeSkill(vm, port, staging, skill))
      )
    ).flat();
    const executable = skills.flatMap((skill) => skill.executable ?? []);
    if (skipped.length === 0 && executable.length > 0) {
      await markExecutable(vm, staging, executable);
    }
    await swapIn(vm, runId);
  } catch (error) {
    await vm.remove(staging, { force: true, recursive: true });
    throw error;
  }
  if (skipped.length > 0) {
    throw new Error(
      `Could not read skill files, so they were not placed: ${skipped.join(", ")}`
    );
  }
};

/**
 * Writes the run's input files to `${VM_WORKDIR}/input/<runId>` and returns
 * their absolute paths, in the order given. Each run has its own folder, so a
 * file of another run with the same name never replaces it. Names are made
 * unique within the call. The folder goes when the run ends
 * (`removeRunScratch`).
 */
export const placeInputFiles = async (
  vm: LinuxVm,
  runId: string,
  files: readonly InputFile[]
): Promise<string[]> => {
  const folder = `${INPUT_DIR}/${runId}`;
  await vm.mkdir(folder, { recursive: true });
  const names = uniqueFileNames(files.map((file) => file.name));
  const placed = files.map((file, index) => ({
    bytes: file.bytes,
    path: `${folder}/${names[index]}`,
  }));
  await Promise.all(placed.map(({ bytes, path }) => vm.writeFile(path, bytes)));
  return placed.map(({ path }) => path);
};

/** The message with a line saying where the attached files are in the VM, added to its first text. */
export const withPlacedPaths = (
  content: PiInput,
  paths: readonly string[]
): PiInput => {
  if (paths.length === 0) {
    return content;
  }
  return withNote(
    content,
    `\n\nThe attached files are also in the Linux VM at: ${paths.join(", ")}`
  );
};
