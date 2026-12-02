/**
 * No code, fixture or test under `src` keeps a list or a map of cloud server provider ids: they
 * read the definitions from the registry (ADR 0041 D10). The object-storage code is apart, where
 * Hetzner and DigitalOcean are bucket providers, a choice of its own (026 plan 3).
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { CLOUD_PROVIDERS } from "@opscrew/providers";
import { describe, expect, it } from "vitest";

const SRC = fileURLToPath(new URL("./", import.meta.url));

/**
 * The folders left out for now: `workflow/` is being changed by the GitLab workflows pull request
 * (#126), and its provider lists move to the definitions once it has merged.
 */
const SKIPPED = ["workflow/"];

/** The object-storage code and its tests: `hetzner` and `digitalocean` are bucket providers. */
const OBJECT_STORAGE = new Set([
  "infra/storage.ts",
  "infra/storage.test.ts",
  "offsite.ts",
  "offsite.test.ts",
  "prices.ts",
  "prices.test.ts",
]);

/** The built-in cloud server providers' ids, as the registry lists them. */
const IDS = new Set(CLOUD_PROVIDERS.map(({ id }) => id));
/** One quoted string. */
const STRING = /"([^"\n]*)"/g;

/** The ids quoted in `text`, each once. */
function idsIn(text: string): Set<string> {
  return new Set([...text.matchAll(STRING)].map((m) => m[1] as string).filter((s) => IDS.has(s)));
}

/** The index of the `{` that encloses `at` in `text`, or -1 at the top level. */
function enclosingBrace(text: string, at: number): number {
  let depth = 0;
  for (let i = at - 1; i >= 0; i--) {
    if (text[i] === "}") depth++;
    else if (text[i] === "{" && depth-- === 0) return i;
  }
  return -1;
}

/**
 * The hand-kept lists of two or more cloud server provider ids in `text`, by their starting
 * offset: an array of strings, a union of string types, and the keys or `case` labels of one
 * object, interface or `switch`.
 */
function listsIn(text: string): number[] {
  const starts: number[] = [];
  for (const m of text.matchAll(/\[\s*"[^"\n]*"(?:\s*,\s*"[^"\n]*")*\s*,?\s*\]/g)) {
    if (idsIn(m[0]).size >= 2) starts.push(m.index);
  }
  for (const m of text.matchAll(/"[^"\n]*"(?:\s*\|\s*"[^"\n]*")+/g)) {
    if (idsIn(m[0]).size >= 2) starts.push(m.index);
  }
  const byBrace = new Map<number, Set<string>>();
  for (const m of text.matchAll(/(?:^|[{,]|\bcase)\s*"?([a-z0-9-]+)"?\??\s*:/gm)) {
    const id = m[1] as string;
    if (!IDS.has(id)) continue;
    const brace = enclosingBrace(text, m.index + m[0].length);
    byBrace.set(brace, new Set([...(byBrace.get(brace) ?? []), id]));
  }
  for (const [brace, ids] of byBrace) if (ids.size >= 2) starts.push(brace);
  return starts.sort((a, b) => a - b);
}

/** Each hand-kept list of cloud server provider ids under `src`: `file:line: its first line`. */
function idLists(): string[] {
  return readdirSync(SRC, { recursive: true, encoding: "utf8" })
    .map((file) => file.replaceAll("\\", "/"))
    .filter((file) => file.endsWith(".ts") && !file.startsWith("generated/"))
    .filter((file) => !OBJECT_STORAGE.has(file))
    .filter((file) => !SKIPPED.some((folder) => file.startsWith(folder)))
    .sort()
    .flatMap((file) => {
      const text = readFileSync(join(SRC, file), "utf8");
      return listsIn(text).map((at) => {
        const line = text.slice(0, at).split("\n").length;
        return `${file}:${line}: ${text.split("\n")[line - 1]?.trim()}`;
      });
    });
}

describe("cloud provider ids", () => {
  it("are never kept in a list or a map: code, fixtures and tests read the registry", () => {
    expect(idLists()).toEqual([
      // The extra servers' locations and sizes, other than each provider's `samples`, which the
      // servers' snapshots and the runbook's network table show.
      expect.stringMatching(/^infra\/__fixtures__\/servers\.ts:\d+: const EXTRA_TARGETS/),
    ]);
  });
});
