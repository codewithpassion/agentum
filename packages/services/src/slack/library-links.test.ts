import { expect, test } from "bun:test";
import { linkLibraryPaths } from "./library-links.ts";

const BASE = "https://agentumbot.io";
const PATH = "agents/ccau-luma-agent/tasks/01M99/luma-description.md";
const LINK = `[luma-description.md](${BASE}/library?file=${encodeURIComponent(PATH)})`;

test("a path in backticks becomes a link to the Library page", () => {
  expect(linkLibraryPaths(`It's saved at \`/library/${PATH}\`.`, BASE)).toBe(
    `It's saved at ${LINK}.`
  );
});

test("a bare path keeps the sentence's full stop outside the link", () => {
  expect(linkLibraryPaths(`Saved at /library/${PATH}.`, BASE)).toBe(
    `Saved at ${LINK}.`
  );
});

test("several paths each get a link", () => {
  const text = linkLibraryPaths(
    "See /library/a/one.md and `/library/b/two.png`",
    `${BASE}/`
  );
  expect(text).toBe(
    `See [one.md](${BASE}/library?file=a%2Fone.md) and [two.png](${BASE}/library?file=b%2Ftwo.png)`
  );
});

test("a folder or text without a base URL is left alone", () => {
  expect(linkLibraryPaths("In /library/agents/x/", BASE)).toBe(
    "In /library/agents/x/"
  );
  expect(linkLibraryPaths(`At /library/${PATH}`, undefined)).toBe(
    `At /library/${PATH}`
  );
});
