import {
  type BrowserPressKey,
  type BrowserToolInput,
  browserResultSchemas,
  BROWSER_LIMITS as limits,
} from "@repo/protocol/browser";
import { fail, type Json, size } from "./common.ts";
import { identity } from "./references.ts";
import type { Tab } from "./tab.ts";

const keys: Record<BrowserPressKey, number> = {
  ArrowDown: 40,
  ArrowLeft: 37,
  ArrowRight: 39,
  ArrowUp: 38,
  Backspace: 8,
  Delete: 46,
  End: 35,
  Enter: 13,
  Escape: 27,
  Home: 36,
  PageDown: 34,
  PageUp: 33,
  "Shift+Tab": 9,
  Space: 32,
  Tab: 9,
};
const keyText = new Map([
  ["Space", " "],
  ["Enter", "\r"],
]);
export async function press(tab: Tab, key: BrowserPressKey) {
  const code = key === "Shift+Tab" ? "Tab" : key;
  const event = {
    code,
    key: code === "Space" ? " " : code,
    modifiers: key === "Shift+Tab" ? 8 : 0,
    windowsVirtualKeyCode: keys[key],
  };
  const text = keyText.get(code);
  await tab.send("Input.dispatchKeyEvent", {
    ...event,
    text,
    type: text ? "keyDown" : "rawKeyDown",
  });
  await tab.send("Input.dispatchKeyEvent", { ...event, type: "keyUp" });
}
export async function settle(tab: Tab) {
  // Form submission and script navigation run in a later browser task.
  await new Promise((resolve) => setTimeout(resolve, 50));
  await tab
    .send("Runtime.evaluate", { expression: "void 0" })
    .catch(() => undefined);
  await tab.pendingNavigation;
}
export async function history(tab: Tab, direction: "back" | "forward") {
  const { entries, currentIndex } = await tab.send<{
    entries: { id: number; url: string }[];
    currentIndex: number;
  }>("Page.getNavigationHistory");
  const entry = entries[currentIndex + (direction === "back" ? -1 : 1)];
  if (!entry) {
    fail("denied");
  }
  tab.kind = "history";
  try {
    await tab.send("Page.navigateToHistoryEntry", { entryId: entry.id });
    await settle(tab);
  } finally {
    tab.kind = "navigation";
  }
  return { ...tab.receipt, origin: tab.origin };
}
export async function scroll(
  tab: Tab,
  { direction, pages = 1 }: BrowserToolInput<"browser_scroll">
) {
  const x =
    pages * (Number(direction === "right") - Number(direction === "left"));
  const y = pages * (Number(direction === "down") - Number(direction === "up"));
  const position = await tab.evaluate<{ scrollX: number; scrollY: number }>(
    `(()=>{scrollBy({left:innerWidth*${x},top:innerHeight*${y},behavior:"instant"});return {scrollX,scrollY}})()`
  );
  return { ...tab.receipt, ...position };
}
async function ready(tab: Tab, input: BrowserToolInput<"browser_wait">) {
  if (input.loadState) {
    const state = await tab.evaluate<string>("document.readyState");
    if (input.loadState === "domcontentloaded") {
      return state !== "loading";
    }
    return (
      state === "complete" && (input.loadState === "load" || tab.networkIdle)
    );
  }
  if (input.ref) {
    const binding = tab.refs.get(input.ref, tab);
    const actual = await identity(tab, binding.backendNodeId).catch(() => null);
    return (
      actual?.role === binding.role &&
      actual.name === binding.name &&
      actual.revision === binding.revision
    );
  }
  return (await tab.refs.page(tab, {}, input)).nodes.length > 0;
}
export async function wait(
  tab: Tab,
  input: BrowserToolInput<"browser_wait">,
  deadline: number
) {
  const end = Math.min(
    deadline,
    tab.deps.clock.now() + (input.timeoutMs ?? limits.maxWaitMs)
  );
  while (tab.deps.clock.now() < end) {
    // biome-ignore lint/performance/noAwaitInLoops: poll the renderer until the condition or deadline
    if (await ready(tab, input)) {
      return tab.receipt;
    }
    await new Promise((resolve) =>
      setTimeout(resolve, Math.max(0, Math.min(75, end - tab.deps.clock.now())))
    );
  }
  fail("timeout");
}
export async function evaluate(tab: Tab, expression: string) {
  // Serialize in the renderer, bounding the result before CDP transports it.
  const { result, exceptionDetails } = await tab
    .send("Runtime.evaluate", {
      awaitPromise: true,
      expression: `(async()=>{const json=JSON.stringify(await (\n${expression}\n));return json?.length>${limits.maxEvaluateResultBytes}?null:json})()`,
      returnByValue: true,
      silent: true,
    })
    .catch(() => fail("denied"));
  const { value } = result as Json;
  if (exceptionDetails || value === undefined) {
    fail("denied");
  }
  if (value === null) {
    fail("too_large");
  }
  if (typeof value !== "string") {
    fail("denied");
  }
  const parsed = parseValue(value);
  if (!parsed.success) {
    fail("denied");
  }
  if (size(parsed.data.value) > limits.maxEvaluateResultBytes) {
    fail("too_large");
  }
  await settle(tab);
  return parsed.data;
}

function parseValue(value: string) {
  try {
    return browserResultSchemas.browser_evaluate.safeParse({
      ok: true,
      value: JSON.parse(value),
    });
  } catch {
    fail("denied");
  }
}
