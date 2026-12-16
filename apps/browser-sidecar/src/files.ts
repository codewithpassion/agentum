import { unlink, writeFile } from "node:fs/promises";
import type { EngineDeps } from "@repo/browser-engine";

const safeExtension = /\.[a-z0-9]{1,12}$/i;

/** Upload staging in the sidecar's working folder: 0600 files the daemon's user owns. */
export const files: NonNullable<EngineDeps["files"]> = {
  remove: unlink,
  async stage(bytes, fileName) {
    const extension = safeExtension.exec(fileName)?.[0] ?? "";
    const path = `${process.cwd()}/upload-${crypto.randomUUID()}${extension}`;
    await writeFile(path, bytes, { flag: "wx", mode: 0o600 });
    return path;
  },
};
