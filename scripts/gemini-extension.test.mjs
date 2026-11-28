// Regression tests for scripts/gemini-extension.mjs (052 plan decision 7, task T5206): the Gemini
// CLI extension is a release archive, `opscrew-gemini-extension.tar.gz`, whose root holds a
// generated `gemini-extension.json` and a copy of `plugin/skills/`. Gemini CLI wants the manifest at
// the root of a repository or of a release archive, and this repository is a monorepo.
//
// Run: node --test scripts/gemini-extension.test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gunzipSync } from "node:zlib";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const script = join(root, "scripts", "gemini-extension.mjs");
const claude = JSON.parse(
  readFileSync(join(root, "plugin", ".claude-plugin", "plugin.json"), "utf8"),
);

// Importing the script must not build anything or exit: it runs only as the main module.
const { ARCHIVE_NAME, buildGeminiExtension, geminiManifest } = await import(
  pathToFileURL(script).href
);

/** A release version no real release has, so nothing passes by matching the repository's. */
const RELEASE = "9.8.7";

/**
 * The entries of a .tar.gz, read with Node's built-ins only, so the test trusts neither the
 * system's `tar` nor the script's. Knows ustar's prefix, GNU long names and pax `path` records.
 */
function readTarGz(file) {
  const data = gunzipSync(readFileSync(file));
  const entries = [];
  let offset = 0;
  let longName;
  let paxPath;
  while (offset + 512 <= data.length) {
    const header = data.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const field = (start, length) => {
      const raw = header.subarray(start, start + length);
      const end = raw.indexOf(0);
      return raw.subarray(0, end === -1 ? length : end).toString("utf8");
    };
    const size = Number.parseInt(field(124, 12).trim() || "0", 8);
    const type = field(156, 1) || "0";
    const body = Buffer.from(data.subarray(offset + 512, offset + 512 + size));
    offset += 512 + Math.ceil(size / 512) * 512;
    if (type === "L") {
      longName = body.toString("utf8").replace(/\0+$/, "");
      continue;
    }
    if (type === "x") {
      paxPath = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(body.toString("utf8"))?.[1];
      continue;
    }
    if (type === "g") continue;
    const prefix = field(257, 5) === "ustar" ? field(345, 155) : "";
    const name = paxPath ?? longName ?? (prefix ? `${prefix}/${field(0, 100)}` : field(0, 100));
    longName = undefined;
    paxPath = undefined;
    const clean = name.replace(/^(\.\/)+/, "").replace(/\/+$/, "");
    entries.push({ raw: name, name: clean, type, body });
  }
  return entries;
}

/** Every file under `dir`, as paths relative to it with forward slashes. */
function filesUnder(dir, prefix = "") {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const rel = `${prefix}${entry.name}`;
    if (entry.isDirectory()) return filesUnder(join(dir, entry.name), `${rel}/`);
    return entry.isFile() ? [rel] : [];
  });
}

describe("the Gemini CLI extension's manifest", () => {
  it("is OpsCrew's plugin at the Claude plugin's version by default", async () => {
    const manifest = await geminiManifest();
    assert.equal(manifest.name, claude.name);
    assert.match(manifest.name, /^[a-z0-9]+(-[a-z0-9]+)*$/);
    assert.equal(manifest.version, claude.version);
    assert.deepEqual(Object.keys(manifest.mcpServers), ["opscrew"]);
    assert.equal(manifest.mcpServers.opscrew.command, "npx");
    assert.deepEqual(manifest.mcpServers.opscrew.args, ["-y", `opscrew@${claude.version}`, "mcp"]);
  });

  it("pins the release it is built for, in its version and in the server it starts", async () => {
    const manifest = await geminiManifest({ version: RELEASE });
    assert.equal(manifest.version, RELEASE);
    assert.equal(manifest.mcpServers.opscrew.command, "npx");
    assert.deepEqual(manifest.mcpServers.opscrew.args, ["-y", `opscrew@${RELEASE}`, "mcp"]);
    assert.doesNotMatch(JSON.stringify(manifest), /opscrew@latest|opscrew@\^|opscrew@~/);
  });

  it("holds only the fields Gemini CLI reads, and none it refuses", async () => {
    const manifest = await geminiManifest({ version: RELEASE });
    const allowed = ["name", "version", "description", "mcpServers", "contextFileName", "settings"];
    for (const key of Object.keys(manifest)) {
      assert.ok(allowed.includes(key), `unexpected field \`${key}\` in gemini-extension.json`);
    }
    if (manifest.description !== undefined) assert.equal(typeof manifest.description, "string");
    // Gemini CLI doesn't support `trust` in an extension's server, and OpsCrew never asks for it.
    assert.equal(manifest.mcpServers.opscrew.trust, undefined);
    if (manifest.contextFileName !== undefined) {
      assert.match(manifest.contextFileName, /^[A-Za-z0-9._-]+\.md$/);
    }
  });

  it("refuses a version that isn't an exact release", async () => {
    for (const version of ["latest", "^0.2.14", "0.2", "v0.2.14", "", "0.2.14 && echo"]) {
      await assert.rejects(
        async () => geminiManifest({ version }),
        Error,
        `version ${JSON.stringify(version)} must be refused`,
      );
    }
  });
});

describe("the Gemini CLI extension's archive", () => {
  let work;
  let archive;
  let entries;

  before(async () => {
    work = mkdtempSync(join(tmpdir(), "opscrew-gemini-extension-"));
    archive = await buildGeminiExtension({ version: RELEASE, outDir: work });
    entries = readTarGz(archive);
  });

  after(() => {
    if (work) rmSync(work, { recursive: true, force: true });
  });

  it("is opscrew-gemini-extension.tar.gz in the folder named", () => {
    assert.equal(ARCHIVE_NAME, "opscrew-gemini-extension.tar.gz");
    assert.equal(resolve(archive), resolve(work, ARCHIVE_NAME));
    assert.ok(existsSync(archive));
  });

  it("holds only files and folders, at safe relative paths, each once", () => {
    const names = entries.map((entry) => entry.name).filter((name) => name !== "" && name !== ".");
    assert.equal(new Set(names).size, names.length, "an entry appears twice");
    for (const entry of entries) {
      assert.ok(["0", "5"].includes(entry.type), `${entry.raw}: type ${entry.type} is not a file`);
      assert.doesNotMatch(entry.raw, /^\/|^[A-Za-z]:|\\/, `${entry.raw}: not a relative path`);
      assert.ok(!entry.raw.split("/").includes(".."), `${entry.raw}: leaves the archive`);
    }
  });

  it("has gemini-extension.json at its root, the manifest for the release", async () => {
    const file = entries.find(
      (entry) => entry.type === "0" && entry.name === "gemini-extension.json",
    );
    assert.ok(file, "gemini-extension.json must sit at the archive's root, not in a folder");
    assert.deepEqual(
      JSON.parse(file.body.toString("utf8")),
      await geminiManifest({ version: RELEASE }),
    );
  });

  it("has skills/ at its root, byte for byte the plugin's skills", () => {
    const files = new Map(
      entries.filter((entry) => entry.type === "0").map((entry) => [entry.name, entry.body]),
    );
    const skills = filesUnder(join(root, "plugin", "skills"));
    for (const required of ["opscrew-deploy", "opscrew-scan", "opscrew-adapt"]) {
      assert.ok(skills.includes(`${required}/SKILL.md`), `plugin/skills/${required} is missing`);
    }
    for (const rel of skills) {
      const copy = files.get(`skills/${rel}`);
      assert.ok(copy, `skills/${rel} is missing from the archive`);
      assert.ok(
        copy.equals(readFileSync(join(root, "plugin", "skills", ...rel.split("/")))),
        `skills/${rel} differs from plugin/skills/${rel}`,
      );
    }
  });

  it("holds nothing else: no Claude or Codex files, no npm files", async () => {
    const manifest = await geminiManifest({ version: RELEASE });
    const expected = new Set([
      "gemini-extension.json",
      ...filesUnder(join(root, "plugin", "skills")).map((rel) => `skills/${rel}`),
      ...(manifest.contextFileName === undefined ? [] : [manifest.contextFileName]),
    ]);
    const files = entries.filter((entry) => entry.type === "0").map((entry) => entry.name);
    assert.deepEqual(new Set(files), expected);
    for (const entry of entries.filter((e) => e.type === "5")) {
      const { name } = entry;
      assert.ok(
        name === "" || name === "." || name === "skills" || name.startsWith("skills/"),
        `unexpected folder ${entry.raw}`,
      );
    }
  });
});

describe("node scripts/gemini-extension.mjs", () => {
  let work;

  before(() => {
    work = mkdtempSync(join(tmpdir(), "opscrew-gemini-cli-"));
  });

  after(() => {
    if (work) rmSync(work, { recursive: true, force: true });
  });

  it("builds the archive for --version into --out", () => {
    const out = join(work, "ok");
    const run = spawnSync(process.execPath, [script, "--version", RELEASE, "--out", out], {
      cwd: root,
      encoding: "utf8",
    });
    assert.equal(run.status, 0, run.stderr);
    const manifest = readTarGz(join(out, ARCHIVE_NAME)).find(
      (entry) => entry.name === "gemini-extension.json",
    );
    assert.equal(JSON.parse(manifest.body.toString("utf8")).version, RELEASE);
  });

  it("exits 1 with a message, and writes nothing, for a version that isn't a release", () => {
    const out = join(work, "bad");
    const run = spawnSync(process.execPath, [script, "--version", "latest", "--out", out], {
      cwd: root,
      encoding: "utf8",
    });
    assert.equal(run.status, 1);
    assert.notEqual(run.stderr.trim(), "");
    assert.ok(!existsSync(join(out, ARCHIVE_NAME)));
  });
});

describe("the checks and the release", () => {
  it("plugin/validate.mjs also checks the Gemini CLI extension", () => {
    const run = spawnSync(process.execPath, [join(root, "plugin", "validate.mjs")], {
      cwd: root,
      encoding: "utf8",
    });
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /Gemini CLI/);
  });

  it("release.yml builds the archive for the tag and keeps it as an artifact", () => {
    const workflow = readFileSync(
      join(root, ".github", "workflows", "release.yml"),
      "utf8",
    ).replace(/\r\n/g, "\n");
    assert.match(workflow, /node scripts\/gemini-extension\.mjs[^\n]*--version/);
    const steps = workflow.split(/\n\s+- (?=uses:|run:|name:)/);
    const upload = steps.find(
      (step) => step.includes("actions/upload-artifact@") && step.includes(ARCHIVE_NAME),
    );
    assert.ok(upload, `an upload-artifact step must keep ${ARCHIVE_NAME}`);
    assert.match(upload, /if-no-files-found: error/);
    for (const [, action] of workflow.matchAll(/uses: ([^\s#]+)/g)) {
      assert.match(action, /@[0-9a-f]{40}$/, `${action} must be pinned by its commit SHA`);
    }
  });

  it("docs/releasing.md step 5 attaches the archive to the GitHub release", () => {
    const guide = readFileSync(join(root, "docs", "releasing.md"), "utf8").replace(/\r\n/g, "\n");
    const step5 = /\n## 5\.[^\n]*\n([\s\S]*?)(?=\n## )/.exec(guide)?.[1] ?? "";
    assert.ok(step5.includes(ARCHIVE_NAME), `step 5 must name ${ARCHIVE_NAME}`);
    assert.match(step5, /gh (release create|release upload|run download)/);
  });
});
