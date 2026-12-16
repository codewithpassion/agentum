// The saved-state end-to-end flow (docs/v4/browser-control.md, "Saved browser
// state", Tests), written once for every host that keeps state for the
// platform. A host runner supplies how one engine command runs, how the host
// goes idle as in production (Browser Run's idle alarm closes the session,
// the VM sleeps) and how the next message opens the browser again.
//
// 1. Log in with `fill_secret` on the fixture, which keeps its token in
//    IndexedDB and rotates it on a timer (`login-fixture.ts`).
// 2. Open the app in a second tab, which the server accepts.
// 3. Go idle, then resume in a new run.
// 4. Check the same tabs are back (path and current flag) and that the app,
//    reloaded from the restored IndexedDB, is accepted with the newest token,
//    with no second sign-in and no rejected token.
import { sleep } from "bun";
import type {
  EngineCommand,
  EngineResult,
} from "../../../packages/browser-engine/src/index.ts";
import { type FixtureState, ROTATIONS } from "./login-fixture.ts";

export interface FlowHost {
  /** Runs one command in the current run and answers its outcome. */
  call: (
    command: Pick<EngineCommand, "input" | "secret" | "tool">
  ) => Promise<EngineResult["outcome"]>;
  /** Lets the host go idle the way production does. Answers what happened. */
  idle: () => Promise<string>;
  /** Starts the next run and opens the browser again. Answers the restore status. */
  resume: () => Promise<string>;
}

export interface Step {
  detail: string;
  name: string;
  status: "pass" | "fail";
}

interface Tab {
  current: boolean;
  path: string;
  tabId: string;
  title: string;
}

class FlowError extends Error {}

const fail = (message: string): never => {
  throw new FlowError(message);
};

export async function runLoginFlow(
  host: FlowHost,
  options: {
    base: string;
    /** The fixture server's own record: sign-ins, accepted and rejected tokens, newest rotation. */
    fixture: () => Promise<FixtureState>;
    secret: { allowedHosts: string[]; name: string; value: string };
  }
): Promise<Step[]> {
  const steps: Step[] = [];
  const step = async (name: string, body: () => Promise<string>) => {
    try {
      steps.push({ detail: await body(), name, status: "pass" });
      return true;
    } catch (error) {
      steps.push({
        detail: error instanceof Error ? error.message : String(error),
        name,
        status: "fail",
      });
      return false;
    }
  };
  const ok = async (command: Parameters<FlowHost["call"]>[0]) => {
    const outcome = await host.call(command);
    if (!outcome.ok) {
      fail(`${command.tool}: ${JSON.stringify(outcome)}`);
    }
    return outcome as Record<string, unknown>;
  };
  const evaluate = async (expression: string, tabId?: string) =>
    (await ok({ input: { expression, tabId }, tool: "browser_evaluate" }))
      .value;
  const ref = async (name: string) => {
    const nodes = (await ok({ input: { name }, tool: "browser_find" }))
      .nodes as { ref: string; role: string }[];
    return (
      nodes.find((node) => node.role !== "StaticText")?.ref ??
      fail(`no node named ${name}`)
    );
  };
  const title = async (want: string, tabId?: string) => {
    let seen: unknown = "";
    for (let tries = 0; tries < 50; tries += 1) {
      // biome-ignore lint/performance/noAwaitInLoops: polling the page title
      seen = await evaluate("document.title", tabId);
      if (seen === want) {
        return want;
      }
      await sleep(200);
    }
    return fail(`title is ${JSON.stringify(seen)}, wanted ${want}`);
  };
  const tabs = async (): Promise<Tab[]> => {
    const list = (await ok({ input: {}, tool: "browser_tabs" })).tabs as Omit<
      Tab,
      "path"
    >[];
    const paths = await Promise.all(
      list.map((tab) => evaluate("location.pathname", tab.tabId))
    );
    return list.map((tab, i) => ({ ...tab, path: String(paths[i]) }));
  };
  const shape = (list: Tab[]) =>
    list.map((tab) => `${tab.path}${tab.current ? "*" : ""}`).join(",");
  const newest = `r${ROTATIONS}`;
  let before: Tab[] = [];

  const steps1 = [
    [
      "log in with fill_secret",
      async () => {
        await ok({
          input: { url: `${options.base}/login` },
          tool: "browser_navigate",
        });
        await ok({
          input: { ref: await ref("Password"), secret: options.secret.name },
          secret: options.secret,
          tool: "browser_fill_secret",
        });
        await ok({
          input: { ref: await ref("Sign in") },
          tool: "browser_click",
        });
        return `signed in, token rotated to ${await title(`Signed in ${newest}`)}`;
      },
    ],
    [
      "open the app in a second tab",
      async () => {
        await ok({
          input: { url: `${options.base}/app` },
          tool: "browser_new_tab",
        });
        await title(`alice ${newest}`);
        before = await tabs();
        return `tabs ${shape(before)}`;
      },
    ],
    ["go idle", () => host.idle()],
    ["resume in the next run", () => host.resume()],
    [
      "same tabs, newest token",
      async () => {
        const after = await tabs();
        if (shape(after) !== shape(before)) {
          fail(`tabs ${shape(after)}, before ${shape(before)}`);
        }
        const app = after.find((tab) => tab.path === "/app");
        await title(`alice ${newest}`, app?.tabId);
        const { counts, newest: rotation } = await options.fixture();
        if (
          counts.signIns !== 1 ||
          counts.rejected !== 0 ||
          rotation !== ROTATIONS
        ) {
          fail(`fixture saw ${JSON.stringify({ counts, rotation })}`);
        }
        return `tabs ${shape(after)}, app accepted as alice ${newest}, ${counts.signIns} sign-in, ${counts.rejected} rejected tokens`;
      },
    ],
  ] as const;
  for (const [name, body] of steps1) {
    // biome-ignore lint/performance/noAwaitInLoops: the flow is ordered
    if (!(await step(name, body))) {
      break;
    }
  }
  return steps;
}
