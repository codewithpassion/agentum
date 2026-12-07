import { expect, test } from "bun:test";
import {
  authorLabel,
  findingPlace,
  ownerLabel,
  scanSummary,
  statusLabel,
  versionLabel,
} from "./skills-logic.ts";

const names = new Map([["a1", "Pelican"]]);

test("ownerLabel names people, a known agent and an unknown one", () => {
  expect(ownerLabel(null, names)).toBe("People");
  expect(ownerLabel("a1", names)).toBe("Pelican");
  expect(ownerLabel("gone", names)).toBe("Unknown agent");
});

test("authorLabel names the agent and the run", () => {
  expect(authorLabel({ id: "u1", kind: "user", runId: null }, names)).toBe(
    "A person"
  );
  expect(
    authorLabel({ id: "a1", kind: "agent", runId: "run_0123456789" }, names)
  ).toBe("Pelican, task 23456789");
  expect(authorLabel({ id: "a1", kind: "agent", runId: null }, names)).toBe(
    "Pelican"
  );
  expect(authorLabel({ id: "s", kind: "system", runId: null }, names)).toBe(
    "Library migration"
  );
});

test("statusLabel and versionLabel", () => {
  expect(statusLabel("proposed")).toBe("Pending review");
  expect(statusLabel("approved")).toBe("Approved");
  expect(statusLabel("rejected")).toBe("Rejected");
  expect(versionLabel(3)).toBe("v3");
  expect(versionLabel(3, true)).toBe("v3 (pinned)");
});

test("scanSummary counts findings by severity, most severe first", () => {
  const finding = (severity: "critical" | "info" | "warning") => ({
    file: "SKILL.md",
    line: 1,
    reason: "r",
    rule: "x",
    severity,
  });
  expect(scanSummary(null)).toBeNull();
  expect(scanSummary([])).toBe("Content scan: nothing found");
  expect(
    scanSummary([
      finding("info"),
      finding("warning"),
      finding("critical"),
      finding("warning"),
    ])
  ).toBe("Content scan: 1 critical, 2 warnings, 1 note");
  expect(findingPlace({ ...finding("info"), line: 4 })).toBe("SKILL.md:4");
});
