/**
 * Which run a request through `SecretsOutbound` belongs to. An isolate's props
 * name its run, and the isolate cannot forge them. A Linux VM is shared by the
 * agent's live runs, and its intercepts carry one set of props for all of
 * them, so a request from the VM names its run with a token header. See
 * `docs/v4/parallel-runs.md`, section 4.1. Free of `cloudflare:workers`, so
 * bun can test it.
 */

import { EGRESS_RUN_TOKEN } from "@repo/protocol/token-prefixes";
import { intercepted } from "../../container/browser/policy.ts";

/** The header a command in the VM sends its run token in. Lower case, as `Headers` reads it. */
export const EGRESS_TOKEN_HEADER = "x-agentum-egress-token";
/** The env variable a run's commands find their token in. */
export const EGRESS_TOKEN_ENV = "AGENTUM_EGRESS_TOKEN";

/** Ids only: the entrypoint reads the secrets itself. */
export interface OutboundRun {
  agentId: string;
  runId: string;
  workspaceId: string;
}

/** The props of a skill script isolate's `globalOutbound`. */
export interface IsolateOutboundProps extends OutboundRun {
  source: "isolate";
}

/** One run that uses the VM. A run stored before run tokens existed has no hash. */
export interface VmOutboundRun {
  browser?: { hash: string; hosts: string[] };
  runId: string;
  tokenHash?: string;
}

/** The props of a Linux VM's HTTPS intercepts: every run that uses the VM. */
export interface VmOutboundProps {
  agentId: string;
  requireToken?: boolean;
  runs: VmOutboundRun[];
  source: "vm";
  workspaceId: string;
}

/** An intercept registered before the deploy that added `source`. Refused. */
type StaleOutboundProps = OutboundRun & { source?: undefined };

export type OutboundProps = IsolateOutboundProps | VmOutboundProps;

export type Attribution =
  | { ok: true; request: Request; run: OutboundRun }
  | { message: string; ok: false; status: number };

const FORBIDDEN = 403;
const TOKEN_BYTES = 32;
const PADDING = /[=]+$/;

const NEEDS_TOKEN = `Several tasks of this agent share the VM, so a request to a host the agent has a credential for must carry the header "X-Agentum-Egress-Token: $${EGRESS_TOKEN_ENV}".`;
const UNKNOWN_TOKEN =
  "The X-Agentum-Egress-Token header does not name a task of this agent in this VM.";
const ENDED =
  "The task this X-Agentum-Egress-Token belongs to has ended, so the request gets no credential.";
const NO_RUN =
  "No task of this agent is running in this VM, so the request gets no credential.";
const STALE =
  "This VM's outbound routing predates a platform update. It is renewed when the next task starts.";

const refuse = (message: string): Attribution => ({
  message,
  ok: false,
  status: FORBIDDEN,
});

const toBase64Url = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(PADDING, "");

/** A new run token: the prefix and 32 random bytes. */
export const mintEgressToken = (): string =>
  `${EGRESS_RUN_TOKEN.issue}${toBase64Url(crypto.getRandomValues(new Uint8Array(TOKEN_BYTES)))}`;

/** The SHA-256 of a token, in hex. The VM's object keeps this, never the token. */
export const hashEgressToken = async (token: string): Promise<string> => {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(token)
  );
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
};

/** The request without the token header, so the header never leaves the platform. */
const stripped = (request: Request): Request => {
  const copy = new Request(request);
  copy.headers.delete(EGRESS_TOKEN_HEADER);
  return copy;
};

/** The VM run a token names, or undefined when no run of the VM holds it. */
const runOfToken = async (
  token: string,
  url: URL,
  runs: readonly VmOutboundRun[]
): Promise<string | undefined> => {
  if (!EGRESS_RUN_TOKEN.matches(token)) {
    return;
  }
  const hash = await hashEgressToken(token);
  return runs.find(
    (run) =>
      run.tokenHash === hash ||
      (run.browser?.hash === hash && intercepted(url, run.browser.hosts))
  )?.runId;
};

/**
 * The run a request is for, or why it is refused. `liveRuns` answers the ids
 * of every live run of the props' agent. A request from the VM with a token is
 * that token's run, and it must be live. One without a token is booked only
 * when the agent has exactly one live run and the VM's props name it, so a run
 * whose egress failed to register is never mistaken for another. Otherwise it
 * is refused. A request is never booked to a run other than its token's.
 */
export const attributeRequest = async (
  request: Request,
  props: OutboundProps | StaleOutboundProps,
  liveRuns: () => Promise<string[]>
): Promise<Attribution> => {
  const token = request.headers.get(EGRESS_TOKEN_HEADER);
  if (props.source === "isolate") {
    const { agentId, runId, workspaceId } = props;
    return {
      ok: true,
      request: stripped(request),
      run: { agentId, runId, workspaceId },
    };
  }
  if (props.source !== "vm") {
    return refuse(STALE);
  }
  const { agentId, runs, workspaceId } = props;
  const booked = (runId: string): Attribution => ({
    ok: true,
    request: stripped(request),
    run: { agentId, runId, workspaceId },
  });
  if (token !== null) {
    const runId = await runOfToken(token, new URL(request.url), runs);
    if (runId === undefined) {
      return refuse(UNKNOWN_TOKEN);
    }
    const live = await liveRuns();
    return live.includes(runId) ? booked(runId) : refuse(ENDED);
  }
  if (props.requireToken) {
    return refuse(
      "VM browser routing requires the X-Agentum-Egress-Token header."
    );
  }
  const live = await liveRuns();
  const [only] = live;
  if (live.length > 1) {
    return refuse(NEEDS_TOKEN);
  }
  if (only === undefined || !runs.some((run) => run.runId === only)) {
    return refuse(NO_RUN);
  }
  return booked(only);
};
