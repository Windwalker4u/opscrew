import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { CLOUD_PROVIDER_DECLARATIONS } from "@opscrew/contracts";
import { describe, expect, it } from "vitest";
import { escapeRegExp } from "./text";

const SRC = fileURLToPath(new URL(".", import.meta.url));

/** Every source file under `src`, without tests and the fake secrets' kinds (ADR 0041 D5). */
function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    if (!entry.name.endsWith(".ts") || entry.name.endsWith(".test.ts")) return [];
    return relative(SRC, path).replaceAll("\\", "/") === "testing/fake-secrets.ts" ? [] : [path];
  });
}

describe("core's source", () => {
  it("names no cloud server provider: it reads them from the declarations", () => {
    const names = new Set(
      CLOUD_PROVIDER_DECLARATIONS.flatMap((d) => [
        d.id,
        ...d.credentials.envPrefixes,
        ...d.agentPolicy.commands,
        ...d.agentPolicy.configDirs,
      ]),
    );
    const alternatives = [...names].map(escapeRegExp).join("|");
    const pattern = new RegExp(`(?<![A-Za-z0-9])(?:${alternatives})(?![A-Za-z0-9])`, "i");
    const files = sourceFiles(SRC);
    expect(files.length).toBeGreaterThan(10);
    const found = files.flatMap((file) =>
      readFileSync(file, "utf8")
        .split("\n")
        .flatMap((line, i) =>
          pattern.test(line) ? [`${relative(SRC, file)}:${i + 1}: ${line}`] : [],
        ),
    );
    expect(found).toEqual([]);
  });
});
