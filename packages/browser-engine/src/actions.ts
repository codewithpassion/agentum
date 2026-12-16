import type { EngineCommand } from "./commands.ts";
import { fail, type Json, truncate } from "./common.ts";
import { identity } from "./references.ts";
import type { Tab } from "./tab.ts";

export async function textSnapshot(tab: Tab) {
  const raw = await tab.evaluate<{
    title: string;
    text: string;
    url: string;
    links: { href: string; text: string }[];
  }>(`({
 title:document.title.replace(/\\s+/g,' ').trim(),url:location.href,
 text:(document.body?.innerText??'').replace(/\\n{3,}/g,'\\n\\n').trim().slice(0,12001),
 links:Array.from(document.links).filter(a=>a.href).slice(0,61).map(a=>({href:a.href,text:(a.innerText??'').replace(/\\s+/g,' ').trim().slice(0,120)}))
 })`);
  const text = truncate(raw.text, 12_000);
  tab.title = raw.title.slice(0, 200);
  return {
    ...raw,
    links: raw.links.slice(0, 60),
    linksTruncated: raw.links.length > 60,
    text,
    textTruncated: text !== raw.text,
  };
}

type Action = Extract<
  EngineCommand,
  { tool: "browser_click" | "browser_fill" | "browser_type" }
>;

// Executed against a resolved DOM object in an isolated world. Page code
// cannot replace the hit test or the native element methods in this world.
// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: this entire function runs in Chromium without module bindings
function prepare(this: HTMLElement, mode: string, value: string) {
  if (
    !this.isConnected ||
    this.ownerDocument !== document ||
    this.matches(":disabled") ||
    this.closest('[aria-disabled="true"],[inert]')
  ) {
    return null;
  }
  this.scrollIntoView({
    behavior: "instant",
    block: "center",
    inline: "center",
  });
  if (
    !this.checkVisibility({ opacityProperty: true, visibilityProperty: true })
  ) {
    return null;
  }
  const rect = this.getBoundingClientRect();
  const x = (Math.max(0, rect.left) + Math.min(innerWidth, rect.right)) / 2;
  const y = (Math.max(0, rect.top) + Math.min(innerHeight, rect.bottom)) / 2;
  if (!this.contains(document.elementFromPoint(x, y))) {
    return null;
  }
  if (mode === "browser_click") {
    return { x, y };
  }
  if (this.matches('[readonly],[aria-readonly="true"]')) {
    return null;
  }
  if (this instanceof HTMLSelectElement && mode === "browser_fill") {
    if (
      !Array.from(this.options).some(
        (option) => option.value === value && !option.disabled
      )
    ) {
      return null;
    }
    this.value = value;
    this.dispatchEvent(new Event("input", { bubbles: true }));
    this.dispatchEvent(new Event("change", { bubbles: true }));
    return { selected: true };
  }
  if (
    !(
      this instanceof HTMLTextAreaElement ||
      (this instanceof HTMLInputElement &&
        [
          "text",
          "search",
          "email",
          "tel",
          "url",
          "number",
          "password",
        ].includes(this.type)) ||
      this.isContentEditable
    )
  ) {
    return null;
  }
  this.focus();
  if (this !== document.activeElement || !this.isConnected) {
    return null;
  }
  if (this instanceof HTMLInputElement || this instanceof HTMLTextAreaElement) {
    if (mode === "browser_fill") {
      this.select();
    } else if (this.selectionStart !== null) {
      this.setSelectionRange(this.value.length, this.value.length);
    }
  } else {
    const selection = getSelection();
    selection?.selectAllChildren(this);
    if (mode === "browser_type") {
      selection?.collapseToEnd();
    }
  }
  return { editable: true };
}
async function resolve(tab: Tab, command: Action) {
  const { input } = command;
  const context = await tab.world();
  let expected: Awaited<ReturnType<typeof identity>>;
  if (input.ref) {
    expected = tab.refs.get(input.ref, tab);
  } else {
    if (!("selector" in input)) {
      fail("stale_ref");
    }
    const { result } = await tab.send("Runtime.evaluate", {
      contextId: context,
      expression: `document.querySelector(${JSON.stringify(input.selector)})`,
      objectGroup: "action",
    });
    const { node } = await tab.send("DOM.describeNode", {
      objectId: (result as Json).objectId,
    });
    expected = await identity(tab, Number((node as Json).backendNodeId));
  }
  const { backendNodeId } = expected;
  const { object } = await tab.send("DOM.resolveNode", {
    backendNodeId,
    executionContextId: context,
    objectGroup: "action",
  });
  const actual = await identity(tab, backendNodeId);
  if (
    actual.name !== expected.name ||
    actual.role !== expected.role ||
    actual.revision !== expected.revision ||
    actual.origin !== expected.origin
  ) {
    fail("stale_ref");
  }
  const { result } = await tab.send("Runtime.callFunctionOn", {
    arguments: [
      { value: command.tool },
      { value: command.tool === "browser_fill" ? command.input.value : "" },
    ],
    functionDeclaration: prepare.toString(),
    objectId: (object as Json).objectId,
    returnByValue: true,
  });
  const point = (result as Json).value as {
    selected?: boolean;
    x: number;
    y: number;
  } | null;
  if (!point || tab.revision !== actual.revision) {
    fail("stale_ref");
  }
  return point;
}
export async function act(tab: Tab, command: Action) {
  const { revision, documentId } = tab;
  try {
    const point = await resolve(tab, command).catch(() => fail("stale_ref"));
    if (command.tool === "browser_click") {
      const mouse = { button: "left", clickCount: 1, x: point.x, y: point.y };
      await tab.send("Input.dispatchMouseEvent", {
        ...mouse,
        type: "mousePressed",
      });
      await tab.send("Input.dispatchMouseEvent", {
        ...mouse,
        type: "mouseReleased",
      });
      // A renderer round trip flushes same-document and window.open events.
      await tab
        .send("Runtime.evaluate", { expression: "void 0" })
        .catch(() => undefined);
      await tab.pendingNavigation;
      let navigation: "same_document" | "new_document" | "none" = "none";
      if (tab.documentId !== documentId) {
        navigation = "new_document";
      } else if (tab.revision !== revision) {
        navigation = "same_document";
      }
      return { ...tab.receipt, navigation, pendingDialogId: null };
    }
    if (!point.selected) {
      const text =
        command.tool === "browser_type"
          ? command.input.text
          : command.input.value;
      if (text) {
        await tab.send("Input.insertText", { text });
      } else {
        await tab.send("Input.dispatchKeyEvent", {
          key: "Backspace",
          type: "keyDown",
          windowsVirtualKeyCode: 8,
        });
        await tab.send("Input.dispatchKeyEvent", {
          key: "Backspace",
          type: "keyUp",
          windowsVirtualKeyCode: 8,
        });
      }
    }
    return tab.receipt;
  } finally {
    await tab
      .send("Runtime.releaseObjectGroup", { objectGroup: "action" })
      .catch(() => undefined);
  }
}
