import type { BrowserCall, Reply } from "../../../container/browser/rpc.ts";
import type { LinuxVm } from "./vm-port.ts";
import { VmFileError } from "./vm-port.ts";
import type { VmReply, VmSession } from "./vm-session.ts";

/** Turns a reply of the Durable Object back into a value or the file error it carried. */
const unwrap = async <T>(reply: Promise<VmReply<T>>): Promise<T> => {
  const settled = await reply;
  if (settled.ok) {
    return settled.value;
  }
  throw new VmFileError(settled.code, settled.message);
};

/**
 * The agent's Linux VM, reached through its Durable Object. The object is named
 * by the agent id, so sessions of one agent share one VM and one disk. When two
 * sessions write the same file, the last write wins.
 */
export const durableVm = (
  namespace: DurableObjectNamespace<VmSession>,
  agentId: string
): LinuxVm & { browser: (input: BrowserCall) => Promise<Reply> } => {
  const stub = namespace.get(namespace.idFromName(agentId));
  return {
    browser: (input) =>
      (stub as unknown as Pick<VmSession, "browser">).browser(input),
    checkpoint: (run) => stub.checkpoint(run),
    exec: (input) => stub.exec(input),
    list: (path) => unwrap(stub.list(path)),
    lockLibrary: (owner, ttlMs) => stub.lockLibrary(owner, ttlMs),
    mkdir: (path, options) => unwrap(stub.mkdir(path, options)),
    readFile: (path) => unwrap(stub.readFile(path)),
    releaseEgress: (runId) => stub.releaseEgress(runId),
    remove: (path, options) => unwrap(stub.remove(path, options)),
    rename: (from, to) => unwrap(stub.rename(from, to)),
    setEgress: (egress) => stub.setEgress(egress),
    setRun: (run) => stub.setRun(run),
    stat: (path) => unwrap(stub.stat(path)),
    unlockLibrary: (owner) => stub.unlockLibrary(owner),
    writeFile: (path, bytes) => unwrap(stub.writeFile(path, bytes)),
  };
};
