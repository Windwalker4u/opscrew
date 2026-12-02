/**
 * The phases below read cloud provider facts from the registry (`@opscrew/providers`, ADR 0029,
 * FR-2601): no code in them names Hetzner's or DigitalOcean's id, except the object-storage code,
 * where they are bucket providers, a choice of its own (026 plan 3). And no code, fake, fixture or
 * test keeps a list or a map of cloud provider ids: they read the definitions (ADR 0041 D10).
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { CLOUD_PROVIDERS } from "@opscrew/providers";
import { describe, expect, it } from "vitest";

const SRC = fileURLToPath(new URL("../", import.meta.url));

/** The folders that read cloud provider facts from the registry, not from tables. */
const FOLDERS = [
  "providers",
  "design",
  "interview",
  "init",
  "shared",
  "retarget",
  "provision",
  "destroy",
  "advise",
  "rotate",
  "snapshot",
  "secure",
  "environments",
  "drift",
  "verify",
  "status",
  "serverless",
  "runners",
  "monitoring",
  "logs",
  "localhost",
];

/** The object-storage code: `hetzner` and `digitalocean` are bucket providers there. */
const OBJECT_STORAGE = new Set([
  "design/storage.ts",
  "provision/storage.ts",
  "retarget/bucket.ts",
  "shared/rclone.ts",
  "snapshot/offsite.ts",
]);

/** True for code: not a test, a test's fakes or a fixture. */
function isCode(path: string): boolean {
  return (
    path.endsWith(".ts") &&
    !path.endsWith(".test.ts") &&
    !path.endsWith(".fakes.ts") &&
    !path.includes("__fixtures__/")
  );
}

/** Each line of code that quotes a cloud provider's id: `file: line`. */
function quotedIds(): string[] {
  return FOLDERS.flatMap((folder) =>
    readdirSync(join(SRC, folder), { recursive: true, encoding: "utf8" })
      .map((file) => `${folder}/${file.replaceAll("\\", "/")}`)
      .filter((file) => isCode(file) && !OBJECT_STORAGE.has(file))
      .sort()
      .flatMap((file) =>
        readFileSync(join(SRC, file), "utf8")
          .split("\n")
          .filter((line) => /"(hetzner|digitalocean)"/.test(line))
          .map((line) => `${file}: ${line.trim()}`),
      ),
  );
}

/** The built-in cloud server providers' ids, as the registry lists them. */
const IDS = new Set(CLOUD_PROVIDERS.map(({ id }) => id));
/** One quoted string, or one quoted key with an optional `?`. */
const STRING = /"([^"\n]*)"/g;

/** The object-storage fakes and tests, beside {@link OBJECT_STORAGE}'s code. */
const OBJECT_STORAGE_TESTS = new Set([
  "design/storage.test.ts",
  "destroy/storage.test.ts",
  "provision/storage.test.ts",
  "retarget/bucket.test.ts",
  "shared/rclone.test.ts",
  "shared/s3.test.ts",
  "snapshot/offsite.test.ts",
  "testing/storage.ts",
]);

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
    .filter((file) => file.endsWith(".ts") && !OBJECT_STORAGE.has(file))
    .filter((file) => !OBJECT_STORAGE_TESTS.has(file))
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
  it("are never kept in a list or a map: code, fakes, fixtures and tests read the registry", () => {
    expect(idLists()).toEqual([
      // Object storage: Hetzner and DigitalOcean as bucket providers, where each bucket provider's
      // storage is offered, and the S3 endpoints a plan alone gives.
      expect.stringMatching(/^design\/components\.test\.ts:\d+: for \(const provider of \[/),
      expect.stringMatching(/^interview\/components\.ts:\d+: const OFFERED_WHERE/),
      // The providers whose new server the fake engines script one by one (`scenario`, the
      // Droplet's plan), until their plans come from each module's resources.
      expect.stringMatching(/^provision\/first-boot\.test\.ts:\d+: describe\.each\(\[/),
      expect.stringMatching(/^provision\/provision\.test\.ts:\d+: it\.each\(\[/),
      // The old sides a move is tested from, one cloud with its own firewalls among them, and
      // the clouds whose first-boot repair the fake connectors script.
      expect.stringMatching(/^retarget\/beside\.test\.ts:\d+: const OLD_SIDES/),
      expect.stringMatching(/^retarget\/first-boot\.test\.ts:\d+: describe\.each\(\[/),
      // Object storage.
      expect.stringMatching(/^shared\/app-env\.ts:\d+: export const STORAGE_ENDPOINTS/),
      // The `servers` output of two servers, as the parser reads it.
      expect.stringMatching(/^shared\/server-address\.test\.ts:\d+: servers: \{/),
    ]);
  });

  it("are never quoted outside the object-storage code", () => {
    expect(quotedIds()).toEqual([
      // A bucket at Hetzner, DigitalOcean (Spaces) or Contabo stays wherever the app runs.
      'design/components.ts: old.provider === "hetzner" ||',
      'design/components.ts: old.provider === "digitalocean" ||',
      // Only Hetzner signs with the bucket's region; Spaces and Contabo with us-east-1.
      'shared/s3.ts: region: bucket.provider === "hetzner" ? bucket.region : "us-east-1",',
    ]);
  });
});
