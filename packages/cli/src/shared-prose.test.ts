import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { escapeRegExp } from "@opscrew/core";
import { CLOUD_PROVIDERS } from "@opscrew/providers";
import { describe, expect, it } from "vitest";

/**
 * Shared prose describes what a cloud provider can do and leaves full lists to the generated blocks
 * (ADR 0041 D9), so a new provider's package never needs an edit to a shared page.
 */

/** The repository's root, where the plugin's folder, the README and the guide are. */
const ROOT = fileURLToPath(new URL("../../../", import.meta.url));

/** Every generated block, on its own lines or inside one. */
const BLOCK = /<!-- opscrew:generated \S+ -->[\s\S]*?<!-- \/opscrew:generated -->/g;

/** Where each generated block of ADR 0041 D9 goes. */
const BLOCKS: Record<string, string> = {
  "guide-links": "docs/guide/index.md",
  "readme-clouds": "README.md",
  "codex-env-vars": "docs/guide/mcp-clients.md",
  "rotation-table": "docs/guide/credential-rotation.md",
  "retarget-ids": "docs/guide/retarget.md",
};

/** The credential rotation page, whose hand-kept table of the other tokens may name providers. */
const ROTATION = "docs/guide/credential-rotation.md";

const read = (file: string) => readFileSync(path.join(ROOT, file), "utf8");

/** The Markdown files under `dir`, relative to the root. */
function markdownUnder(dir: string): string[] {
  return readdirSync(path.join(ROOT, dir), { recursive: true, encoding: "utf8" })
    .filter((name) => name.endsWith(".md"))
    .map((name) => `${dir}/${name.replaceAll("\\", "/")}`)
    .sort();
}

/** The prose the guard reads: the skills, both READMEs and every page of the guide. */
function proseFiles(): string[] {
  return [
    ...markdownUnder("plugin/skills"),
    "plugin/README.md",
    "README.md",
    ...markdownUnder("docs/guide"),
  ];
}

/** The provider whose own guide page `file` is, which may name itself freely. */
function pageOwner(file: string): string | undefined {
  return CLOUD_PROVIDERS.find(({ id }) => file === `docs/guide/${id}.md`)?.id;
}

/** A provider's id or display name as a whole word, in any case. */
const NAMES = CLOUD_PROVIDERS.map(({ id, displayName }) => ({
  id,
  pattern: new RegExp(
    `(?<![A-Za-z0-9])(?:${escapeRegExp(id)}|${escapeRegExp(displayName)})(?![A-Za-z0-9])`,
    "i",
  ),
}));

/** The built-in providers `line` names. */
function providersNamed(line: string): string[] {
  return NAMES.filter(({ pattern }) => pattern.test(line)).map(({ id }) => id);
}

/**
 * Each line of `text` (the file `file`) outside a generated block that names three or more
 * providers, not counting the provider whose own page it is.
 */
function listings(text: string, file: string): string[] {
  const owner = pageOwner(file);
  return text
    .replace(BLOCK, "")
    .split("\n")
    .filter((line) => !(file === ROTATION && line.startsWith("|")))
    .map((line) => ({ line, named: providersNamed(line).filter((id) => id !== owner) }))
    .filter(({ named }) => named.length >= 3)
    .map(({ line, named }) => `${file}: names ${named.join(", ")}: ${line.trim().slice(0, 120)}`);
}

describe("the guard's matching", () => {
  it("counts each provider once, by id or display name, as a whole word", () => {
    const [first, second] = CLOUD_PROVIDERS;
    if (!first || !second) throw new Error("the registry lists fewer than two providers");
    expect(providersNamed(`${first.displayName} and \`${first.id}\``)).toEqual([first.id]);
    expect(providersNamed(`${second.id.toUpperCase()}_TOKEN, ${first.id}`)).toEqual([
      first.id,
      second.id,
    ]);
    expect(providersNamed(`x${first.id}y`)).toEqual([]);
  });

  it("finds a list outside a block and ignores one inside a block", () => {
    const ids = CLOUD_PROVIDERS.slice(0, 3).map(({ id }) => id);
    expect(listings(`Runs on ${ids.join(", ")}.\n`, "x.md")).toHaveLength(1);
    expect(
      listings(
        `A <!-- opscrew:generated retarget-ids -->${ids.join(", ")}<!-- /opscrew:generated --> b\n`,
        "x.md",
      ),
    ).toEqual([]);
  });

  it("lets a provider's own page name itself, but not three others", () => {
    const [own, ...others] = CLOUD_PROVIDERS.map(({ id }) => id);
    if (!own || others.length < 3) throw new Error("the registry lists fewer than four providers");
    const page = `docs/guide/${own}.md`;
    expect(listings(`${own}, ${others[0]} and ${others[1]}\n`, page)).toEqual([]);
    expect(listings(`As at ${others.slice(0, 3).join(", ")}.\n`, page)).toHaveLength(1);
  });
});

describe("shared prose", () => {
  it("names no more than two built-in cloud providers on a line outside a generated block", () => {
    const found = proseFiles().flatMap((file) => listings(read(file), file));
    expect(found).toEqual([]);
  });

  it("has every generated block ADR 0041 D9 lists", () => {
    const missing = Object.entries(BLOCKS)
      .filter(([name, file]) => !read(file).includes(`<!-- opscrew:generated ${name} -->`))
      .map(([name, file]) => `${file}: ${name}`);
    expect(missing).toEqual([]);
  });
});
