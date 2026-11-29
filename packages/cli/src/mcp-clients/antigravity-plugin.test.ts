import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Redactor } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import { antigravityEntry, CREDENTIAL_VARIABLES, SERVER_NAME } from "./entry";

/** The repository's root, where `plugin/` and `docs/` live. */
const ROOT = fileURLToPath(new URL("../../../../", import.meta.url));

/** Top-level fields allowed by https://antigravity.google/schemas/v1/plugin.json (`additionalProperties: false`). */
const ALLOWED_MANIFEST_FIELDS = new Set([
  "$schema",
  "name",
  "displayName",
  "description",
  "version",
  "disabled",
  "logo",
  "suggestedPrompts",
  "skills",
  "author",
  "homepage",
  "repository",
  "license",
  "keywords",
  "extensions",
]);

// biome-ignore lint/suspicious/noExplicitAny: loose JSON fixtures read from disk.
async function readJson(file: string): Promise<any> {
  return JSON.parse(await readFile(path.join(ROOT, file), "utf8"));
}

const redactor = new Redactor();

/**
 * Flags any credential variable set to a value, or any string the redactor would mask.
 */
function tokenProblems(value: unknown, where = "the file"): string[] {
  if (typeof value === "string") {
    return redactor.redact(value) === value ? [] : [`${where} looks like a token`];
  }
  if (Array.isArray(value)) {
    return value.flatMap((item, i) => tokenProblems(item, `${where}[${i}]`));
  }
  if (typeof value !== "object" || value === null) return [];
  return Object.entries(value).flatMap(([key, inner]) => [
    ...(CREDENTIAL_VARIABLES.includes(key) ? [`${where}.${key} sets a credential variable`] : []),
    ...tokenProblems(inner, `${where}.${key}`),
  ]);
}

/** Checks lockstep invariants between Antigravity, Claude Code, and Codex manifests. */
function antigravityMismatches(
  // biome-ignore lint/suspicious/noExplicitAny: loose JSON objects.
  ag: any,
  // biome-ignore lint/suspicious/noExplicitAny: loose JSON objects.
  agMcp: any,
  // biome-ignore lint/suspicious/noExplicitAny: loose JSON objects.
  claude: any,
  // biome-ignore lint/suspicious/noExplicitAny: loose JSON objects.
  codex: any,
): string[] {
  const problems: string[] = [];
  for (const key of Object.keys(ag ?? {})) {
    if (!ALLOWED_MANIFEST_FIELDS.has(key)) problems.push(`unknown field ${key}`);
  }
  if (ag.name !== claude.name || ag.name !== codex.name) {
    problems.push(`name ${ag.name}, expected ${claude.name}`);
  }
  if (ag.version !== claude.version || ag.version !== codex.version) {
    problems.push(`version ${ag.version}, expected ${claude.version}`);
  }
  if (ag.description !== claude.description) {
    problems.push("description differs from Claude manifest");
  }
  if (ag.skills !== "./skills/" || ag.skills !== codex.skills) {
    problems.push(`skills ${ag.skills}, expected "./skills/"`);
  }
  const serverNames = Object.keys(agMcp?.mcpServers ?? {});
  if (JSON.stringify(serverNames) !== JSON.stringify([SERVER_NAME])) {
    problems.push(`servers ${serverNames.join(", ")}, expected only ${SERVER_NAME}`);
  }
  const server = agMcp?.mcpServers?.[SERVER_NAME];
  const expected = antigravityEntry(claude.version);
  if (JSON.stringify(server) !== JSON.stringify(expected)) {
    problems.push(`server entry differs from antigravityEntry(${claude.version})`);
  }
  return problems;
}

describe("the Google Antigravity plugin (051)", () => {
  it("stays in lockstep with Claude Code and Codex manifests, pins the release, and conforms to the official schema", async () => {
    const ag = await readJson("plugin/.antigravity-plugin/plugin.json");
    const agMcp = await readJson("plugin/mcp_config.json");
    const claude = await readJson("plugin/.claude-plugin/plugin.json");
    const codex = await readJson("plugin/.codex-plugin/plugin.json");
    const pinned = (await readJson("plugin/package.json")).dependencies.opscrew;

    expect(antigravityMismatches(ag, agMcp, claude, codex)).toEqual([]);
    expect(ag.$schema).toBe("https://antigravity.google/schemas/v1/plugin.json");
    expect(ag.name).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/);
    expect(ag.displayName).toBe("OpsCrew");
    expect(ag.version).toBe(pinned);
    expect(ag.suggestedPrompts).toHaveLength(3);
    expect(
      ag.suggestedPrompts.every((p: unknown) => typeof p === "string" && p.trim().length > 0),
    ).toBe(true);
    expect(agMcp.mcpServers).toEqual({ [SERVER_NAME]: antigravityEntry(pinned) });
    expect(agMcp.mcpServers[SERVER_NAME].timeoutSeconds).toBe(1800);
    expect(agMcp.mcpServers[SERVER_NAME].variables).toBeUndefined();

    // Bundled logo exists inside plugin/ and is a square PNG.
    expect(ag.logo).toBe("assets/logo.png");
    const logoBytes = await readFile(path.join(ROOT, "plugin", ag.logo));
    expect(logoBytes.subarray(0, 8)).toEqual(
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    );
    const width = logoBytes.readUInt32BE(16);
    const height = logoBytes.readUInt32BE(20);
    expect(width).toBeGreaterThanOrEqual(128);
    expect(width).toBe(height);
  });

  it("reads the single shared copy of plugin/skills/, each with matching frontmatter", async () => {
    const ag = await readJson("plugin/.antigravity-plugin/plugin.json");
    expect(ag.skills).toBe("./skills/");
    const folder = path.join(ROOT, "plugin", "skills");
    const skills = (await readdir(folder, { withFileTypes: true })).filter((e) => e.isDirectory());
    expect(skills.map((s) => s.name)).toEqual(
      expect.arrayContaining(["opscrew-deploy", "opscrew-scan", "opscrew-adapt"]),
    );
    for (const skill of skills) {
      const text = await readFile(path.join(folder, skill.name, "SKILL.md"), "utf8");
      const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(text)?.[1] ?? "";
      expect(frontmatter, skill.name).toMatch(new RegExp(`^name: ${skill.name}\\r?$`, "m"));
      expect(frontmatter, skill.name).toMatch(/^description: \S/m);
    }
  });

  it("catches version drift, floating @latest, unknown schema fields, and extra servers", async () => {
    const ag = await readJson("plugin/.antigravity-plugin/plugin.json");
    const agMcp = await readJson("plugin/mcp_config.json");
    const claude = await readJson("plugin/.claude-plugin/plugin.json");
    const codex = await readJson("plugin/.codex-plugin/plugin.json");

    expect(antigravityMismatches({ ...ag, version: "0.0.1" }, agMcp, claude, codex)).toContain(
      `version 0.0.1, expected ${claude.version}`,
    );

    expect(
      antigravityMismatches({ ...ag, unsupportedField: true }, agMcp, claude, codex),
    ).toContain("unknown field unsupportedField");

    const floating = structuredClone(agMcp);
    floating.mcpServers[SERVER_NAME].args = ["-y", "opscrew@latest", "mcp"];
    expect(antigravityMismatches(ag, floating, claude, codex)).toContain(
      `server entry differs from antigravityEntry(${claude.version})`,
    );

    const extra = structuredClone(agMcp);
    extra.mcpServers.other = { command: "npx", args: ["-y", "other"] };
    expect(antigravityMismatches(ag, extra, claude, codex)).toContain(
      `servers ${SERVER_NAME}, other, expected only ${SERVER_NAME}`,
    );
  });

  it("holds no token value anywhere, and the check catches one", async () => {
    const ag = await readJson("plugin/.antigravity-plugin/plugin.json");
    const agMcp = await readJson("plugin/mcp_config.json");
    expect(tokenProblems(ag)).toEqual([]);
    expect(tokenProblems(agMcp)).toEqual([]);

    const withToken = structuredClone(agMcp);
    withToken.mcpServers[SERVER_NAME].env = { HCLOUD_TOKEN: fakeSecret("hcloud-token") };
    expect(tokenProblems(withToken)).toEqual([
      `the file.mcpServers.${SERVER_NAME}.env.HCLOUD_TOKEN sets a credential variable`,
    ]);
  });

  it("matches the manual mcp_config.json snippet in the guide", async () => {
    const expected = JSON.stringify(
      { mcpServers: { [SERVER_NAME]: antigravityEntry("<version>") } },
      null,
      2,
    );
    const mcpGuide = await readFile(path.join(ROOT, "docs", "guide", "mcp-clients.md"), "utf8");
    const agGuide = await readFile(
      path.join(ROOT, "docs", "guide", "antigravity-plugin.md"),
      "utf8",
    );
    expect(mcpGuide.replace(/\r\n/g, "\n")).toContain(`\`\`\`json\n${expected}\n\`\`\``);
    expect(agGuide.replace(/\r\n/g, "\n")).toContain(`\`\`\`json\n${expected}\n\`\`\``);
  });
});
