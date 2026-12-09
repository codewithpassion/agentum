import { WorkerEntrypoint } from "cloudflare:workers";
import { outboundFetch } from "@repo/app-gateway/secrets-outbound-core";
import { compose } from "./compose.ts";
import {
  attributeRequest,
  type OutboundProps,
} from "./secrets-outbound-run.ts";

export type { OutboundProps } from "./secrets-outbound-run.ts";

/**
 * The `globalOutbound` of a skill script's isolate (`PiRun` makes one with
 * `ctx.exports.SecretsOutbound({ props })`), and the handler of a Linux VM's
 * HTTPS intercepts (`VmSession`). Every request arrives here,
 * `attributeRequest` finds the run it belongs to, and `outboundFetch` adds the
 * credentials that run has rules for. Neither the isolate nor the VM can forge
 * the props: they only hold the stub.
 */
export class SecretsOutbound extends WorkerEntrypoint<Env, OutboundProps> {
  override async fetch(request: Request): Promise<Response> {
    const { services } = compose(this.env, import.meta.env.DEV);
    const { agentId, workspaceId } = this.ctx.props;
    const attributed = await attributeRequest(request, this.ctx.props, (ids) =>
      services.secrets.liveRunsOf(workspaceId, agentId, ids)
    );
    if (!attributed.ok) {
      return new Response(attributed.message, { status: attributed.status });
    }
    const { runId } = attributed.run;
    return outboundFetch(attributed.request, {
      announce: (host, names) =>
        services.secrets.announceInjection(
          { agentId, runId, workspaceId },
          { host, names, via: "outbound" }
        ),
      fetch: (outgoing) => fetch(outgoing),
      log: (line) => console.warn(line),
      matches: (host) =>
        services.secrets.proxyFor(workspaceId, agentId, host, runId),
    });
  }
}
