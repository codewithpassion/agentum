// What a library write tells the model: where the file landed, its size, and
// whether it is in the run's task folder, which is what the task's Files panel
// shows. Every tool that writes library files uses these words.

/** A byte count for people: bytes, KB or MB. */
export const formatBytes = (bytes: number): string => {
  if (bytes < 1024) {
    return `${bytes} bytes`;
  }
  if (bytes < 1024 * 1024) {
    return `${Math.round(bytes / 1024)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
};

/** True when `path` is the task folder or under it. Both are library paths without a leading slash. */
export const inTaskFolder = (path: string, taskFolder: string): boolean =>
  path === taskFolder || path.startsWith(`${taskFolder}/`);

/**
 * One sentence or two: `Saved /library/<path> (<size>).`, then whether that is
 * in the task folder. `path` and `taskFolder` are library paths without a
 * leading slash. Without a task folder (no run) only the first sentence.
 */
export const libraryWriteReceipt = ({
  bytes,
  path,
  taskFolder,
}: {
  bytes: number;
  path: string;
  taskFolder?: string;
}): string => {
  const saved = `Saved /library/${path} (${formatBytes(bytes)}).`;
  if (taskFolder === undefined) {
    return saved;
  }
  return inTaskFolder(path, taskFolder)
    ? `${saved} It is in this run's task folder, so it shows in the task's Files panel.`
    : `${saved} It is not in this run's task folder, /library/${taskFolder}/, so it does not show in the task's Files panel.`;
};
