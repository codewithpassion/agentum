import { DurableObject } from "cloudflare:workers";
import { DirectoryBackup, Files } from "@cloudflare/sandbox";
import { compose } from "../compose.ts";
import { recordSnapshot } from "./snapshot-event.ts";
import { createVmCore, type VmContainer, type VmProcess } from "./vm-core.ts";
import { type LinuxVm, VmFileError } from "./vm-port.ts";

/** The Worker's R2 bucket that holds the snapshots, under this prefix. */
const SNAPSHOT_BINDING = "FILES";
const SNAPSHOT_PREFIX = "vm-snapshots/";
const DEFAULT_IDLE_SECONDS = 180;
const INSTANCE = "standard-4";

/** What a call answers. A file error is a value, because an error thrown across RPC loses its code. */
export type VmReply<T> =
  | { ok: true; value: T }
  | { code: VmFileError["code"]; message: string; ok: false };

const reply = async <T>(task: Promise<T>): Promise<VmReply<T>> => {
  try {
    return { ok: true, value: await task };
  } catch (error) {
    if (error instanceof VmFileError) {
      return { code: error.code, message: error.message, ok: false };
    }
    throw error;
  }
};

const idleMsOf = (env: Env): number => {
  const seconds = Number(env.LINUX_VM_IDLE_SECONDS);
  return (
    (Number.isFinite(seconds) && seconds > 0 ? seconds : DEFAULT_IDLE_SECONDS) *
    1000
  );
};

/**
 * One agent's Linux VM: a Sandbox SDK container, named by the agent id. Every
 * session of the agent reaches this same VM. The snapshot covers only
 * `/workspace/home`; the rest of `/workspace` is scratch. The logic is in
 * `vm-core.ts`. This class is the part only a real
 * Worker can run: the container, the Sandbox SDK's file and backup classes, and
 * the alarm. Nothing of the Worker's `env` goes into the container: it starts
 * with no environment variables, and commands run with the ones they are given
 * and a HOME folder. It has HTTPS intercepts for the hosts of a proxy secret,
 * which the Worker's `SecretsOutbound` answers for the run whose token the
 * request carries, so the secret value never enters the VM.
 */
export class VmSession extends DurableObject<Env> {
  readonly #core: ReturnType<typeof createVmCore>;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const { container } = ctx;
    if (!container) {
      throw new Error("VmSession needs a container, see wrangler.jsonc");
    }
    const vmContainer: VmContainer = {
      destroy: (reason) => container.destroy(reason),
      exec: async (command, options) =>
        (await container.exec(command, options)) as VmProcess,
      get running() {
        return container.running;
      },
      setInactivityTimeout: (ms) => container.setInactivityTimeout(ms),
      start: () => {
        container.start({
          enableInternet: true,
          image: container.images.base,
          instance: INSTANCE,
        });
        // A container that dies on its own (a bad image, an out of memory kill) says why only here.
        container.monitor().catch((error: unknown) => {
          // `destroy(reason)` rejects with its reason, a string: that is our own stop, not a failure.
          if (typeof error !== "string") {
            console.error(
              "VmSession: the container stopped",
              error instanceof Error ? error.message : String(error)
            );
          }
        });
      },
    };
    this.#core = createVmCore({
      backups: new DirectoryBackup(
        container,
        ctx.exports.DirectoryBackupGateway,
        { binding: SNAPSHOT_BINDING, prefix: SNAPSHOT_PREFIX }
      ),
      browserStates: () =>
        compose(env, import.meta.env.DEV, (w) => ctx.waitUntil(w), ctx.exports)
          .services.browserStates,
      container: vmContainer,
      deleteAlarm: () => ctx.storage.deleteAlarm(),
      files: new Files(container),
      idleMs: idleMsOf(env),
      label: ctx.id.name ?? ctx.id.toString(),
      network: {
        intercept: async (hosts, props) => {
          const entrypoint = ctx.exports.SecretsOutbound({
            props: { source: "vm", ...props },
          });
          await Promise.all(
            hosts.map((host) =>
              container.interceptOutboundHttps(host, entrypoint)
            )
          );
        },
      },
      report: (run, snapshot) =>
        recordSnapshot(
          compose(
            env,
            import.meta.env.DEV,
            (w) => ctx.waitUntil(w),
            ctx.exports
          ).services,
          run,
          snapshot
        ),
      setAlarm: (at) => ctx.storage.setAlarm(at),
      storage: ctx.storage,
    });
    // A restarted object has lost the container's inactivity timeout, and the container would stop without a snapshot.
    ctx.blockConcurrencyWhile(async () => {
      try {
        await this.#core.wake();
      } catch (error) {
        // A failure here would reset the object and drop the call in flight. The alarm sets the timeout again.
        console.warn(
          "VmSession: setting the inactivity timeout failed",
          error instanceof Error ? error.message : String(error)
        );
      }
    });
  }

  /** The platform calls this when an alarm set by the core comes due. */
  override alarm(): Promise<void> {
    return this.#core.alarm();
  }

  // The calls below are RPC from the PiRun Durable Object, through `durable-vm.ts`.

  browser(input: import("../../../container/browser/rpc.ts").BrowserCall) {
    return this.#core.browser(input);
  }

  checkpoint(...args: Parameters<LinuxVm["checkpoint"]>) {
    return this.#core.checkpoint(...args);
  }

  exec(...args: Parameters<LinuxVm["exec"]>) {
    return this.#core.exec(...args);
  }

  list(...args: Parameters<LinuxVm["list"]>) {
    return reply(this.#core.list(...args));
  }

  lockLibrary(...args: Parameters<LinuxVm["lockLibrary"]>) {
    return this.#core.lockLibrary(...args);
  }

  mkdir(...args: Parameters<LinuxVm["mkdir"]>) {
    return reply(this.#core.mkdir(...args));
  }

  readFile(...args: Parameters<LinuxVm["readFile"]>) {
    return reply(this.#core.readFile(...args));
  }

  remove(...args: Parameters<LinuxVm["remove"]>) {
    return reply(this.#core.remove(...args));
  }

  rename(...args: Parameters<LinuxVm["rename"]>) {
    return reply(this.#core.rename(...args));
  }

  stat(...args: Parameters<LinuxVm["stat"]>) {
    return reply(this.#core.stat(...args));
  }

  unlockLibrary(...args: Parameters<LinuxVm["unlockLibrary"]>) {
    return this.#core.unlockLibrary(...args);
  }

  writeFile(...args: Parameters<LinuxVm["writeFile"]>) {
    return reply(this.#core.writeFile(...args));
  }

  setEgress(...args: Parameters<LinuxVm["setEgress"]>) {
    return this.#core.setEgress(...args);
  }

  releaseEgress(...args: Parameters<LinuxVm["releaseEgress"]>) {
    return this.#core.releaseEgress(...args);
  }

  setRun(...args: Parameters<LinuxVm["setRun"]>) {
    return this.#core.setRun(...args);
  }
}
