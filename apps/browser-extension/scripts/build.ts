// Builds the unpacked extension into dist/: the service worker and the popup
// bundled for the browser, plus the manifest and the popup page.
import { copyFileSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { build } from "bun";

const root = join(import.meta.dir, "..");
const dist = join(root, "dist");
rmSync(dist, { force: true, recursive: true });
mkdirSync(dist, { recursive: true });

const result = await build({
  entrypoints: [join(root, "src/background.ts"), join(root, "src/popup.ts")],
  format: "esm",
  minify: false,
  outdir: dist,
  target: "browser",
});
if (!result.success) {
  for (const log of result.logs) {
    console.error(log);
  }
  process.exit(1);
}
for (const name of ["manifest.json", "popup.html"]) {
  copyFileSync(join(root, "static", name), join(dist, name));
}
console.log(`built ${result.outputs.length} bundles into ${dist}`);
