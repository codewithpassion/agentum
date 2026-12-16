import { describe, expect, test } from "bun:test";
import {
  BROWSER_GATEABLE_TOOLS,
  BROWSER_TOOL_NAMES,
  BROWSER_TOOLS,
  browserBackendOf,
  browserErrorSchema,
  browserInputSchemas,
  browserResultSchemas,
  CSS_ONLY_MESSAGE,
  isPlaywrightSelector,
} from "./browser.ts";
import {
  BROWSER_GATE_CAPABILITY,
  gateReplyFor,
  gateReplySchema,
  gateRequestBodySchema,
  legacyGateReplySchema,
} from "./browser-gate.ts";
import {
  ClientOpRequestSchema,
  classifyClientFrame,
  isBrowserOp,
} from "./computer.ts";
import {
  outcomeText,
  requestOutcomeSchema,
  takeoverDisplaySchema,
  takeoverTargetKey,
} from "./requests.ts";

/** One valid input per tool, the smallest the schema accepts. */
const VALID: Record<(typeof BROWSER_TOOL_NAMES)[number], object> = {
  browser_capabilities: {},
  browser_click: { ref: "r1" },
  browser_close_tab: {},
  browser_console: {},
  browser_dialog: { action: "inspect" },
  browser_evaluate: { expression: "1 + 1" },
  browser_fill: { selector: "#q", value: "" },
  browser_fill_secret: { ref: "r1", secret: "GITHUB_TOKEN" },
  browser_find: { role: "button" },
  browser_gif: { action: "start" },
  browser_history: { direction: "back" },
  browser_hover: { ref: "r1" },
  browser_navigate: { url: "https://example.com" },
  browser_network: {},
  browser_new_tab: {},
  browser_press: { key: "Enter" },
  browser_screenshot: {},
  browser_scroll: { direction: "down" },
  browser_snapshot: {},
  browser_tabs: {},
  browser_type: { ref: "r1", text: "hi" },
  browser_upload: { path: "agents/a/file.pdf", ref: "r1" },
  browser_wait: { loadState: "load" },
};

const accepts = (name: keyof typeof VALID, input: unknown) =>
  browserInputSchemas[name].safeParse(input).success;

describe("browser tool registry", () => {
  test("one registry entry per schema", () => {
    expect<string[]>([...BROWSER_TOOL_NAMES].sort()).toEqual(
      Object.keys(browserInputSchemas).sort()
    );
    expect(new Set(BROWSER_TOOL_NAMES).size).toBe(BROWSER_TOOL_NAMES.length);
    expect(Object.keys(browserResultSchemas).sort()).toEqual(
      [...BROWSER_TOOL_NAMES].sort()
    );
  });

  test("exactly the five legacy tools are legacy and none of them asks", () => {
    const legacy = BROWSER_TOOLS.filter((tool) => tool.legacy);
    expect(legacy.map((tool) => tool.name).sort()).toEqual([
      "browser_click",
      "browser_fill",
      "browser_navigate",
      "browser_screenshot",
      "browser_snapshot",
    ]);
    expect(legacy.every((tool) => tool.askDefault !== "yes")).toBe(true);
  });

  test("only fill_secret refuses Always allow; never-ask tools are not gateable", () => {
    expect(
      BROWSER_TOOLS.filter((tool) => !tool.alwaysAllowable).map(
        (tool) => tool.name
      )
    ).toEqual(["browser_fill_secret"]);
    expect(BROWSER_GATEABLE_TOOLS).not.toContain("browser_snapshot");
    expect(BROWSER_GATEABLE_TOOLS).toContain("browser_evaluate");
  });

  test("every schema accepts its minimal input and tabId", () => {
    for (const name of BROWSER_TOOL_NAMES) {
      expect(accepts(name, VALID[name])).toBe(true);
      expect(accepts(name, { ...VALID[name], tabId: "tab_1" })).toBe(true);
    }
  });

  test("every schema rejects unknown fields", () => {
    for (const name of BROWSER_TOOL_NAMES) {
      expect(accepts(name, { ...VALID[name], extra: true })).toBe(false);
    }
  });

  test("opaque IDs are 1 to 96 URL-safe characters", () => {
    expect(accepts("browser_hover", { ref: "a".repeat(96) })).toBe(true);
    expect(accepts("browser_hover", { ref: "a".repeat(97) })).toBe(false);
    expect(accepts("browser_hover", { ref: "" })).toBe(false);
    expect(accepts("browser_hover", { ref: "a/b" })).toBe(false);
  });

  test("selectors are CSS only", () => {
    const playwright = [
      "text=Sign in",
      "css=button",
      "xpath=//a",
      "//div[@id='x']",
      "role=button[name='Go']",
      "#form >> button",
      "button:has-text('Go')",
      "a:text('Docs')",
      "button:visible",
      "internal:role=button",
    ];
    for (const selector of playwright) {
      expect(isPlaywrightSelector(selector)).toBe(true);
      const result = browserInputSchemas.browser_click.safeParse({ selector });
      expect(result.success).toBe(false);
      expect(result.error?.issues[0]?.message).toBe(CSS_ONLY_MESSAGE);
      expect(
        browserInputSchemas.browser_fill.safeParse({ selector, value: "x" })
          .success
      ).toBe(false);
    }
    const css = [
      "#q",
      "form > button.primary",
      '[title="a=b"]',
      'a[href*=">>"]',
      "input[name='text=1']",
      "li:nth-child(2)",
      "div:has(> img)",
      "button:not(:disabled)",
    ];
    for (const selector of css) {
      expect(isPlaywrightSelector(selector)).toBe(false);
      expect(accepts("browser_click", { selector })).toBe(true);
    }
  });

  test("click and fill take exactly one of ref or selector", () => {
    expect(accepts("browser_click", {})).toBe(false);
    expect(accepts("browser_click", { ref: "r1", selector: "#a" })).toBe(false);
    expect(accepts("browser_fill", { ref: "r1", value: "x" })).toBe(true);
    expect(accepts("browser_fill", { value: "x" })).toBe(false);
  });

  test("limits from the spec", () => {
    expect(accepts("browser_click", { selector: "a".repeat(500) })).toBe(true);
    expect(accepts("browser_click", { selector: "a".repeat(501) })).toBe(false);
    expect(
      accepts("browser_fill", { selector: "#q", value: "x".repeat(10_000) })
    ).toBe(true);
    expect(
      accepts("browser_fill", { selector: "#q", value: "x".repeat(10_001) })
    ).toBe(false);
    expect(
      accepts("browser_navigate", {
        url: `https://example.com/${"a".repeat(2029)}`,
      })
    ).toBe(false);
    expect(accepts("browser_navigate", { url: "ftp://example.com" })).toBe(
      false
    );
    expect(accepts("browser_navigate", { url: "/relative" })).toBe(false);
    expect(accepts("browser_evaluate", { expression: "é".repeat(2049) })).toBe(
      false
    );
    expect(accepts("browser_console", { limit: 50 })).toBe(true);
    expect(accepts("browser_console", { limit: 51 })).toBe(false);
    expect(accepts("browser_scroll", { direction: "up", pages: 5 })).toBe(true);
    expect(accepts("browser_scroll", { direction: "up", pages: 6 })).toBe(
      false
    );
    expect(
      accepts("browser_wait", { loadState: "load", timeoutMs: 15_001 })
    ).toBe(false);
    expect(accepts("browser_press", { key: "Control+A" })).toBe(false);
    expect(accepts("browser_find", {})).toBe(false);
    expect(accepts("browser_find", { name: "x".repeat(129) })).toBe(false);
  });

  test("dialog, gif, scroll and wait combine their fields correctly", () => {
    expect(accepts("browser_dialog", { action: "accept" })).toBe(false);
    expect(
      accepts("browser_dialog", {
        action: "accept",
        dialogId: "d1",
        promptText: "yes",
      })
    ).toBe(true);
    expect(
      accepts("browser_dialog", {
        action: "dismiss",
        dialogId: "d1",
        promptText: "x",
      })
    ).toBe(false);
    expect(
      accepts("browser_dialog", { action: "inspect", dialogId: "d1" })
    ).toBe(false);
    expect(accepts("browser_gif", { action: "stop" })).toBe(false);
    expect(accepts("browser_gif", { action: "stop", recordingId: "g1" })).toBe(
      true
    );
    expect(accepts("browser_gif", { action: "start", recordingId: "g1" })).toBe(
      false
    );
    expect(accepts("browser_scroll", { ref: "r1" })).toBe(true);
    expect(accepts("browser_scroll", { direction: "up", ref: "r1" })).toBe(
      false
    );
    expect(accepts("browser_scroll", {})).toBe(false);
    expect(accepts("browser_wait", { ref: "r1" })).toBe(true);
    expect(accepts("browser_wait", { name: "Done", role: "status" })).toBe(
      true
    );
    expect(accepts("browser_wait", { loadState: "load", ref: "r1" })).toBe(
      false
    );
    expect(accepts("browser_wait", {})).toBe(false);
  });

  test("legacy schemas still accept today's inputs", () => {
    expect(accepts("browser_navigate", { url: "http://example.com" })).toBe(
      true
    );
    expect(
      accepts("browser_navigate", { url: "https://example.com/a?b=c" })
    ).toBe(true);
    expect(accepts("browser_snapshot", {})).toBe(true);
    expect(accepts("browser_click", { selector: "#go" })).toBe(true);
    expect(accepts("browser_fill", { selector: "#q", value: "hello" })).toBe(
      true
    );
    expect(accepts("browser_screenshot", {})).toBe(true);
  });

  test("results and errors are strict unions", () => {
    expect(
      browserResultSchemas.browser_snapshot.safeParse({
        format: "text",
        ok: true,
        snapshot: {
          links: [],
          linksTruncated: false,
          text: "hi",
          textTruncated: false,
          title: "t",
          url: "https://example.com",
        },
        tabId: "t1",
      }).success
    ).toBe(true);
    expect(
      browserResultSchemas.browser_dialog.safeParse({
        action: "dismiss",
        dialogId: "d1",
        ok: true,
      }).success
    ).toBe(true);
    expect(
      browserErrorSchema.safeParse({
        code: "approval_required",
        message: "A person must approve this destination.",
        ok: false,
        origin: "https://example.com",
        requestId: "req_1",
      }).success
    ).toBe(true);
    expect(
      browserErrorSchema.safeParse({ code: "nope", message: "", ok: false })
        .success
    ).toBe(false);
  });

  test("location and mode select a backend", () => {
    expect(browserBackendOf("browser_run", "private")).toBe("browser_run");
    expect(browserBackendOf("vm", "private")).toBe("vm");
    expect(browserBackendOf("machine", "private")).toBe("machine");
    expect(browserBackendOf("machine", "shared_tab")).toBe("shared_tab");
  });
});

describe("gate contract", () => {
  test("an unflagged client gets only required", () => {
    expect(gateReplyFor({ action: "allow", intentId: "i1" }, false)).toEqual({
      required: false,
    });
    expect(
      gateReplyFor(
        { action: "wait", requestId: "r1", requestKind: "approval" },
        false
      )
    ).toEqual({
      required: true,
    });
    expect(
      legacyGateReplySchema.safeParse(
        gateReplyFor(
          { action: "wait", requestId: "r1", requestKind: "approval" },
          false
        )
      ).success
    ).toBe(true);
  });

  test("a flagged client gets action, intent and request IDs and keeps required", () => {
    const allow = gateReplyFor({ action: "allow", intentId: "i1" }, true);
    expect(allow).toEqual({ action: "allow", intentId: "i1", required: false });
    expect(gateReplyFor({ action: "allow" }, true)).toEqual({
      action: "allow",
      required: false,
    });
    const wait = gateReplyFor(
      { action: "wait", requestId: "r1", requestKind: "approval" },
      true
    );
    expect(wait).toEqual({
      action: "wait",
      requestId: "r1",
      requestKind: "approval",
      required: true,
    });
    expect(gateReplySchema.safeParse(allow).success).toBe(true);
    expect(gateReplySchema.safeParse(wait).success).toBe(true);
  });

  test("a deny carries its reason to a flagged client and asks an unflagged one", () => {
    const deny = gateReplyFor(
      { action: "deny", reason: "That secret is not granted." },
      true
    );
    expect(deny).toEqual({
      action: "deny",
      reason: "That secret is not granted.",
      required: true,
    });
    expect(gateReplySchema.safeParse(deny).success).toBe(true);
    expect(gateReplyFor({ action: "deny", reason: "no" }, false)).toEqual({
      required: true,
    });
  });

  test("the request body takes the flag, the input, toolUseId and kind; today's body still parses", () => {
    expect(gateRequestBodySchema.safeParse({ toolKey: "Bash" }).success).toBe(
      true
    );
    expect(
      gateRequestBodySchema.safeParse({
        capability: BROWSER_GATE_CAPABILITY,
        input: { url: "https://example.com" },
        kind: "custom_tool",
        toolKey: "mcp__agentum__browser_navigate",
        toolUseId: "toolu_1",
      }).success
    ).toBe(true);
    expect(
      gateRequestBodySchema.safeParse({
        input: { text: "x".repeat(70_000) },
        toolKey: "k",
      }).success
    ).toBe(false);
    expect(
      gateRequestBodySchema.safeParse({ capability: "other", toolKey: "k" })
        .success
    ).toBe(false);
  });
});

describe("browser relay messages", () => {
  const envelope = {
    conversation_id: "ses_1",
    deadline_ms: 1_800_000_000_000,
    generation: 3,
    grant_epoch: 0,
    id: "req-1",
    operation_id: "op_1",
    profile_id: "prof_1",
    run_id: "run_1",
  };
  const messages = [
    {
      ...envelope,
      op: "browser_open",
      payload: { allowed_origins: ["https://example.com"], backend: "machine" },
    },
    {
      ...envelope,
      op: "browser_command",
      payload: {
        input: { url: "https://example.com" },
        intent_id: null,
        tool: "browser_navigate",
      },
    },
    {
      ...envelope,
      op: "browser_blob",
      payload: {
        blob_id: "b1",
        data_b64: "aGk=",
        final: true,
        seq: 0,
        sha256: "a".repeat(64),
      },
    },
    { ...envelope, op: "browser_end", payload: { reason: "forgotten" } },
    {
      ...envelope,
      grant_epoch: 1_765_000_000_000,
      op: "browser_grant",
      payload: {
        allowed_origins: ["https://example.com"],
        expires_ms: 1_765_000_600_000,
        pairing_code: "K7PQ2M",
        ready: false,
        reason: "Read the dashboard",
        request_id: "req_1",
      },
    },
  ];

  test("each op round-trips through the computer union", () => {
    for (const message of messages) {
      const { id, ...body } = message;
      const parsed = ClientOpRequestSchema.parse(
        JSON.parse(JSON.stringify(message))
      );
      expect(JSON.parse(JSON.stringify({ ...parsed, id }))).toEqual(message);
      expect(body.op).toBe(parsed.op);
      expect(isBrowserOp(parsed.op)).toBe(true);
    }
    expect(isBrowserOp("exec")).toBe(false);
  });

  test("a command whose input does not match its tool is refused", () => {
    const [, command] = messages;
    expect(
      ClientOpRequestSchema.safeParse({
        ...command,
        payload: {
          input: { selector: "text=Go" },
          intent_id: null,
          tool: "browser_click",
        },
      }).success
    ).toBe(false);
  });
});

describe("shared-tab events", () => {
  const base = {
    conversation_id: "c1",
    grant_epoch: 7,
    profile_id: "p1",
  };

  test("a grant and a grant end classify as browser events", () => {
    const granted = classifyClientFrame(
      JSON.stringify({
        event: {
          ...base,
          kind: "granted",
          origin: "https://example.com",
          request_id: "req_1",
        },
        type: "browser_event",
      })
    );
    expect(granted.kind).toBe("browser_event");
    const ended = classifyClientFrame(
      JSON.stringify({
        event: { ...base, kind: "grant_ended", reason: "heartbeat" },
        type: "browser_event",
      })
    );
    expect(ended).toEqual({
      event: { ...base, kind: "grant_ended", reason: "heartbeat" },
      kind: "browser_event",
    });
  });

  test("a malformed event is ignored, never read as a reply", () => {
    for (const event of [
      { ...base, grant_epoch: 0, kind: "grant_ended", reason: "stop" },
      { ...base, kind: "grant_ended", reason: "because" },
      { ...base, kind: "granted", origin: "https://example.com" },
      { ...base, id: "r1", kind: "granted", result: {} },
    ]) {
      expect(
        classifyClientFrame(
          JSON.stringify({ event, id: "r1", type: "browser_event" })
        ).kind
      ).toBe("ignore");
    }
  });
});

describe("takeover target", () => {
  test("an old display reads as a computer target", () => {
    expect(
      takeoverDisplaySchema.parse({ machineId: "m1", reason: "login" })
    ).toEqual({
      reason: "login",
      target: { kind: "computer", machineId: "m1" },
    });
  });

  test("a browser target keys on the conversation", () => {
    const display = takeoverDisplaySchema.parse({
      reason: "captcha",
      target: {
        backend: "browser_run",
        conversationId: "ses_1",
        kind: "browser",
      },
    });
    expect(takeoverTargetKey(display.target)).toBe("browser:ses_1");
    expect(takeoverTargetKey({ kind: "computer", machineId: "m1" })).toBe(
      "computer:m1"
    );
    expect(
      takeoverDisplaySchema.safeParse({
        reason: "x",
        target: { conversationId: "s", kind: "browser" },
      }).success
    ).toBe(false);
  });

  test("a browser grant outcome reads as text only when refused", () => {
    const granted = requestOutcomeSchema.parse({
      answer: { grantEpoch: 2, granted: true },
      status: "answered",
    });
    expect(outcomeText("browser_grant", granted)).toBeNull();
    const refused = requestOutcomeSchema.parse({
      answer: { granted: false },
      status: "answered",
    });
    expect(outcomeText("browser_grant", refused)).toContain("declined");
  });
});
