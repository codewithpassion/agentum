import { expect, test } from "bun:test";
import { join } from "node:path";
import { file, Glob } from "bun";

/**
 * Workers throw a TypeError for `fetch` with the "error" redirect mode, before
 * anything is sent. Bun accepts it, so unit tests pass while every such call
 * fails in production (Slack uploads did, until Dec 2026). Use "manual" and
 * refuse a 3xx instead.
 */
const ERROR_REDIRECT = /redirect:\s*["'`]error["'`]/;
const REPO = join(import.meta.dir, "../../..");
const SOURCES = new Glob("{packages/*/src,apps/web/src}/**/*.{ts,tsx}");

test('no source passes redirect: "error" to fetch', async () => {
  const offenders: string[] = [];
  for await (const path of SOURCES.scan({ cwd: REPO })) {
    if (ERROR_REDIRECT.test(await file(join(REPO, path)).text())) {
      offenders.push(path);
    }
  }
  expect(offenders).toEqual([]);
});
