import {
  type AxNode,
  type BrowserToolInput,
  BROWSER_LIMITS as limits,
} from "@repo/protocol/browser";
import { fail, size, truncate } from "./common.ts";
import type { Tab } from "./tab.ts";

interface AX {
  backendDOMNodeId?: number;
  childIds?: string[];
  frameId?: string;
  ignored: boolean;
  name?: { value: string };
  nodeId: string;
  properties?: { name: string; value: { value: unknown } }[];
  role: { value: string };
}
interface Binding {
  backendNodeId: number;
  documentId: string;
  frame: string;
  name: string;
  origin: string | null;
  revision: number;
  role: string;
}
const states = new Set([
  "checked",
  "disabled",
  "expanded",
  "focused",
  "invalid",
  "multiselectable",
  "pressed",
  "readonly",
  "required",
  "selected",
]);
function binding(tab: Tab, node: AX): Binding {
  if (!node.backendDOMNodeId || (node.frameId && node.frameId !== tab.frame)) {
    fail("stale_ref");
  }
  return {
    backendNodeId: node.backendDOMNodeId,
    documentId: tab.documentId,
    frame: tab.frame,
    name: node.name ? node.name.value : "",
    origin: tab.origin,
    revision: tab.revision,
    role: node.role.value,
  };
}
function matches(node: Binding, query: BrowserToolInput<"browser_find">) {
  return (
    (!query.role || node.role.toLowerCase() === query.role.toLowerCase()) &&
    (!query.name || node.name.toLowerCase().includes(query.name.toLowerCase()))
  );
}

// Stored per tab and cleared on every scope or document change. Re-read the
// actual AX identity at dispatch even if the document itself hasn't changed.
export class References {
  private readonly bindings = new Map<string, Binding>();
  private readonly cursors = new Map<
    string,
    { offset: number; root?: string }
  >();
  clear() {
    this.bindings.clear();
    this.cursors.clear();
  }
  get(ref: string, tab: Tab) {
    const value = this.bindings.get(ref);
    if (
      !value ||
      value.revision !== tab.revision ||
      value.documentId !== tab.documentId ||
      value.frame !== tab.frame ||
      value.origin !== tab.origin
    ) {
      fail("stale_ref");
    }
    return value;
  }
  // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: one bounded DFS tracks paging, ancestry and pruning together
  async page(
    tab: Tab,
    input: BrowserToolInput<"browser_snapshot">,
    query?: BrowserToolInput<"browser_find">
  ) {
    const cursor = input.cursor ? this.cursors.get(input.cursor) : undefined;
    if (input.cursor && !cursor) {
      fail("stale_ref");
    }
    const root = input.rootRef ?? cursor?.root;
    if (cursor && cursor.root !== root) {
      fail("stale_ref");
    }
    const rootId = root ? this.get(root, tab).backendNodeId : undefined;
    const { revision } = tab;
    const { nodes } = await tab.send<{ nodes: AX[] }>(
      "Accessibility.getFullAXTree",
      { frameId: tab.frame }
    );
    if (tab.revision !== revision) {
      fail("stale_ref");
    }
    const tree = new Map(nodes.map((node) => [node.nodeId, node]));
    const start = rootId
      ? nodes.find((n) => n.backendDOMNodeId === rootId)
      : nodes[0];
    if (!start) {
      fail("stale_ref");
    }
    const result = {
      ...tab.receipt,
      format: "ax" as const,
      nextCursor: null as string | null,
      nodes: [] as AxNode[],
      revision,
      truncated: false,
    };
    const stack: { id: string; parent: string | null }[] = [
      { id: start.nodeId, parent: null },
    ];
    let index = 0;
    let bytes = size(result) + 100;
    while (stack.length) {
      const entry = stack.pop();
      if (!entry) {
        break;
      }
      const node = tree.get(entry.id);
      if (!node || (node.frameId && node.frameId !== tab.frame)) {
        continue;
      }
      let { parent } = entry;
      if (!node.ignored && node.backendDOMNodeId) {
        const value = binding(tab, node);
        if (!query || matches(value, query)) {
          index += 1;
          if (index > (cursor?.offset ?? 0)) {
            const ref = tab.deps.id();
            const state = (node.properties ?? [])
              .filter(
                (prop) =>
                  states.has(prop.name) &&
                  prop.value.value !== false &&
                  prop.value.value !== "false"
              )
              .map((prop) => prop.name);
            const item = {
              name: truncate(value.name, limits.maxAxNameBytes),
              parentRef: parent,
              ref,
              role: value.role,
              state,
            };
            bytes += size(item) + 1;
            if (
              result.nodes.length >= limits.maxAxNodes ||
              bytes > limits.maxAxPageBytes
            ) {
              result.truncated = true;
              result.nextCursor = tab.deps.id();
              this.cursors.set(result.nextCursor, { offset: index - 1, root });
              if (this.cursors.size > 200) {
                this.cursors.delete(this.cursors.keys().next().value ?? "");
              }
              break;
            }
            result.nodes.push(item);
            this.bindings.set(ref, value);
            parent = ref;
            if (this.bindings.size > limits.maxRetainedNodesPerTab) {
              this.bindings.delete(this.bindings.keys().next().value ?? "");
            }
            if (query && result.nodes.length === limits.maxFindResults) {
              break;
            }
          }
        }
      }
      // Editable descendants include the current field value as StaticText.
      if (
        ["textbox", "searchbox", "combobox", "spinbutton", "Iframe"].includes(
          node.role.value
        )
      ) {
        continue;
      }
      for (const id of [...(node.childIds ?? [])].reverse()) {
        stack.push({ id, parent });
      }
    }
    return result;
  }
}
export async function identity(tab: Tab, backendNodeId: number) {
  const { nodes } = await tab.send<{ nodes: AX[] }>(
    "Accessibility.getPartialAXTree",
    { backendNodeId, fetchRelatives: false }
  );
  const node = nodes.find((n) => n.backendDOMNodeId === backendNodeId);
  if (!node) {
    fail("stale_ref");
  }
  return binding(tab, node);
}
