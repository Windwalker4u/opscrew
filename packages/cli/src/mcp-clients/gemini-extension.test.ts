import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Redactor } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import { CREDENTIAL_VARIABLES, SERVER_NAME, serverCommand } from "./entry";

/** The repository's root, where the plugin's folder and the release scripts are. */
const ROOT = fileURLToPath(new URL("../../../../", import.meta.url));

// biome-ignore lint/suspicious/noExplicitAny: the files are loosely typed JSON.
type Json = any;

async function readJson(file: string): Promise<Json> {
  return JSON.parse(await readFile(path.join(ROOT, file), "utf8"));
}

/**
 * The manifest `scripts/gemini-extension.mjs` puts at the root of the release archive (052 plan
 * decision 7), for `version`, or for the Claude plugin's version when none is given.
 */
async function geminiManifest(version?: string): Promise<Json> {
  const script = pathToFileURL(path.join(ROOT, "scripts", "gemini-extension.mjs")).href;
  const generator: Json = await import(script);
  return generator.geminiManifest(version === undefined ? undefined : { version });
}

/**
 * How the Gemini CLI extension's manifest differs from the Claude plugin's name and version, and
 * from the server the Codex plugin and every other app start (`npx -y opscrew@<version> mcp`).
 */
function mismatches(gemini: Json, claude: Json, codex: Json): string[] {
  const problems: string[] = [];
  if (gemini.name !== claude.name) problems.push(`name ${gemini.name}, not ${claude.name}`);
  if (gemini.version !== claude.version) {
    problems.push(`version ${gemini.version}, not ${claude.version}`);
  }
  const servers = Object.keys(gemini.mcpServers ?? {});
  if (JSON.stringify(servers) !== JSON.stringify([SERVER_NAME])) {
    problems.push(`servers ${servers.join(", ")}, not only ${SERVER_NAME}`);
  }
  const server = gemini.mcpServers?.[SERVER_NAME];
  const expected = serverCommand(claude.version);
  if (server?.command !== expected.command || !sameList(server?.args, expected.args)) {
    problems.push(`server runs ${server?.command} ${server?.args?.join(" ")}`);
  }
  const theirs = codex.mcpServers?.[SERVER_NAME];
  if (server?.command !== theirs?.command || !sameList(server?.args, theirs?.args)) {
    problems.push("server differs from the Codex plugin's");
  }
  return problems;
}

function sameList(a: unknown, b: readonly unknown[]): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

const redactor = new Redactor();

/**
 * Where `value` holds a token: a credential variable set to a value, or a string the redactor
 * would mask. A variable passed on by reference to itself (`$NAME` or `${NAME}`) holds none.
 */
function tokenProblems(value: unknown, where = "the file"): string[] {
  if (typeof value === "string") {
    return redactor.redact(value) === value ? [] : [`${where} looks like a token`];
  }
  if (Array.isArray(value)) {
    return value.flatMap((item, i) => tokenProblems(item, `${where}[${i}]`));
  }
  if (typeof value !== "object" || value === null) return [];
  return Object.entries(value).flatMap(([key, inner]) => {
    const reference = inner === `$${key}` || inner === `\${${key}}`;
    return [
      ...(CREDENTIAL_VARIABLES.includes(key) && !reference
        ? [`${where}.${key} sets a credential variable`]
        : []),
      ...tokenProblems(inner, `${where}.${key}`),
    ];
  });
}

describe("the Gemini CLI extension", () => {
  it("has the Claude plugin's name and version, and the Codex plugin's server", async () => {
    const claude = await readJson("plugin/.claude-plugin/plugin.json");
    const codex = await readJson("plugin/.codex-plugin/plugin.json");
    const pinned = (await readJson("plugin/package.json")).dependencies.opscrew;
    const gemini = await geminiManifest();
    expect(mismatches(gemini, claude, codex)).toEqual([]);
    expect(gemini.mcpServers[SERVER_NAME]).toMatchObject(serverCommand(pinned));
  });

  it("fails the check when its version or its server differs from the Claude plugin's", async () => {
    const claude = await readJson("plugin/.claude-plugin/plugin.json");
    const codex = await readJson("plugin/.codex-plugin/plugin.json");
    const gemini = await geminiManifest();

    const otherVersion = { ...structuredClone(gemini), version: "0.0.1" };
    expect(mismatches(otherVersion, claude, codex)).toContain(
      `version 0.0.1, not ${claude.version}`,
    );

    const floating = structuredClone(gemini);
    floating.mcpServers[SERVER_NAME].args = ["-y", "opscrew@latest", "mcp"];
    expect(mismatches(floating, claude, codex)).toContain("server differs from the Codex plugin's");

    const otherCommand = structuredClone(gemini);
    otherCommand.mcpServers[SERVER_NAME].command = "node";
    expect(mismatches(otherCommand, claude, codex).length).toBeGreaterThan(0);

    const extra = structuredClone(gemini);
    extra.mcpServers.other = { command: "npx", args: ["-y", "other"] };
    expect(mismatches(extra, claude, codex)).toContain(
      `servers ${SERVER_NAME}, other, not only ${SERVER_NAME}`,
    );
  });

  it("pins the release it is built for, not the repository's version", async () => {
    const claude = await readJson("plugin/.claude-plugin/plugin.json");
    const release = "9.8.7";
    const gemini = await geminiManifest(release);
    expect(gemini.name).toBe(claude.name);
    expect(gemini.version).toBe(release);
    expect(gemini.mcpServers).toEqual({
      [SERVER_NAME]: expect.objectContaining(serverCommand(release)),
    });
  });

  it("holds no token value anywhere, and the check finds one", async () => {
    const gemini = await geminiManifest();
    expect(tokenProblems(gemini)).toEqual([]);
    for (const setting of gemini.settings ?? []) {
      // A setting names a variable for Gemini CLI to ask for; it never carries a value.
      expect(setting).toEqual({
        name: expect.any(String),
        description: expect.any(String),
        envVar: expect.stringMatching(/^[A-Z][A-Z0-9_]*$/),
        sensitive: expect.any(Boolean),
      });
    }

    const withValue = structuredClone(gemini);
    withValue.mcpServers[SERVER_NAME].env = { HCLOUD_TOKEN: fakeSecret("hcloud-token") };
    expect(tokenProblems(withValue)).toEqual([
      `the file.mcpServers.${SERVER_NAME}.env.HCLOUD_TOKEN sets a credential variable`,
    ]);
    const passedOn = structuredClone(gemini);
    passedOn.mcpServers[SERVER_NAME].env = { HCLOUD_TOKEN: "$HCLOUD_TOKEN" };
    expect(tokenProblems(passedOn)).toEqual([]);
    const inText = { ...gemini, description: `Use ${fakeSecret("github-token")}` };
    expect(tokenProblems(inText)).toEqual(["the file.description looks like a token"]);
  });
});
