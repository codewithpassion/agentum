/** The runtimes whose agents can run more than one task at once, so the settings show the field. */
export const showsLiveRunLimit = (runtime: string): boolean =>
  runtime === "cloud" || runtime === "machine";
