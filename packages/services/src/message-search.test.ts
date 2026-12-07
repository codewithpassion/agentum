import { expect, test } from "bun:test";
import {
  ftsQuery,
  HIT_CLOSE,
  HIT_OPEN,
  PASSAGE_WINDOW,
  passageFromSnippet,
} from "./message-search.ts";

test("ftsQuery quotes every word, doubles quotes and drops tokens with no letter or digit", () => {
  expect(ftsQuery("deploy failed")).toBe('"deploy" "failed"');
  expect(ftsQuery('say "hi" NEAR(x')).toBe('"say" """hi""" "NEAR(x"');
  expect(ftsQuery("col:x OR *")).toBe('"col:x" "OR"');
  expect(ftsQuery('!!! " ***')).toBeNull();
  expect(ftsQuery("dep\u0000loy x\uD800")).toBe('"dep" "loy" "x"');
});

test("passageFromSnippet strips the hit markers and keeps a short snippet whole", () => {
  expect(passageFromSnippet(`the ${HIT_OPEN}kiwi${HIT_CLOSE} is ripe`)).toBe(
    "the kiwi is ripe"
  );
});

test("passageFromSnippet cuts a long snippet around the first hit", () => {
  const snippet = `${"a".repeat(300)} ${HIT_OPEN}needle${HIT_CLOSE} ${"b".repeat(300)}`;
  const passage = passageFromSnippet(snippet);
  expect(passage).toContain("needle");
  expect(passage.startsWith("...")).toBe(true);
  expect(passage.endsWith("...")).toBe(true);
  expect(passage.length).toBe(PASSAGE_WINDOW + 6);
});

test("passageFromSnippet keeps the end of a snippet whose hit is last", () => {
  const passage = passageFromSnippet(
    `${"a".repeat(300)} ${HIT_OPEN}needle${HIT_CLOSE}`
  );
  expect(passage.endsWith("needle")).toBe(true);
  expect(passage.startsWith("...")).toBe(true);
});
