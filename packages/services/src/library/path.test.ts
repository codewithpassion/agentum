import { describe, expect, test } from "bun:test";
import {
  ancestorsOf,
  LIBRARY_ROOTS,
  normalizePath,
  parentOf,
  refuseDoubledHome,
  resolveLibraryPath,
} from "./path.ts";

test("paths lose leading, doubled and dot segments", () => {
  expect(normalizePath("/a//b/./c.md")).toBe("a/b/c.md");
  expect(normalizePath("a/b/../c")).toBe("a/c");
  expect(normalizePath("/")).toBe("");
  expect(normalizePath("")).toBe("");
});

test("a .. past the root is refused", () => {
  for (const path of ["..", "../a", "a/../../b", "/../a"]) {
    expect(() => normalizePath(path)).toThrow("Path leaves the library");
  }
});

test("control characters are refused", () => {
  for (const path of ["a\u0000b", "a\nb", "a\tb", "\u007fa"]) {
    expect(() => normalizePath(path)).toThrow("control characters");
  }
});

test("512 bytes and 20 segments are the limits", () => {
  expect(normalizePath("a".repeat(512))).toHaveLength(512);
  expect(() => normalizePath("a".repeat(513))).toThrow("512 bytes");
  // Two bytes per character: 256 characters fit, 257 do not.
  expect(() => normalizePath("é".repeat(256))).not.toThrow();
  expect(() => normalizePath("é".repeat(257))).toThrow("512 bytes");
  expect(() => normalizePath(new Array(20).fill("a").join("/"))).not.toThrow();
  expect(() => normalizePath(new Array(21).fill("a").join("/"))).toThrow(
    "20 segments"
  );
});

test("parentOf and ancestorsOf", () => {
  expect(parentOf("a/b/c")).toBe("a/b");
  expect(parentOf("a")).toBe("");
  expect(ancestorsOf("a/b/c")).toEqual(["a", "a/b"]);
  expect(ancestorsOf("a")).toEqual([]);
});

describe("resolveLibraryPath", () => {
  const home = "agents/ada";

  test("/library and /workspace/library name the path after them", () => {
    for (const options of [{}, { home }]) {
      expect(resolveLibraryPath("/library/agents/ada/a.md", options)).toBe(
        "agents/ada/a.md"
      );
      expect(
        resolveLibraryPath("/workspace/library/agents/ada/a.md", options)
      ).toBe("agents/ada/a.md");
      expect(resolveLibraryPath("/library", options)).toBe("");
      expect(resolveLibraryPath("/workspace/library", options)).toBe("");
      expect(resolveLibraryPath("/library/", options)).toBe("");
    }
  });

  test("any other absolute path is refused, naming /library", () => {
    for (const raw of ["/etc/passwd", "/library2/a", "/workspace/out.png"]) {
      expect(() => resolveLibraryPath(raw, { home })).toThrow(
        `${raw} is not in the library. Library paths start with /library/`
      );
    }
  });

  // 7 Dec 2026: a home-relative tool read agents/<slug>/tasks/... as
  // agents/<slug>/agents/<slug>/tasks/...
  test("from a home, a path that starts with the home is not doubled", () => {
    expect(resolveLibraryPath("agents/ada/tasks/r1/x.png", { home })).toBe(
      "agents/ada/tasks/r1/x.png"
    );
    expect(resolveLibraryPath("./agents/ada/x.png", { home })).toBe(
      "agents/ada/x.png"
    );
  });

  test("from a home, every reserved top-level folder is read from the root", () => {
    expect(LIBRARY_ROOTS).toEqual([
      "agents",
      "people",
      "shared",
      "teams",
      "wiki",
    ]);
    for (const root of LIBRARY_ROOTS) {
      expect(resolveLibraryPath(`${root}/x/y.md`, { home })).toBe(
        `${root}/x/y.md`
      );
    }
    expect(resolveLibraryPath("agents/bob/notes.md", { home })).toBe(
      "agents/bob/notes.md"
    );
  });

  test("from a home, any other relative path starts in the home", () => {
    expect(
      resolveLibraryPath("ledger/PLD1.json", {
        home: "agents/bruce-youtube-synced",
      })
    ).toBe("agents/bruce-youtube-synced/ledger/PLD1.json");
    expect(resolveLibraryPath("tasks/r1/x.png", { home })).toBe(
      "agents/ada/tasks/r1/x.png"
    );
    expect(resolveLibraryPath("agents.md", { home })).toBe(
      "agents/ada/agents.md"
    );
    expect(resolveLibraryPath("", { home })).toBe("agents/ada");
    expect(resolveLibraryPath("../bob/a.md", { home })).toBe("agents/bob/a.md");
  });

  test("without a home, a relative path is read from the root", () => {
    expect(resolveLibraryPath("tasks/r1/x.png")).toBe("tasks/r1/x.png");
    expect(resolveLibraryPath("agents/ada/x.png")).toBe("agents/ada/x.png");
    expect(resolveLibraryPath("")).toBe("");
  });

  test("normalizePath's rules still apply", () => {
    expect(() => resolveLibraryPath("../../..", { home })).toThrow(
      "Path leaves the library"
    );
    expect(() => resolveLibraryPath("/library/../etc")).toThrow(
      "Path leaves the library"
    );
    expect(() => resolveLibraryPath("a\nb")).toThrow("control characters");
  });
});

describe("refuseDoubledHome", () => {
  test("refuses agents/<slug>/agents/<slug>/ and says what was meant", () => {
    expect(() =>
      refuseDoubledHome("agents/ada/agents/ada/tasks/r1/x.png")
    ).toThrow(
      "agents/ada/agents/ada/tasks/r1/x.png repeats the agent's home folder. Did you mean agents/ada/tasks/r1/x.png?"
    );
    expect(() => refuseDoubledHome("agents/ada/agents/ada")).toThrow(
      "repeats the agent's home folder"
    );
  });

  test("lets every other path through", () => {
    for (const path of [
      "agents/ada/agents/bob/x.md",
      "agents/ada/agents/adam/x.md",
      "agents/ada/tasks/r1/x.png",
      "shared/agents/ada/agents/ada/x",
    ]) {
      expect(() => refuseDoubledHome(path)).not.toThrow();
    }
  });
});
