import { describe, expect, test } from "bun:test";
import { z } from "zod";
import type {
  ArtifactPublished,
  ArtifactReadInfo,
  ArtifactsPort,
  ArtifactTestInfo,
} from "../ports";
import { ToolError } from "../result";
import { agentumTools } from "../server";
import { textOf } from "../testing";
import { READ_ONLY, WRITE_CREATE, WRITE_UPDATE } from "./define";
import { callTool, fakePorts } from "./library-wiki.test-helpers";

const ID = "5b1c1a3e-0a52-4f5f-8f07-0b3d8e9a1c11";
const URL = `https://app.example/a/${ID}`;

const published: ArtifactPublished = {
  artifactId: ID,
  bytes: 12,
  files: 1,
  url: URL,
  version: 1,
  versionId: "ver_1",
};

const uncalled = (name: string) => (): Promise<never> =>
  Promise.reject(new Error(`${name} should not be called`));

const port = (overrides: Partial<ArtifactsPort> = {}): ArtifactsPort => ({
  create: uncalled("create"),
  list: uncalled("list"),
  promote: uncalled("promote"),
  read: uncalled("read"),
  test: uncalled("test"),
  update: uncalled("update"),
  ...overrides,
});

const call = (
  artifacts: ArtifactsPort,
  name: string,
  args: Record<string, unknown>,
  options: Parameters<typeof callTool>[3] = {}
) => callTool(fakePorts({ artifacts }), name, args, options);

const html = { path: "index.html", text: "<h1>Hi</h1>" };

describe("registration", () => {
  const tools = agentumTools(fakePorts({ artifacts: port() }));
  const find = (name: string) => tools.find((tool) => tool.name === name);

  test("the tools carry the spec's annotations", () => {
    expect(find("artifact_create")?.annotations).toEqual(WRITE_CREATE);
    expect(find("artifact_update")?.annotations).toEqual(WRITE_UPDATE);
    expect(find("artifact_promote")?.annotations).toEqual(WRITE_UPDATE);
    expect(find("artifact_test")?.annotations).toEqual(WRITE_UPDATE);
    for (const name of ["artifact_read", "artifact_list"]) {
      expect(find(name)?.annotations).toEqual(READ_ONLY);
    }
  });

  test("they are offered only when the app supplies the port", () => {
    const names = agentumTools(fakePorts()).map((tool) => tool.name);
    expect(names.some((name) => name.startsWith("artifact_"))).toBe(false);
  });

  test("a read-only caller gets only the two read tools", () => {
    const names = agentumTools(fakePorts({ artifacts: port() }), {
      readOnly: true,
    })
      .map((tool) => tool.name)
      .filter((name) => name.startsWith("artifact_"))
      .sort();
    expect(names).toEqual(["artifact_list", "artifact_read"]);
  });

  test("builder descriptions include the bot contract without leaking the example into list", () => {
    const create = find("artifact_create")?.description ?? "";
    for (const text of [
      "getItem",
      "setItem",
      "listItems",
      "deleteItem",
      '"shared"',
      "strings",
      "GET",
      "5 endpoints",
      "5 agents",
      "finished, failed, cancelled, interrupted",
      "Passwords and keys",
      "module-level",
      "create_agent",
      "Discord example",
    ]) {
      expect(create).toContain(text);
    }
    for (const name of ["artifact_update", "artifact_promote"]) {
      const description = find(name)?.description ?? "";
      expect(description).toContain(
        "See artifact_create for the app guide and full Discord example."
      );
      expect(description).not.toContain("app: ship index.html");
      expect(description).not.toContain("const PUBLIC_KEY");
    }
    for (const text of [
      "always",
      "shared storage read-only",
      "empty viewer storage",
      "even after approval",
      "latest non-rejected",
      "Tests only the page",
      "Send endpoint requests separately",
    ]) {
      expect(find("artifact_test")?.description).toContain(text);
    }
    expect(find("artifact_promote")?.description).toContain(
      "ask them to approve in Needs you, then check with artifact_read"
    );
    expect(find("artifact_read")?.description).toContain(
      "current version by default; pass version to see a proposed version’s grants"
    );
    const list = find("artifact_list");
    if (!list) {
      throw new Error("Missing artifact_list");
    }
    expect(JSON.stringify(z.toJSONSchema(list.inputSchema))).not.toContain(
      "Discord example"
    );
    expect(find("artifact_test")?.description).toContain("before approval");
    expect(find("artifact_update")?.description).toContain(
      "no second artifact_promote"
    );
  });

  test("descriptions tell agents how to build and to test", () => {
    for (const name of ["artifact_create", "artifact_update"]) {
      const description = find(name)?.description ?? "";
      expect(description).toContain("task folder");
      expect(description).toContain("relative paths");
      expect(description).toContain("data.json");
      expect(description).toContain("artifact_test");
    }
    expect(find("artifact_test")?.description).toContain("after every");
  });
});

describe("artifact_create", () => {
  test("forwards the input with the default entry and returns the result", async () => {
    let received: unknown;
    const result = await call(
      port({
        create: (input) => {
          received = input;
          return Promise.resolve(published);
        },
      }),
      "artifact_create",
      { files: [html], kind: "page", title: "Hello" }
    );
    expect(result.isError).toBeFalsy();
    expect(received).toEqual({
      entry: "index.html",
      files: [html],
      kind: "page",
      title: "Hello",
    });
    expect(result.structuredContent).toEqual(published);
    expect(textOf(result)).toContain(URL);
    expect(textOf(result)).toContain("artifact_test");
  });

  test("a doc defaults to index.md", async () => {
    let entry: string | undefined;
    await call(
      port({
        create: (input) => {
          ({ entry } = input);
          return Promise.resolve(published);
        },
      }),
      "artifact_create",
      { files: [{ path: "index.md", text: "# Hi" }], kind: "doc", title: "D" }
    );
    expect(entry).toBe("index.md");
  });

  test("accepts fromLibraryPath", async () => {
    let received: unknown;
    const result = await call(
      port({
        create: (input) => {
          received = input;
          return Promise.resolve(published);
        },
      }),
      "artifact_create",
      {
        fromLibraryPath: "agents/ops/tasks/run_1",
        kind: "dashboard",
        title: "D",
      }
    );
    expect(result.isError).toBeFalsy();
    expect(received).toMatchObject({
      fromLibraryPath: "agents/ops/tasks/run_1",
    });
  });

  test("the result carries no token, even if the port returns one", async () => {
    const result = await call(
      port({
        create: () =>
          Promise.resolve({
            ...published,
            shareToken: "hm_share_abc",
            viewToken: "hm_view_abc.def",
          } as ArtifactPublished),
      }),
      "artifact_create",
      { files: [html], kind: "page", title: "Hello" }
    );
    const everything = JSON.stringify(result);
    expect(everything).not.toContain("hm_view_");
    expect(everything).not.toContain("hm_share_");
  });

  test("dry run skips the write and says what it would do", async () => {
    const recorded: { summary: string; tool: string }[] = [];
    const result = await call(
      port(),
      "artifact_create",
      { files: [html], kind: "page", title: "Hello" },
      {
        dryRun: {
          record: (skip) => {
            recorded.push(skip);
            return Promise.resolve();
          },
        },
      }
    );
    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toStartWith(
      "Skipped in dry run: would create an artifact "
    );
    expect(recorded.map((skip) => skip.tool)).toEqual(["artifact_create"]);
  });
});

describe("artifact_update", () => {
  test("forwards baseVersion and returns the new version", async () => {
    let received: unknown;
    const result = await call(
      port({
        update: (input) => {
          received = input;
          return Promise.resolve({ ...published, version: 3 });
        },
      }),
      "artifact_update",
      { artifactId: ID, baseVersion: 2, files: [html], title: "New" }
    );
    expect(result.isError).toBeFalsy();
    expect(received).toEqual({
      artifactId: ID,
      baseVersion: 2,
      files: [html],
      title: "New",
    });
    expect(result.structuredContent).toMatchObject({ version: 3 });
  });

  test("dry run skips the write", async () => {
    const result = await call(
      port(),
      "artifact_update",
      { artifactId: ID, baseVersion: 2, files: [html] },
      { dryRun: { record: () => Promise.resolve() } }
    );
    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toStartWith(
      "Skipped in dry run: would update an artifact "
    );
  });

  test("a stale base comes back as conflict with the current version", async () => {
    const result = await call(
      port({
        update: () =>
          Promise.reject(
            new ToolError(
              "conflict",
              "baseVersion 2 is stale; the current version is 4. Read it and retry."
            )
          ),
      }),
      "artifact_update",
      { artifactId: ID, baseVersion: 2, files: [html] }
    );
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual({
      code: "conflict",
      message:
        "baseVersion 2 is stale; the current version is 4. Read it and retry.",
    });
    expect(textOf(result)).toContain("current version is 4");
  });
});

describe("errors", () => {
  const failWith = (code: ConstructorParameters<typeof ToolError>[0]) =>
    port({
      create: () =>
        Promise.reject(new ToolError(code, `from the port: ${code}`)),
      read: () => Promise.reject(new ToolError(code, `from the port: ${code}`)),
      update: () =>
        Promise.reject(new ToolError(code, `from the port: ${code}`)),
    });

  test("forbidden and not_found from the port reach the agent", async () => {
    await Promise.all(
      (["forbidden", "not_found"] as const).map(async (code) => {
        const updated = await call(failWith(code), "artifact_update", {
          artifactId: ID,
          baseVersion: 1,
          files: [html],
        });
        expect(updated.structuredContent).toEqual({
          code,
          message: `from the port: ${code}`,
        });
        const read = await call(failWith(code), "artifact_read", {
          artifactId: ID,
        });
        expect(read.structuredContent).toMatchObject({ code });
      })
    );
  });

  const validation = async (args: Record<string, unknown>) => {
    const result = await call(port(), "artifact_create", {
      kind: "page",
      title: "T",
      ...args,
    });
    const text = textOf(result);
    return result.isError && text.startsWith("validation: ")
      ? text
      : `Not a validation error: ${text}`;
  };

  test("needs exactly one of files and fromLibraryPath", async () => {
    expect(await validation({})).toContain("exactly one of files");
    expect(
      await validation({ files: [html], fromLibraryPath: "agents/a/tasks/r" })
    ).toContain("exactly one of files");
  });

  test("needs the entry among the files", async () => {
    expect(
      await validation({ files: [{ path: "home.html", text: "x" }] })
    ).toContain('"index.html"');
    expect(await validation({ entry: "x.html", files: [html] })).toContain(
      "not one of the files"
    );
  });

  test("refuses bad, reserved and repeated paths", async () => {
    const texts = await Promise.all(
      ["/abs.html", "../up.html", "a//b.html", "_hm/x.js"].map((path) =>
        validation({ files: [html, { path, text: "x" }] })
      )
    );
    for (const text of texts) {
      expect(text).toContain("Bad path");
    }
    expect(await validation({ files: [html, html] })).toContain("twice");
  });

  test("a file takes exactly one of text, base64 or uploadId", async () => {
    expect(await validation({ files: [{ path: "index.html" }] })).toContain(
      "exactly one of text, base64 or uploadId"
    );
    expect(
      await validation({
        files: [{ base64: "aGk=", path: "index.html", text: "x" }],
      })
    ).toContain("exactly one of text, base64 or uploadId");
    expect(
      await validation({ files: [{ base64: "!!", path: "index.html" }] })
    ).toContain("base64");
  });

  test("enforces the file count and size limits", async () => {
    const many = Array.from({ length: 201 }, (_, index) => ({
      path: index === 0 ? "index.html" : `f${index}.txt`,
      text: "x",
    }));
    expect(await validation({ files: many })).toContain("200 files");
    const big = "a".repeat(10 * 1024 * 1024 + 1);
    expect(
      await validation({ files: [{ path: "index.html", text: big }] })
    ).toContain("over 10 MB");
    const ten = "a".repeat(10 * 1024 * 1024);
    expect(
      await validation({
        files: [
          { path: "index.html", text: ten },
          { path: "b.txt", text: "b".repeat(7 * 1024 * 1024) },
        ],
      })
    ).toContain("16 MB");
  });

  test("schema limits on title and kind come back as errors", async () => {
    const tooLong = await call(port(), "artifact_create", {
      files: [html],
      kind: "page",
      title: "t".repeat(121),
    });
    expect(tooLong.isError).toBe(true);
    const app = await call(port(), "artifact_create", {
      files: [html],
      kind: "app",
      title: "T",
    });
    expect(app.isError).toBe(true);
  });
});

describe("artifact_read and artifact_list", () => {
  const info: ArtifactReadInfo = {
    artifactId: ID,
    audience: "workspace",
    currentVersion: 2,
    description: "A page",
    endpoints: [],
    file: {
      contentType: "text/html; charset=utf-8",
      path: "index.html",
      size: 11,
      text: "<h1>Hi</h1>",
      version: 2,
    },
    grants: [],
    kind: "page",
    title: "Hello",
    url: URL,
    versions: [
      {
        authorKind: "agent",
        createdAt: "2026-10-27T10:00:00.000Z",
        message: "second",
        number: 2,
        versionId: "ver_2",
      },
    ],
  };

  test("read forwards its input and shows versions and the file text", async () => {
    let received: unknown;
    const result = await call(
      port({
        read: (input) => {
          received = input;
          return Promise.resolve(info);
        },
      }),
      "artifact_read",
      { artifactId: ID, path: "index.html", version: 2 }
    );
    expect(received).toEqual({
      artifactId: ID,
      path: "index.html",
      version: 2,
    });
    expect(result.structuredContent).toEqual(info);
    expect(textOf(result)).toContain("v2 by agent");
    expect(textOf(result)).toContain("<h1>Hi</h1>");
  });

  test("read includes manager app errors in structured content and text", async () => {
    const appErrors = [
      {
        dropped: 4,
        entry: "reply",
        message: "reply broke",
        time: "2026-11-05T00:00:00.000Z",
        version: 2,
        versionId: "ver_2",
      },
    ];
    const result = await call(
      port({ read: () => Promise.resolve({ ...info, appErrors }) }),
      "artifact_read",
      { artifactId: ID }
    );
    expect(result.structuredContent).toMatchObject({ appErrors });
    expect(textOf(result)).toContain("reply broke");
    expect(textOf(result)).toContain("4 dropped");
  });

  test("list returns items and the next cursor", async () => {
    const items = [
      {
        artifactId: ID,
        audience: "workspace",
        currentVersion: 2,
        description: null,
        kind: "page",
        title: "Hello",
        updatedAt: "2026-10-27T10:00:00.000Z",
        url: URL,
      },
    ];
    const result = await call(
      port({ list: () => Promise.resolve({ items, next: "c2" }) }),
      "artifact_list",
      { kind: "page" }
    );
    expect(result.structuredContent).toEqual({ items, next: "c2" });
    expect(textOf(result)).toContain("c2");
  });

  test("list says so when empty", async () => {
    const result = await call(
      port({ list: () => Promise.resolve({ items: [] }) }),
      "artifact_list",
      {}
    );
    expect(result.structuredContent).toEqual({ items: [] });
    expect(textOf(result)).toBe("No artifacts.");
  });
});

describe("artifact_test", () => {
  const report: ArtifactTestInfo = {
    consoleMessages: [
      { level: "error", text: "Refused to load script (CSP)" },
      { level: "warning", text: "deprecated" },
    ],
    failedRequests: [
      {
        status: 404,
        url: "https://app.example/a/x/c/hm_view_abc.def/missing.js",
      },
      { status: null, url: "https://cdn.example/x.js" },
    ],
    screenshotPath: "agents/ops/tasks/run_1/artifact-test.png",
    snapshot: "heading Hello",
    title: "Hello",
    version: 2,
  };

  test("without screenshot bytes returns text only: title, console, failed requests, snapshot, screenshot path", async () => {
    let received: unknown;
    const result = await call(
      port({
        test: (input) => {
          received = input;
          return Promise.resolve(report);
        },
      }),
      "artifact_test",
      { artifactId: ID, viewport: "phone" }
    );
    expect(received).toEqual({ artifactId: ID, viewport: "phone" });
    expect(result.isError).toBeFalsy();
    expect(result.content?.every((part) => part.type === "text")).toBe(true);
    const text = textOf(result);
    for (const needle of [
      "Title: Hello",
      "error: Refused to load script (CSP)",
      "warning: deprecated",
      "404 ",
      "no response https://cdn.example/x.js",
      "heading Hello",
      "agents/ops/tasks/run_1/artifact-test.png",
    ]) {
      expect(text).toContain(needle);
    }
  });

  test("never shows a view token, even inside a failed request URL", async () => {
    const result = await call(
      port({ test: () => Promise.resolve(report) }),
      "artifact_test",
      { artifactId: ID }
    );
    expect(JSON.stringify(result)).not.toContain("hm_view_abc");
    expect(textOf(result)).toContain("hm_view_[redacted]/missing.js");
  });

  test("redacts ag_ view and share tokens too", async () => {
    const renamed: ArtifactTestInfo = {
      ...report,
      consoleMessages: [{ level: "error", text: "at /s/ag_share_xyz" }],
      failedRequests: [
        {
          status: 404,
          url: "https://app.example/a/x/c/ag_view_abc.def/missing.js",
        },
      ],
    };
    const result = await call(
      port({ test: () => Promise.resolve(renamed) }),
      "artifact_test",
      { artifactId: ID }
    );
    expect(JSON.stringify(result)).not.toContain("ag_view_abc");
    expect(JSON.stringify(result)).not.toContain("ag_share_xyz");
    expect(textOf(result)).toContain("ag_view_[redacted]/missing.js");
    expect(textOf(result)).toContain("ag_share_[redacted]");
  });

  test("attaches the screenshot as an image block, outside the structured content", async () => {
    const png = Uint8Array.from([
      137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 5, 0,
      0, 0, 3, 32, 8, 6, 0,
    ]);
    const result = await call(
      port({ test: () => Promise.resolve({ ...report, screenshot: png }) }),
      "artifact_test",
      { artifactId: ID }
    );
    expect(result.content?.[1]).toEqual({
      data: Buffer.from(png).toString("base64"),
      mimeType: "image/png",
      type: "image",
    });
    expect(textOf(result)).toContain("The picture is attached.");
    expect(result.structuredContent).not.toHaveProperty("screenshot");
  });

  test("a screenshot over the caps is named, not attached", async () => {
    // 2600x800, wider than 2000.
    const png = Uint8Array.from([
      137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 10,
      40, 0, 0, 3, 32, 8, 6, 0,
    ]);
    const result = await call(
      port({ test: () => Promise.resolve({ ...report, screenshot: png }) }),
      "artifact_test",
      { artifactId: ID }
    );
    expect(result.content?.every((part) => part.type === "text")).toBe(true);
    expect(textOf(result)).toContain(
      "The picture is not attached: 2600x800, larger than 2000x2000."
    );
  });

  test("a clean run says so", async () => {
    const result = await call(
      port({
        test: () =>
          Promise.resolve({
            ...report,
            consoleMessages: [],
            failedRequests: [],
          }),
      }),
      "artifact_test",
      { artifactId: ID }
    );
    expect(textOf(result)).toContain("No console errors or failed requests.");
  });
});

describe("app artifacts", () => {
  test("create takes the app kind and defaults the entry to index.html", async () => {
    let received: { entry?: string; kind?: string } = {};
    const result = await call(
      port({
        create: (input) => {
          received = input;
          return Promise.resolve(published);
        },
      }),
      "artifact_create",
      {
        files: [
          html,
          { path: "server/index.js", text: "export default {};" },
          { path: "agentum.json", text: "{}" },
        ],
        kind: "app",
        title: "App",
      }
    );
    expect(result.isError).toBeFalsy();
    expect(received.kind).toBe("app");
    expect(received.entry).toBe("index.html");
  });
});

describe("artifact_promote", () => {
  test("forwards the version and says it is live", async () => {
    let received: unknown;
    const result = await call(
      port({
        promote: (input) => {
          received = input;
          return Promise.resolve({ status: "promoted", version: 3 });
        },
      }),
      "artifact_promote",
      { artifactId: ID, version: 3 }
    );
    expect(received).toEqual({ artifactId: ID, version: 3 });
    expect(textOf(result)).toBe("Version 3 is now live.");
  });

  test("a waiting version explains approval and reading the result", async () => {
    const result = await call(
      port({
        promote: () =>
          Promise.resolve({
            approval: "person",
            hasLiveVersion: true,
            status: "waiting",
            version: 2,
          }),
      }),
      "artifact_promote",
      { artifactId: ID }
    );
    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toContain("Version 2 waits for a person");
    expect(textOf(result)).toContain("Needs you");
    expect(textOf(result)).toContain(
      "Ask them to approve in Needs you, then check with artifact_read"
    );
  });

  test("dry run skips the promote and records it", async () => {
    const recorded: { summary: string; tool: string }[] = [];
    const result = await call(
      port(),
      "artifact_promote",
      { artifactId: ID },
      {
        dryRun: {
          record: (skip) => {
            recorded.push(skip);
            return Promise.resolve();
          },
        },
      }
    );
    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toStartWith("Skipped in dry run: would ");
    expect(recorded.map((skip) => skip.tool)).toEqual(["artifact_promote"]);
  });
});

describe("live document creation", () => {
  test("document markdown uses only the live port and returns no extra credentials", async () => {
    const input = {
      description: "A plan",
      kind: "document",
      markdown: "# Plan",
      message: "Initial",
      title: "Plan",
    };
    const live = {
      comment: uncalled("live.comment"),
      comments: uncalled("live.comments"),
      create: (received: unknown) => {
        expect(received).toEqual(input);
        return Promise.resolve({
          artifactId: ID,
          revision: 0,
          secret: "hidden",
          url: URL,
        });
      },
      edit: uncalled("live.edit"),
      read: uncalled("live.read"),
    };
    const result = await callTool(
      fakePorts({ artifacts: port(), live }),
      "artifact_create",
      input
    );
    expect(result.structuredContent).toEqual({
      artifactId: ID,
      revision: 0,
      url: URL,
    });
    expect(textOf(result)).toContain("document_edit");
    expect(textOf(result)).not.toContain("hidden");
  });

  test("empty document is allowed and live create dry-runs never call either port", async () => {
    let creates = 0;
    const live = {
      comment: uncalled("live.comment"),
      comments: uncalled("live.comments"),
      create: () => {
        creates += 1;
        return Promise.resolve({ artifactId: ID, revision: 0, url: URL });
      },
      edit: uncalled("live.edit"),
      read: uncalled("live.read"),
    };
    const ports = fakePorts({ artifacts: port(), live });
    const input = { kind: "document", title: "Plan" };
    expect((await callTool(ports, "artifact_create", input)).isError).not.toBe(
      true
    );
    expect(creates).toBe(1);
    const result = await callTool(ports, "artifact_create", input, {
      dryRun: { record: async () => undefined },
    });
    expect(textOf(result)).toStartWith(
      "Skipped in dry run: would create an artifact"
    );
    expect(creates).toBe(1);
  });

  test("mixed static/live payloads and unavailable live creation fail clearly", async () => {
    await Promise.all(
      [
        { files: [html], kind: "document", title: "Plan" },
        { entry: "index.md", kind: "document", title: "Plan" },
        { fromLibraryPath: "tasks/a", kind: "document", title: "Plan" },
        { files: [html], kind: "page", markdown: "wrong", title: "Plan" },
      ].map(async (input) => {
        const result = await call(port(), "artifact_create", input);
        expect(result.isError).toBe(true);
        expect(result.structuredContent).toMatchObject({ code: "validation" });
      })
    );
    const result = await call(port(), "artifact_create", {
      kind: "document",
      title: "Plan",
    });
    expect(textOf(result)).toContain("not available");
  });
});

test("artifact_update preserves the adapter's refusal to replace a live document", async () => {
  const result = await call(
    port({
      update: () =>
        Promise.reject(
          new ToolError("validation", "Use document_edit for a live document.")
        ),
    }),
    "artifact_update",
    { artifactId: ID, baseVersion: 1, files: [html] }
  );
  expect(result.structuredContent).toEqual({
    code: "validation",
    message: "Use document_edit for a live document.",
  });
});

test("a waiting run stops for a person and never asks the run to approve", async () => {
  const result = await call(
    port({
      promote: () =>
        Promise.resolve({
          approval: "run",
          hasLiveVersion: false,
          status: "waiting",
          version: 1,
        }),
    }),
    "artifact_promote",
    { artifactId: ID }
  );
  expect(textOf(result)).toContain("Stop and do not retry");
  expect(textOf(result)).not.toContain("Approve in Needs you");
  expect(textOf(result)).not.toContain("live version keeps serving");
  expect(textOf(result)).toContain("Nothing is live until approval");
});

test("a person's first version does not claim a live version keeps serving", async () => {
  const result = await call(
    port({
      promote: () =>
        Promise.resolve({
          approval: "person",
          hasLiveVersion: false,
          status: "waiting",
          version: 1,
        }),
    }),
    "artifact_promote",
    { artifactId: ID }
  );
  expect(textOf(result)).toContain(
    "Ask them to approve in Needs you, then check with artifact_read"
  );
  expect(textOf(result)).toContain("Nothing is live until approval");
  expect(textOf(result)).not.toContain("live version keeps serving");
});

for (const hasLiveVersion of [false, true]) {
  test(`a waiting update reports whether a current version exists: ${hasLiveVersion}`, async () => {
    const result = await call(
      port({
        update: () =>
          Promise.resolve({ ...published, hasLiveVersion, status: "waiting" }),
      }),
      "artifact_update",
      { artifactId: ID, baseVersion: 1, files: [html] }
    );
    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toContain(
      hasLiveVersion
        ? "The live version keeps serving."
        : "Nothing is live until a person approves."
    );
    if (!hasLiveVersion) {
      expect(textOf(result)).not.toContain("live version keeps serving");
    }
  });
}
