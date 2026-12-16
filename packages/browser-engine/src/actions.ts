import { BROWSER_LIMITS as limits } from "@repo/protocol/browser";
import type { EngineCommand, EngineUpload } from "./commands.ts";
import { Fault, fail, type Json, truncate } from "./common.ts";
import { press, scroll, settle } from "./interactions.ts";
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
  {
    tool:
      | "browser_click"
      | "browser_fill"
      | "browser_type"
      | "browser_fill_secret"
      | "browser_upload"
      | "browser_press"
      | "browser_scroll"
      | "browser_hover";
  }
>;

// Executed against a resolved DOM object in an isolated world. Page code
// cannot replace the hit test or the native element methods in this world.
// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: this entire function runs in Chromium without module bindings
function prepare(
  this: HTMLElement,
  mode: string,
  value: string,
  origin: string,
  hosts: string[],
  file?: { name: string; type: string; parts: BlobPart[] } | null,
  input?: HTMLInputElement | null
) {
  // The point a person would click on `element`, or null when it is not actionable.
  const actionable = (element: HTMLElement) => {
    if (
      !element.isConnected ||
      element.ownerDocument !== document ||
      element.matches(":disabled") ||
      element.closest('[aria-disabled="true"],[inert]')
    ) {
      return null;
    }
    element.scrollIntoView({
      behavior: "instant",
      block: "center",
      inline: "center",
    });
    if (
      !element.checkVisibility({
        opacityProperty: true,
        visibilityProperty: true,
      })
    ) {
      return null;
    }
    const box = element.getBoundingClientRect();
    const px = (Math.max(0, box.left) + Math.min(innerWidth, box.right)) / 2;
    const py = (Math.max(0, box.top) + Math.min(innerHeight, box.bottom)) / 2;
    return element.contains(document.elementFromPoint(px, py))
      ? { x: px, y: py }
      : null;
  };
  if (mode === "browser_upload") {
    // The ref may be the file input itself or the visible label or button
    // that opens it (`fileInputOf`). A hidden input passes through one of
    // its visible labels. The hit test always runs on what a person sees.
    if (
      !(input instanceof HTMLInputElement) ||
      input.type !== "file" ||
      input.disabled ||
      !input.isConnected ||
      input.ownerDocument !== document
    ) {
      return null;
    }
    // A ref to a label's text names the text node; act on its element.
    const self = this instanceof Element ? this : (this as Node).parentElement;
    if (!(self instanceof HTMLElement)) {
      return null;
    }
    const shown =
      self === input ? [input, ...Array.from(input.labels ?? [])] : [self];
    if (!shown.some((element) => actionable(element))) {
      return null;
    }
    if (file) {
      const transfer = new DataTransfer();
      transfer.items.add(new File(file.parts, file.name, { type: file.type }));
      input.files = transfer.files;
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.dispatchEvent(new Event("change", { bubbles: true }));
    }
    return { uploaded: true };
  }
  const point = actionable(this);
  if (!point) {
    return null;
  }
  const { x, y } = point;
  if (mode === "browser_press") {
    this.focus();
    return document.activeElement === this && this.isConnected
      ? { focused: true }
      : null;
  }
  if (
    mode === "browser_click" ||
    mode === "browser_hover" ||
    mode === "browser_scroll"
  ) {
    return { x, y };
  }
  if (this.matches('[readonly],[aria-readonly="true"]')) {
    return null;
  }
  if (mode === "browser_fill_secret") {
    // biome-ignore lint/performance/useTopLevelRegex: injected without module scope
    const host = location.hostname.replace(/\.$/, "");
    if (
      !(
        this instanceof HTMLInputElement &&
        [
          "text",
          "password",
          "email",
          "search",
          "url",
          "tel",
          "number",
        ].includes(this.type)
      ) ||
      location.protocol !== "https:" ||
      globalThis.origin !== origin ||
      !hosts.some((pattern) =>
        pattern.startsWith("*.")
          ? host.endsWith(pattern.slice(1))
          : host === pattern
      )
    ) {
      return null;
    }
    this.value = value;
    this.dispatchEvent(new Event("input", { bubbles: true }));
    this.dispatchEvent(new Event("change", { bubbles: true }));
    return { filled: true };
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
// Executed in the isolated world on the upload target. Answers the file
// input it stands for: itself, the control of its label, the one file input
// it names in `aria-controls`, or for a plain button the only file input of
// its form. Sites often hide the input and show a label or button instead.
function fileInputOf(this: Node) {
  const self = this instanceof Element ? this : this.parentElement;
  if (!self) {
    return null;
  }
  const file = (element: unknown) =>
    element instanceof HTMLInputElement && element.type === "file"
      ? element
      : null;
  const label = self instanceof HTMLLabelElement ? self : self.closest("label");
  const found = file(self) ?? file(label?.control);
  if (found) {
    return found;
  }
  const controlled = (self.getAttribute("aria-controls") ?? "")
    .split(" ")
    .filter(Boolean)
    .map((id) => file(document.getElementById(id)))
    .filter((element) => element !== null);
  if (controlled.length === 1) {
    return controlled[0];
  }
  if (self instanceof HTMLButtonElement && self.type === "button") {
    const inputs = self.form?.querySelectorAll("input[type=file]") ?? [];
    return inputs.length === 1 ? inputs[0] : null;
  }
  return null;
}
async function fileInput(tab: Tab, objectId: unknown) {
  const { result } = await tab.send("Runtime.callFunctionOn", {
    functionDeclaration: fileInputOf.toString(),
    objectGroup: "action",
    objectId,
  });
  const input = (result as Json).objectId;
  if (!input) {
    fail("stale_ref");
  }
  return input;
}
async function validateUpload(upload?: EngineUpload) {
  if (!upload) {
    fail("denied");
  }
  if (upload.bytes.byteLength > limits.maxUploadBytes) {
    fail("too_large");
  }
  const digest = await crypto.subtle.digest(
    "SHA-256",
    upload.bytes as Uint8Array<ArrayBuffer>
  );
  if (
    Array.from(new Uint8Array(digest), (byte) =>
      byte.toString(16).padStart(2, "0")
    ).join("") !== upload.sha256
  ) {
    fail("denied");
  }
  return upload;
}
// Keep each CDP message small. Parts live only in the isolated world and
// are released with the same object group as the targeted file input.
async function remoteFile(tab: Tab, objectId: unknown, upload: EngineUpload) {
  const { result } = await tab.send("Runtime.callFunctionOn", {
    arguments: [{ value: upload.fileName }, { value: upload.mimeType }],
    functionDeclaration: "function(name,type){return {name,type,parts:[]}}",
    objectGroup: "action",
    objectId,
  });
  const file = (result as Json).objectId;
  if (!file) {
    fail("stale_ref");
  }
  const { bytes } = upload;
  const chunk = 256 * 1024;
  for (let i = 0; i < bytes.length; i += chunk) {
    let data = "";
    for (let j = i; j < Math.min(i + chunk, bytes.length); j += 8192) {
      data += String.fromCharCode(...bytes.subarray(j, j + 8192));
    }
    // biome-ignore lint/performance/noAwaitInLoops: ordered chunks with backpressure
    const { exceptionDetails } = await tab.send("Runtime.callFunctionOn", {
      arguments: [{ value: btoa(data) }],
      functionDeclaration:
        "function(data){this.parts.push(Uint8Array.from(atob(data), c=>c.charCodeAt(0)))}",
      objectId: file,
    });
    if (exceptionDetails) {
      fail("stale_ref");
    }
  }
  return { objectId: file };
}
async function target(tab: Tab, command: Action) {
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
  const { objectId } = object as Json;
  if (!objectId || tab.revision !== actual.revision) {
    fail("stale_ref");
  }
  return { actual, objectId };
}
async function resolve(
  tab: Tab,
  command: Action,
  markSensitive: (value: string) => void,
  upload?: EngineUpload
) {
  const { objectId, actual } = await target(tab, command);
  const secret =
    command.tool === "browser_fill_secret" ? command.secret : undefined;
  if (command.tool === "browser_fill_secret") {
    if (
      !secret?.value ||
      secret.name !== command.input.secret ||
      !actual.origin?.startsWith("https://")
    ) {
      fail("denied");
    }
    const host = new URL(actual.origin).hostname;
    if (
      !secret.allowedHosts.some((pattern) =>
        pattern.startsWith("*.")
          ? host.endsWith(pattern.slice(1))
          : host === pattern
      )
    ) {
      fail("denied");
    }
    // Mark before sending the value. The page can synchronously open a
    // dialog or replace itself without ever returning the CDP reply.
    markSensitive(secret.value);
  }
  const input = upload ? await fileInput(tab, objectId) : undefined;
  const { result } = await tab.send("Runtime.callFunctionOn", {
    arguments: [
      { value: command.tool },
      {
        value:
          command.tool === "browser_fill"
            ? command.input.value
            : (secret?.value ?? ""),
      },
      { value: actual.origin },
      { value: secret?.allowedHosts ?? [] },
      upload && input && !tab.deps.files
        ? await remoteFile(tab, input, upload)
        : { value: null },
      input ? { objectId: input } : { value: null },
    ],
    functionDeclaration: prepare.toString(),
    objectId,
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
  if (upload && input && tab.deps.files) {
    await stage(tab, upload, input, actual.revision);
  }
  return point;
}
async function stage(
  tab: Tab,
  upload: EngineUpload,
  objectId: unknown,
  revision: number
) {
  if (tab.deps.files) {
    const path = await tab.deps.files.stage(upload.bytes, upload.fileName);
    try {
      if (tab.revision !== revision) {
        fail("stale_ref");
      }
      await tab.send("DOM.setFileInputFiles", { files: [path], objectId });
      if (tab.revision !== revision) {
        fail("stale_ref");
      }
      // Chromium reads the file lazily when the form is submitted.
      tab.staged.add(path);
    } finally {
      if (!tab.staged.has(path)) {
        await tab.deps.files.remove(path);
      }
    }
  }
}
async function resolvePoint(
  tab: Tab,
  command: Action,
  markSensitive: (value: string) => void
) {
  const upload =
    command.tool === "browser_upload"
      ? await validateUpload(command.upload)
      : undefined;
  const point =
    command.input.ref || "selector" in command.input
      ? await resolve(tab, command, markSensitive, upload).catch(
          (error: unknown) => {
            if (error instanceof Fault) {
              throw error;
            }
            fail("stale_ref");
          }
        )
      : undefined;
  return { point, upload };
}
export async function act(
  tab: Tab,
  command: Action,
  markSensitive: (value: string) => void
) {
  const { revision, documentId } = tab;
  try {
    const { point, upload } = await resolvePoint(tab, command, markSensitive);
    if (command.tool === "browser_scroll") {
      return scroll(tab, command.input);
    }
    if (command.tool === "browser_press") {
      await press(tab, command.input.key);
    } else if (!point) {
      fail("stale_ref");
    } else if (command.tool === "browser_upload") {
      return { ...tab.receipt, bytes: upload?.bytes.length ?? 0 };
    } else if (command.tool === "browser_fill_secret") {
      return tab.receipt;
    } else if (command.tool === "browser_hover") {
      await tab.send("Input.dispatchMouseEvent", {
        type: "mouseMoved",
        x: point.x,
        y: point.y,
      });
      return tab.receipt;
    } else if (command.tool === "browser_click") {
      const mouse = { button: "left", clickCount: 1, x: point.x, y: point.y };
      await tab.send("Input.dispatchMouseEvent", {
        ...mouse,
        type: "mousePressed",
      });
      await tab.send("Input.dispatchMouseEvent", {
        ...mouse,
        type: "mouseReleased",
      });
    }
    if (command.tool === "browser_press" || command.tool === "browser_click") {
      // A renderer round trip flushes same-document and window.open events.
      await settle(tab);
      let navigation: "same_document" | "new_document" | "none" = "none";
      if (tab.documentId !== documentId) {
        navigation = "new_document";
      } else if (tab.revision !== revision) {
        navigation = "same_document";
      }
      return { ...tab.receipt, navigation, pendingDialogId: null };
    }
    if (!point?.selected) {
      await insert(
        tab,
        command.tool === "browser_type"
          ? command.input.text
          : command.input.value
      );
    }
    return tab.receipt;
  } finally {
    await tab
      .send("Runtime.releaseObjectGroup", { objectGroup: "action" })
      .catch(() => undefined);
  }
}
async function insert(tab: Tab, text: string) {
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
