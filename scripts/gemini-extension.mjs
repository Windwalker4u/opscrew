#!/usr/bin/env node
// Builds OpsCrew's Gemini CLI extension as a release archive (052 plan decision 7):
// `opscrew-gemini-extension.tar.gz`, whose root holds a generated `gemini-extension.json` and a copy
// of `plugin/skills/`. Gemini CLI wants the manifest at the root of a repository or of a release
// archive, and this repository is a monorepo, so the extension ships as the GitHub release's asset.
//
// The manifest pins the MCP server to the release (`npx -y opscrew@<version> mcp`). The Release
// workflow passes the tag's version, since it runs before the plugins' versions are raised (step 6
// of docs/releasing.md); without `--version`, the Claude plugin's version is used, which is what
// `node plugin/validate.mjs` checks.
//
// The archive is written with Node's built-ins only (a plain ustar stream, gzipped). The tar stream
// is the same for the same inputs (names sorted, mtime, modes and owners fixed). The gzip bytes come
// from the running Node's zlib, so a different Node, zlib or platform build can compress the same
// tar stream differently. Compare two archives by what they hold, not by checksum.
//
// Usage: node scripts/gemini-extension.mjs [--version <x.y.z>] [--out <folder, default dist/>]

import { mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { gzipSync } from "node:zlib";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const pluginDir = join(root, "plugin");

/** The release asset's file name. */
export const ARCHIVE_NAME = "opscrew-gemini-extension.tar.gz";

/** An exact npm release: x.y.z with an optional pre-release, no range, tag or leading `v`. */
const RELEASE_VERSION =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$/;

function readJson(file) {
  return JSON.parse(readFileSync(file, "utf8"));
}

/**
 * The extension's `gemini-extension.json` for `version`, or for the Claude plugin's version when
 * none is given. Throws when the version isn't an exact release.
 */
export async function geminiManifest({ version } = {}) {
  const claude = readJson(join(pluginDir, ".claude-plugin", "plugin.json"));
  const release = version ?? claude.version;
  if (typeof release !== "string" || !RELEASE_VERSION.test(release)) {
    throw new Error(
      `${JSON.stringify(release)} is not an exact release version: give x.y.z (for example 0.2.14), without a leading v, a range or a tag.`,
    );
  }
  return {
    name: claude.name,
    version: release,
    description: claude.description,
    mcpServers: {
      opscrew: { command: "npx", args: ["-y", `opscrew@${release}`, "mcp"] },
    },
  };
}

/** The files and folders under `dir`, sorted, as archive paths below `prefix`. */
function collect(dir, prefix) {
  const entries = [];
  // Sorted by code unit, not locale, so every OS writes the same tar stream. Names in a folder differ.
  const children = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
    a.name < b.name ? -1 : 1,
  );
  for (const child of children) {
    const path = `${prefix}/${child.name}`;
    const full = join(dir, child.name);
    if (child.isDirectory()) {
      entries.push({ path, type: "5" }, ...collect(full, path));
    } else if (child.isFile()) {
      entries.push({ path, type: "0", body: readFileSync(full) });
    } else {
      throw new Error(
        `plugin/${path} is neither a file nor a folder; the archive holds only those.`,
      );
    }
  }
  return entries;
}

/**
 * ustar's `prefix` and `name` for `path`: up to 155 bytes of folders, then up to 100 bytes of the
 * rest (with a folder's trailing slash).
 */
function splitPath(path, suffix) {
  if (Buffer.byteLength(path + suffix) <= 100) return ["", path + suffix];
  const cut = path.lastIndexOf("/", 155);
  const prefix = path.slice(0, Math.max(cut, 0));
  const base = path.slice(cut + 1) + suffix;
  if (cut <= 0 || Buffer.byteLength(prefix) > 155 || Buffer.byteLength(base) > 100) {
    throw new Error(`${path}: too long a path for the archive`);
  }
  return [prefix, base];
}

/** The 512-byte ustar header of one entry. */
function tarHeader(path, type, size) {
  const [prefix, base] = splitPath(path, type === "5" ? "/" : "");
  const header = Buffer.alloc(512);
  const octal = (value, length) => `${value.toString(8).padStart(length - 1, "0")}\0`;
  header.write(base, 0, 100, "utf8");
  header.write(octal(type === "5" ? 0o755 : 0o644, 8), 100, 8, "ascii");
  header.write(octal(0, 8), 108, 8, "ascii"); // uid
  header.write(octal(0, 8), 116, 8, "ascii"); // gid
  header.write(octal(size, 12), 124, 12, "ascii");
  header.write(octal(0, 12), 136, 12, "ascii"); // mtime: fixed, not the build's time
  header.write(" ".repeat(8), 148, 8, "ascii"); // checksum, counted as spaces
  header.write(type, 156, 1, "ascii");
  header.write("ustar\0", 257, 6, "ascii");
  header.write("00", 263, 2, "ascii");
  header.write(octal(0, 8), 329, 8, "ascii"); // devmajor
  header.write(octal(0, 8), 337, 8, "ascii"); // devminor
  header.write(prefix, 345, 155, "utf8");
  const checksum = header.reduce((sum, byte) => sum + byte, 0);
  header.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
  return header;
}

/** A gzipped ustar archive of `entries`, ending with the two zero blocks. */
function tarGz(entries) {
  const blocks = [];
  for (const { path, type, body } of entries) {
    const size = type === "0" ? body.length : 0;
    blocks.push(tarHeader(path, type, size));
    if (size > 0) {
      blocks.push(body, Buffer.alloc((512 - (size % 512)) % 512));
    }
  }
  blocks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(blocks), { level: 9 });
}

/**
 * Writes `opscrew-gemini-extension.tar.gz` for `version` (the Claude plugin's when none is given)
 * into `outDir` and returns its path. Nothing is written when the version isn't an exact release.
 */
export async function buildGeminiExtension({ version, outDir = join(root, "dist") } = {}) {
  const manifest = await geminiManifest({ version });
  const entries = [
    {
      path: "gemini-extension.json",
      type: "0",
      body: Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, "utf8"),
    },
    { path: "skills", type: "5" },
    ...collect(join(pluginDir, "skills"), "skills"),
  ];
  const archive = tarGz(entries);
  mkdirSync(outDir, { recursive: true });
  const file = resolve(outDir, ARCHIVE_NAME);
  writeFileSync(file, archive);
  return file;
}

function isMain() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) {
  try {
    const { values } = parseArgs({
      options: { version: { type: "string" }, out: { type: "string" } },
      strict: true,
      allowPositionals: false,
    });
    const { version } = await geminiManifest({ version: values.version });
    const file = await buildGeminiExtension({
      version,
      outDir: values.out === undefined ? undefined : resolve(values.out),
    });
    console.log(`Gemini CLI extension for opscrew ${version}: ${file}`);
  } catch (error) {
    console.error(`error: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
