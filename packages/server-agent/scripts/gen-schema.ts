/**
 * Writes `schemas/agent-protocol-v1.json` from the protocol's zod schemas, then formats it with the
 * repo's Biome config so `pnpm lint` stays clean. Run `pnpm --filter @opscrew/server-agent
 * gen:schema` and commit the result; `src/protocol.test.ts` fails when the committed file is out of
 * date.
 */
import { spawnSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { protocolJsonSchema } from "../src/protocol";

const outDir = fileURLToPath(new URL("../schemas/", import.meta.url));
const file = fileURLToPath(new URL("../schemas/agent-protocol-v1.json", import.meta.url));
const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));

await mkdir(outDir, { recursive: true });
await writeFile(file, `${JSON.stringify(protocolJsonSchema(), null, 2)}\n`, "utf8");
console.log("wrote schemas/agent-protocol-v1.json");

const biome = createRequire(import.meta.url).resolve("@biomejs/biome/bin/biome");
const result = spawnSync(process.execPath, [biome, "format", "--write", file], {
  cwd: repoRoot,
  stdio: "inherit",
});
if (result.status !== 0) {
  console.error("Biome could not format the generated schema; run `pnpm format`.");
  process.exitCode = 1;
}
