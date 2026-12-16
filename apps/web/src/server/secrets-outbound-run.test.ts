import { describe, expect, mock, test } from "bun:test";
import {
  attributeRequest,
  EGRESS_TOKEN_HEADER,
  hashEgressToken,
  mintEgressToken,
  type VmOutboundProps,
} from "./secrets-outbound-run.ts";

const AGENT = "agent-1";
const WORKSPACE = "ws-1";
const RUN_A = "run-a";
const RUN_B = "run-b";
const URL_ = "https://api.example.test/v1/things";

const tokenA = mintEgressToken();
const tokenB = mintEgressToken();

const vmProps = async (
  entries: { runId: string; token?: string }[]
): Promise<VmOutboundProps> => ({
  agentId: AGENT,
  runs: await Promise.all(
    entries.map(async ({ runId, token }) =>
      token === undefined
        ? { runId }
        : { runId, tokenHash: await hashEgressToken(token) }
    )
  ),
  source: "vm",
  workspaceId: WORKSPACE,
});

const request = (token?: string) =>
  new Request(URL_, {
    headers: token === undefined ? {} : { [EGRESS_TOKEN_HEADER]: token },
  });

/** The agent's live runs: A and B, less those listed in `ended`. */
const liveExcept =
  (...ended: string[]) =>
  () =>
    Promise.resolve([RUN_A, RUN_B].filter((id) => !ended.includes(id)));

describe("mintEgressToken", () => {
  test("issues distinct ag_egr_ tokens", () => {
    expect(tokenA.startsWith("ag_egr_")).toBe(true);
    expect(tokenA).not.toBe(tokenB);
    expect(tokenA.length).toBeGreaterThan(40);
  });
});

describe("attributeRequest: VM props", () => {
  test("a request with its own token is booked to its run, and the header is stripped", async () => {
    const props = await vmProps([
      { runId: RUN_A, token: tokenA },
      { runId: RUN_B, token: tokenB },
    ]);
    const result = await attributeRequest(request(tokenA), props, liveExcept());
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.run).toEqual({
        agentId: AGENT,
        runId: RUN_A,
        workspaceId: WORKSPACE,
      });
      expect(result.request.headers.get(EGRESS_TOKEN_HEADER)).toBeNull();
      expect(result.request.url).toBe(URL_);
    }
    const other = await attributeRequest(request(tokenB), props, liveExcept());
    expect(other.ok && other.run.runId).toBe(RUN_B);
  });

  test("a token no run of the VM holds is refused, never booked to another run", async () => {
    const props = await vmProps([{ runId: RUN_A, token: tokenA }]);
    const live = mock(liveExcept());
    const result = await attributeRequest(
      request(mintEgressToken()),
      props,
      live
    );
    expect(result).toMatchObject({ ok: false, status: 403 });
    expect(live).not.toHaveBeenCalled();
  });

  test("a malformed token is refused", async () => {
    const props = await vmProps([{ runId: RUN_A, token: tokenA }]);
    const result = await attributeRequest(
      request("not-a-token"),
      props,
      liveExcept()
    );
    expect(result).toMatchObject({ ok: false, status: 403 });
  });

  test("a token of a run that has ended is refused", async () => {
    const props = await vmProps([
      { runId: RUN_A, token: tokenA },
      { runId: RUN_B, token: tokenB },
    ]);
    const result = await attributeRequest(
      request(tokenA),
      props,
      liveExcept(RUN_A)
    );
    expect(result).toMatchObject({ ok: false, status: 403 });
  });

  test("no token with one live run is booked to that run", async () => {
    const props = await vmProps([
      { runId: RUN_A, token: tokenA },
      { runId: RUN_B, token: tokenB },
    ]);
    // A has ended and its entry is still there: B is the only live run.
    const result = await attributeRequest(request(), props, liveExcept(RUN_A));
    expect(result.ok && result.run.runId).toBe(RUN_B);
  });

  test("no token while two runs are live is refused and says which header to send", async () => {
    const props = await vmProps([
      { runId: RUN_A, token: tokenA },
      { runId: RUN_B, token: tokenB },
    ]);
    const result = await attributeRequest(request(), props, liveExcept());
    expect(result).toMatchObject({ ok: false, status: 403 });
    if (!result.ok) {
      expect(result.message).toContain("X-Agentum-Egress-Token");
      expect(result.message).toContain("$AGENTUM_EGRESS_TOKEN");
    }
  });

  test("no token and no live run is refused", async () => {
    const props = await vmProps([{ runId: RUN_A, token: tokenA }]);
    const result = await attributeRequest(request(), props, liveExcept(RUN_A));
    expect(result).toMatchObject({ ok: false, status: 403 });
    const empty = await attributeRequest(
      request(),
      await vmProps([]),
      liveExcept()
    );
    expect(empty).toMatchObject({ ok: false, status: 403 });
  });

  test("a run registered without a token is reached only as the one live run", async () => {
    // An egress stored before PR.11 has no token hash.
    const props = await vmProps([{ runId: RUN_A }]);
    const result = await attributeRequest(request(), props, liveExcept(RUN_B));
    expect(result.ok && result.run.runId).toBe(RUN_A);
  });
});

describe("attributeRequest: a live run the VM does not name", () => {
  test("no token is refused while another live run's egress failed to register, never booked to the registered run", async () => {
    // B is live, but only A is in the props.
    const props = await vmProps([{ runId: RUN_A, token: tokenA }]);
    const result = await attributeRequest(request(), props, liveExcept());
    expect(result).toMatchObject({ ok: false, status: 403 });
  });

  test("no token is refused when the agent's only live run is not in the props", async () => {
    const props = await vmProps([{ runId: RUN_A, token: tokenA }]);
    const result = await attributeRequest(request(), props, liveExcept(RUN_A));
    expect(result).toMatchObject({ ok: false, status: 403 });
  });
});

describe("attributeRequest: isolate and stale props", () => {
  test("isolate props name their run, and a token header is stripped", async () => {
    const live = mock(liveExcept());
    const result = await attributeRequest(
      request(tokenA),
      {
        agentId: AGENT,
        runId: RUN_A,
        source: "isolate",
        workspaceId: WORKSPACE,
      },
      live
    );
    expect(result.ok && result.run.runId).toBe(RUN_A);
    if (result.ok) {
      expect(result.request.headers.get(EGRESS_TOKEN_HEADER)).toBeNull();
    }
    expect(live).not.toHaveBeenCalled();
  });

  test("props without a source, from an intercept registered before the deploy, are refused", async () => {
    const result = await attributeRequest(
      request(),
      { agentId: AGENT, runId: RUN_A, workspaceId: WORKSPACE },
      liveExcept()
    );
    expect(result).toMatchObject({ ok: false, status: 403 });
  });
});

test("VM browser forbids tokenless booking even for one live run", async () => {
  const props = await vmProps([{ runId: RUN_A, token: tokenA }]);
  props.requireToken = true;
  const live = liveExcept(RUN_B);
  expect((await attributeRequest(request(), props, live)).ok).toBe(false);
  expect((await attributeRequest(request(tokenA), props, live)).ok).toBe(true);
  const [run] = props.runs;
  if (!run) {
    throw new Error("Missing run");
  }
  run.browser = {
    hash: await hashEgressToken(tokenB),
    hosts: ["api.example.test"],
  };
  expect((await attributeRequest(request(tokenB), props, live)).ok).toBe(true);
  for (const url of [
    "http://api.example.test",
    "https://api.example.test:8443",
    "https://decoy.test",
  ]) {
    // biome-ignore lint/performance/noAwaitInLoops: check each rejected endpoint
    const result = await attributeRequest(
      new Request(url, { headers: request(tokenB).headers }),
      props,
      live
    );
    expect(result.ok).toBe(false);
  }
});
