import type { CloudRunnerPort } from "@repo/services/cloud/types";
import type { PiRun } from "./pi-run.ts";

/**
 * The services' view of the cloud runner: one Durable Object per session
 * conversation. `nameOf` turns a session id into the object's name
 * (`cloudRunnerName`), which changes when the session moves back to Cloud.
 * Without it, the name is the session id.
 */
export const durableRunnerPort = (
  namespace: DurableObjectNamespace<PiRun>,
  nameOf: (sessionId: string) => Promise<string> = (sessionId) =>
    Promise.resolve(sessionId)
): CloudRunnerPort => {
  const runnerOf = async (sessionId: string) =>
    namespace.get(namespace.idFromName(await nameOf(sessionId)));
  return {
    answered: async (runId, sessionId, requestId) =>
      (await runnerOf(sessionId)).requestAnswered(runId, requestId),
    cancel: async (runId, sessionId) =>
      (await runnerOf(sessionId)).cancelRun(runId),
    libraryChanged: async (sessionId, paths) =>
      (await runnerOf(sessionId)).libraryChanged(paths),
    start: async (input) =>
      (await runnerOf(input.run.sessionId)).startRun(input),
    steer: async (runId, sessionId, message) =>
      (await runnerOf(sessionId)).steerRun(runId, message),
  };
};
