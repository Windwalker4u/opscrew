/**
 * `pnpm --filter opscrew gen:manifests`, which `pnpm gen:providers` runs (ADR 0041 D3): writes the
 * plugin manifests' generated fields and the README's and the guide's generated blocks from the
 * registry, then formats the manifests it wrote with the repo's Biome config. `src/manifests.test.ts`
 * fails when the committed files are out of date.
 */
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { generatedTexts } from "../src/manifests";

const root = fileURLToPath(new URL("../../../", import.meta.url));

const written: string[] = [];
for (const { path, generated, stale } of generatedTexts(root)) {
  if (!stale) continue;
  writeFileSync(join(root, path), generated);
  written.push(path);
  console.log(`wrote ${path}`);
}

const manifests = written.filter((path) => path.endsWith(".json"));
if (manifests.length > 0) {
  const biome = createRequire(import.meta.url).resolve("@biomejs/biome/bin/biome");
  const result = spawnSync(process.execPath, [biome, "format", "--write", ...manifests], {
    cwd: root,
    stdio: "inherit",
  });
  if (result.status !== 0) {
    console.error("Biome could not format the plugin manifests; run `pnpm format`.");
    process.exitCode = 1;
  }
}
