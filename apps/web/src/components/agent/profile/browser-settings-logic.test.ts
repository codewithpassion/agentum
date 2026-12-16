import { expect, test } from "bun:test";
import {
  browserLocationChoices,
  browserPlacementOf,
  locationPatch,
} from "./browser-settings-logic.ts";

const agent = (
  runtime: string,
  runtimeConfig: Record<string, unknown> = {},
  computerMachineId: string | null = null
) => ({ computerMachineId, runtime, runtimeConfig });

test("the placement reads the stored values or the defaults", () => {
  expect(browserPlacementOf({})).toEqual({
    location: "browser_run",
    mode: "private",
  });
  expect(
    browserPlacementOf({
      browserLocation: "machine",
      browserMode: "shared_tab",
    })
  ).toEqual({ location: "machine", mode: "shared_tab" });
  expect(browserPlacementOf({ browserLocation: "moon" }).location).toBe(
    "browser_run"
  );
});

test("choices list only the locations the agent has", () => {
  expect(browserLocationChoices(agent("cloud"))).toEqual(["browser_run"]);
  expect(
    browserLocationChoices(agent("cloud", { environment: "linux-vm" }))
  ).toEqual(["browser_run", "vm"]);
  expect(browserLocationChoices(agent("managed", {}, "m1"))).toEqual([
    "browser_run",
    "machine",
  ]);
  expect(browserLocationChoices(agent("machine"))).toEqual([
    "browser_run",
    "machine",
  ]);
  expect(
    browserLocationChoices(agent("managed", { environment: "linux-vm" }))
  ).toEqual(["browser_run"]);
});

test("the stored location stays listed when it is no longer available", () => {
  expect(
    browserLocationChoices(agent("cloud", { browserLocation: "vm" }))
  ).toEqual(["browser_run", "vm"]);
});

test("leaving the computer turns a shared tab back to private", () => {
  expect(locationPatch("browser_run", "shared_tab")).toEqual({
    location: "browser_run",
    mode: "private",
  });
  expect(locationPatch("vm", "private")).toEqual({ location: "vm" });
  expect(locationPatch("machine", "shared_tab")).toEqual({
    location: "machine",
  });
});
