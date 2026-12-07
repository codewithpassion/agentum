// The library copy of a Linux VM lives at `/library`, the path the isolate
// uses for the same files. It used to live at `/workspace/library`, and
// agents' commands and skills still name that path (bruce-ops has many), so
// it becomes a link to `/library`. A VM that was running before the move
// still holds a real `/workspace/library` with its manifest: the first sync
// moves both to the new place, once, before it reads either.
import {
  type LinuxVm,
  VM_LEGACY_LIBRARY_DIR,
  VM_LIBRARY_DIR,
} from "./vm-port.ts";

const LINK_TIMEOUT_MS = 120_000;
const LINK_OUTPUT_BYTES = 4096;
const MANIFEST_SUFFIX = ".manifest.json";

const quoted = (path: string): string => `'${path.replaceAll("'", "'\\''")}'`;

/**
 * The bash script that makes `legacy` a link to `library`. A real folder at
 * `legacy` is moved to `library` with its manifest (`<folder>.manifest.json`
 * beside it). When `library` is a real folder too, its files win over the
 * old copy's, because they are the newer work, and its own manifest is kept.
 * A file in neither manifest is sent as a new file by the next push, the rule
 * for any local file. Running it again changes nothing.
 */
export const libraryLinkScript = (library: string, legacy: string): string =>
  [
    "set -eu",
    `lib=${quoted(library)}`,
    `old=${quoted(legacy)}`,
    `if [ -L "$lib" ]; then rm -f "$lib"; fi`,
    `if [ -d "$old" ] && [ ! -L "$old" ]; then`,
    `  if [ -d "$lib" ]; then cp -a "$lib/." "$old/"; rm -rf "$lib"; fi`,
    `  mv "$old" "$lib"`,
    `  if [ -f "$old${MANIFEST_SUFFIX}" ]; then`,
    `    if [ -e "$lib${MANIFEST_SUFFIX}" ]; then rm -f "$old${MANIFEST_SUFFIX}"; else mv "$old${MANIFEST_SUFFIX}" "$lib${MANIFEST_SUFFIX}"; fi`,
    "  fi",
    "fi",
    `mkdir -p "$lib" "$(dirname "$old")"`,
    `ln -sfnT "$lib" "$old"`,
  ].join("\n");

/**
 * Makes `/workspace/library` a link to `/library` in the VM, moving an old
 * copy first. Returns false when that failed, which is logged: the sync then
 * fills `/library` from scratch, and the old path is not linked.
 */
export const linkLibrary = async (vm: LinuxVm): Promise<boolean> => {
  try {
    const result = await vm.exec({
      command: libraryLinkScript(VM_LIBRARY_DIR, VM_LEGACY_LIBRARY_DIR),
      maxOutputBytes: LINK_OUTPUT_BYTES,
      timeoutMs: LINK_TIMEOUT_MS,
    });
    if (result.exitCode === 0) {
      return true;
    }
    console.warn(
      `PiRun: linking ${VM_LEGACY_LIBRARY_DIR} to ${VM_LIBRARY_DIR} failed (exit ${result.exitCode}): ${result.stderr.slice(0, 500)}`
    );
  } catch (error) {
    console.warn(
      `PiRun: linking ${VM_LEGACY_LIBRARY_DIR} to ${VM_LIBRARY_DIR} failed`,
      error instanceof Error ? error.message : String(error)
    );
  }
  return false;
};
