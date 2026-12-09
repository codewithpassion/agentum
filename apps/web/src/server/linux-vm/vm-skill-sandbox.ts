/**
 * Runs a skill script in the session's Linux VM with bun. The script's files
 * go into the run's own temp folder first, `<TMPDIR>/skill-run/<skill>`, so two
 * runs of one skill never share or overwrite each other's copy, and the
 * script runs in the agent's home folder, so it can read and write the agent's
 * files. Besides HOME, the CA variable once the platform CA is trusted (set by
 * the VM), a minimal PATH and the run's TMPDIR, the command sees only the
 * variables in `input.env`.
 * `input.proxy` needs no action here: the platform routes the VM's HTTPS
 * requests through the proxy, so the script never sees a proxy secret. The
 * run token the proxy books a request by comes in `input.env`. Output is masked by the caller, not here. A VM that fails
 * rejects the run, which the caller reports as a failed sandbox.
 */

import {
  type SandboxRunInput,
  type SandboxRunResult,
  type SkillScriptSandbox,
  TIMEOUT_EXIT_CODE,
} from "../skill-scripts/sandbox-port.ts";
import { type LinuxVm, VM_HOME_DIR, vmRunTmpDir } from "./vm-port.ts";

/** Quotes one argument for the shell. A single quote closes the quoting, adds an escaped quote, and reopens it. */
const shellQuote = (text: string): string =>
  `'${text.replaceAll("'", "'\\''")}'`;

const parentOf = (path: string): string => path.slice(0, path.lastIndexOf("/"));

const placeFiles = async (
  vm: LinuxVm,
  folder: string,
  files: SandboxRunInput["files"]
): Promise<void> => {
  await Promise.all(
    files.map(async (file) => {
      const path = `${folder}/${file.path}`;
      await vm.mkdir(parentOf(path), { recursive: true });
      await vm.writeFile(path, file.bytes);
    })
  );
};

const commandFor = (input: SandboxRunInput, entryPath: string): string =>
  ["bun", shellQuote(entryPath), ...input.args.map(shellQuote)].join(" ");

export const vmSkillSandbox = (
  vm: LinuxVm,
  runId: string
): SkillScriptSandbox => ({
  run: async (input: SandboxRunInput): Promise<SandboxRunResult> => {
    const tmp = vmRunTmpDir(runId);
    const folder = `${tmp}/skill-run/${input.skill}`;
    // Made on every call, so TMPDIR is there even after the VM slept or restarted.
    await vm.mkdir(folder, { recursive: true });
    await placeFiles(vm, folder, input.files);
    const result = await vm.exec({
      command: commandFor(input, `${folder}/${input.entry}`),
      cwd: VM_HOME_DIR,
      env: { ...input.env, TMPDIR: tmp },
      maxOutputBytes: input.maxOutputBytes,
      timeoutMs: input.timeoutMs,
    });
    if (!result.timedOut) {
      return {
        exitCode: result.exitCode,
        stderr: result.stderr,
        stdout: result.stdout,
      };
    }
    const note = `timed out after ${input.timeoutMs / 1000} s`;
    const separator =
      result.stderr === "" || result.stderr.endsWith("\n") ? "" : "\n";
    return {
      exitCode: TIMEOUT_EXIT_CODE,
      stderr: `${result.stderr}${separator}${note}`,
      stdout: result.stdout,
    };
  },
});
