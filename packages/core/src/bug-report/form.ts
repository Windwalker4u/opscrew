import { readdir, stat } from "node:fs/promises";
import { homedir as osHomedir } from "node:os";
import path from "node:path";
import { z } from "zod";
import { readTextIfExists } from "../paths";
import { Redactor } from "../redact";
import { sha256Hex } from "../values";

/** Public repository and form constants matching `.github/ISSUE_TEMPLATE/bug-report.yml`. */
export const BUG_REPORT_REPO = "opscrew-hub/opscrew";
export const BUG_REPORT_REPO_URL = `https://github.com/${BUG_REPORT_REPO}`;
export const BUG_REPORT_LABEL = "bug";
export const BUG_REPORT_TEMPLATE = "bug-report.yml";
export const BUG_REPORT_FORM_BASE_URL = `${BUG_REPORT_REPO_URL}/issues/new?template=${BUG_REPORT_TEMPLATE}`;
export const BUG_REPORT_TITLE_PREFIX = "[Bug] ";
export const MAX_REDACTED_OUTPUT_CHARS = 4_000;
/** Conservative limit above which prefilled GitHub issue URLs can be rejected or truncated by browsers/proxies. */
export const MAX_FORM_URL_LENGTH = 7_500;

/** Ordered required fields from `.github/ISSUE_TEMPLATE/bug-report.yml`. */
export const BUG_REPORT_FORM_FIELDS = [
  { key: "opscrewVersion", id: "opscrew-version", label: "OpsCrew version", codeBlock: false },
  { key: "commandOrTool", id: "command-or-tool", label: "Command or tool", codeBlock: false },
  { key: "harness", id: "harness", label: "Harness", codeBlock: false },
  { key: "environment", id: "environment", label: "Environment", codeBlock: false },
  { key: "expected", id: "expected", label: "Expected behavior", codeBlock: false },
  { key: "actual", id: "actual", label: "Actual behavior", codeBlock: false },
  { key: "reproduction", id: "reproduction", label: "Steps to reproduce", codeBlock: false },
  {
    key: "redactedOutput",
    id: "redacted-output",
    label: "Redacted error or output",
    codeBlock: true,
  },
] as const;

const requiredText = (label: string) =>
  z.string().trim().min(1, `${label} is required by .github/ISSUE_TEMPLATE/bug-report.yml.`);

export const BugReportDraftSchema = z.object({
  title: requiredText("Issue title"),
  opscrewVersion: requiredText("OpsCrew version"),
  commandOrTool: requiredText("Command or tool"),
  harness: requiredText("Harness"),
  environment: requiredText("Environment"),
  expected: requiredText("Expected behavior"),
  actual: requiredText("Actual behavior"),
  reproduction: requiredText("Steps to reproduce"),
  redactedOutput: requiredText("Redacted error or output"),
});

export type BugReportDraft = z.infer<typeof BugReportDraftSchema>;

export interface PreparedBugReport {
  draft: BugReportDraft;
  title: string;
  body: string;
  destination: string;
  repo: string;
  label: string;
  formUrl: string;
  formUrlTooLong: boolean;
  hadRedactions: boolean;
  outputTruncated: boolean;
}

export interface RedactBugReportOptions {
  /** Additional known-sensitive literals (private repo names, hosts, emails, paths) to mask. */
  privateValues?: readonly string[];
  /** Custom redactor instance (defaults to a fresh OpsCrew `Redactor`). */
  redactor?: Redactor;
}

export interface PersonalRedactionContext {
  cwd?: string;
  homedir?: string;
}

export interface CollectedPersonalRedactions {
  /** Absolute paths (home directory, repository root, working directory) masked as literals/names. */
  paths: string[];
  /** Private identifiers (git remote owner/repo, `.opscrew/server.json` addresses) masked as names/literals. */
  names: string[];
}

function normalizeTitle(title: string): string {
  const trimmed = title.trim();
  return trimmed.startsWith(BUG_REPORT_TITLE_PREFIX)
    ? trimmed
    : `${BUG_REPORT_TITLE_PREFIX}${trimmed}`;
}

function fenceTextBlock(content: string): string {
  const matches = content.match(/`{3,}/g);
  const longest = matches ? Math.max(...matches.map((m) => m.length)) : 0;
  const fence = "`".repeat(Math.max(3, longest + 1));
  return `${fence}text\n${content}\n${fence}`;
}

/**
 * Computes the exact SHA-256 approval hash binding a user's review to one posting account and the
 * exact redacted title and body: `sha256(account + "\n" + title + "\n" + body)`.
 */
export function computeReviewHash(account: string, title: string, body: string): string {
  return sha256Hex(`${account.trim().toLowerCase()}\n${title}\n${body}`);
}

async function findGitRootAndConfig(
  startDir: string,
): Promise<{ repoRoot: string; gitConfig?: string }> {
  let current = path.resolve(startDir);
  while (true) {
    const dotGit = path.join(current, ".git");
    try {
      const info = await stat(dotGit);
      if (info.isDirectory()) {
        return { repoRoot: current, gitConfig: path.join(dotGit, "config") };
      }
      if (info.isFile()) {
        const pointer = await readTextIfExists(dotGit);
        const match = /^gitdir:\s*(.+)$/m.exec(pointer ?? "");
        if (match?.[1]) {
          const gitDir = path.resolve(current, match[1].trim());
          const commonDirRaw = await readTextIfExists(path.join(gitDir, "commondir"));
          const configDir = commonDirRaw?.trim()
            ? path.resolve(gitDir, commonDirRaw.trim())
            : gitDir;
          return { repoRoot: current, gitConfig: path.join(configDir, "config") };
        }
        return { repoRoot: current };
      }
    } catch {
      // keep walking up
    }
    const parent = path.dirname(current);
    if (parent === current) return { repoRoot: path.resolve(startDir) };
    current = parent;
  }
}

function parseRemoteOwnerAndRepo(url: string): { owner: string; repo: string } | undefined {
  const trimmed = url.trim();
  // Match SCP-like (`git@host:owner/repo.git`) or URL (`https://host/owner/repo.git`, `ssh://...`)
  const scp = /^[^@\s/]+@[^:\s/]+:([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i.exec(trimmed);
  if (scp?.[1] && scp[2]) return { owner: scp[1], repo: scp[2] };
  try {
    const parsed = new URL(trimmed);
    const segments = parsed.pathname.replace(/^\/+|\/+$/g, "").split("/");
    if (segments.length >= 2) {
      const owner = segments.at(-2);
      const repo = segments.at(-1)?.replace(/\.git$/i, "");
      if (owner && repo) return { owner, repo };
    }
  } catch {
    // not a URL
  }
  return undefined;
}

const SERVER_ADDRESS_KEYS = new Set(["host", "ipv4", "ipv6", "publicIpv4", "publicIpv6", "url"]);

function pushAddressValue(out: Set<string>, key: string, val: unknown): void {
  if (typeof val !== "string") return;
  const trimmed = val.trim();
  if (trimmed.length < 3) return;
  out.add(trimmed);
  if (key === "url" || /^https?:\/\//i.test(trimmed)) {
    try {
      const hostname = new URL(trimmed).hostname;
      if (hostname.length >= 3) out.add(hostname);
      const unwrapped =
        hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
      if (unwrapped.length >= 3) out.add(unwrapped);
    } catch {
      // ignore invalid URL
    }
  }
}

function pushCidrOrAddress(out: Set<string>, val: unknown): void {
  if (typeof val !== "string") return;
  const trimmed = val.trim();
  if (trimmed.length < 3) return;
  out.add(trimmed);
  const slash = trimmed.indexOf("/");
  if (slash > 0) {
    const base = trimmed.slice(0, slash).trim();
    if (base.length >= 3) out.add(base);
  }
}

function walkServerJson(value: unknown, out: Set<string>, seen: Set<object>): void {
  if (!value || typeof value !== "object") return;
  if (seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) walkServerJson(item, out, seen);
    return;
  }
  for (const [key, nested] of Object.entries(value)) {
    if (SERVER_ADDRESS_KEYS.has(key)) {
      pushAddressValue(out, key, nested);
    } else if (key === "sshFrom") {
      if (Array.isArray(nested)) {
        for (const entry of nested) pushCidrOrAddress(out, entry);
      } else {
        pushCidrOrAddress(out, nested);
      }
    }
    if (nested && typeof nested === "object") {
      walkServerJson(nested, out, seen);
    }
  }
}

function extractServerJsonAddresses(raw: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  const out = new Set<string>();
  walkServerJson(parsed, out, new Set());
  return [...out];
}

async function findServerJsonFiles(dir: string, visitedDirs: Set<string>): Promise<string[]> {
  const resolved = path.resolve(dir);
  if (visitedDirs.has(resolved)) return [];
  visitedDirs.add(resolved);
  const entries = await readdir(resolved, { withFileTypes: true }).catch(() => []);
  const found: string[] = [];
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const fullPath = path.join(resolved, entry.name);
    if (entry.isDirectory()) {
      found.push(...(await findServerJsonFiles(fullPath, visitedDirs)));
    } else if (entry.isFile() && entry.name === "server.json") {
      found.push(fullPath);
    }
  }
  return found;
}

function addPathVariants(target: Set<string>, dirPath: string): void {
  const resolved = path.resolve(dirPath);
  const fsRoot = path.parse(resolved).root;
  if (!resolved || resolved === fsRoot) return;
  const trimmed = resolved.replace(/[\\/]+$/, "");
  if (trimmed.length < 3) return;
  target.add(trimmed);
  const posix = trimmed.replaceAll("\\", "/");
  if (posix !== trimmed) target.add(posix);
}

/**
 * Automatically collects local personal details that should never leak into public bug reports or
 * duplicate-issue searches, without requiring the user to pass `--private`:
 * - the user's home directory and the repository root / working directory paths;
 * - git remote owner and repository names from `.git/config` (excluding `opscrew-hub/opscrew`);
 * - own-server and Portainer addresses from `.opscrew/server.json` when present.
 */
export async function collectBugReportPersonalRedactions(
  context: PersonalRedactionContext = {},
): Promise<CollectedPersonalRedactions> {
  const pathSet = new Set<string>();
  const nameSet = new Set<string>();

  const home = context.homedir ?? osHomedir();
  if (home) addPathVariants(pathSet, home);

  if (context.cwd) {
    const absCwd = path.resolve(context.cwd);
    addPathVariants(pathSet, absCwd);
    const { repoRoot, gitConfig } = await findGitRootAndConfig(absCwd);
    addPathVariants(pathSet, repoRoot);

    if (gitConfig) {
      const configText = await readTextIfExists(gitConfig);
      if (configText) {
        for (const match of configText.matchAll(/^\s*url\s*=\s*(.+)$/gm)) {
          const url = match[1]?.trim();
          if (!url) continue;
          const remote = parseRemoteOwnerAndRepo(url);
          if (!remote) continue;
          // Do not mask OpsCrew's own public repository name when run inside a checkout of OpsCrew.
          if (
            remote.owner.toLowerCase() === "opscrew-hub" &&
            remote.repo.toLowerCase() === "opscrew"
          ) {
            continue;
          }
          nameSet.add(`${remote.owner}/${remote.repo}`);
          if (remote.owner.length >= 3) nameSet.add(remote.owner);
          if (remote.repo.length >= 3) nameSet.add(remote.repo);
        }
      }
    }

    const opscrewDirs = new Set([path.join(repoRoot, ".opscrew"), path.join(absCwd, ".opscrew")]);
    const visitedDirs = new Set<string>();
    const serverJsonFiles = new Set<string>();
    for (const opscrewDir of opscrewDirs) {
      for (const file of await findServerJsonFiles(opscrewDir, visitedDirs)) {
        serverJsonFiles.add(file);
      }
    }
    for (const candidate of serverJsonFiles) {
      const raw = await readTextIfExists(candidate);
      if (!raw) continue;
      for (const addr of extractServerJsonAddresses(raw)) {
        nameSet.add(addr);
      }
    }
  }

  return {
    paths: [...pathSet],
    names: [...nameSet],
  };
}

/** Registers automatic personal details and caller-supplied `--private` strings on `redactor`. */
export function registerBugReportPrivateValues(
  redactor: Redactor,
  privateValues: readonly string[] = [],
  personal?: CollectedPersonalRedactions,
): void {
  for (const dirPath of personal?.paths ?? []) {
    const trimmed = dirPath.trim();
    if (trimmed.length < 3) continue;
    redactor.addLiteral(trimmed, "path");
    redactor.addName(trimmed, "path");
  }
  for (const name of personal?.names ?? []) {
    const trimmed = name.trim();
    if (trimmed.length < 3) continue;
    redactor.addLiteral(trimmed, "private");
    redactor.addName(trimmed, "private");
  }
  for (const value of privateValues) {
    const trimmed = value.trim();
    if (trimmed.length < 3) continue;
    redactor.addLiteral(trimmed, "private");
    redactor.addName(trimmed, "private");
  }
}

/** Redacts a duplicate-issue search query so secrets and personal details never go to GitHub. */
export function redactBugReportQuery(
  query: string,
  options: RedactBugReportOptions & { personal?: CollectedPersonalRedactions } = {},
): string {
  const redactor = options.redactor ?? new Redactor();
  registerBugReportPrivateValues(redactor, options.privateValues, options.personal);
  return redactor.redact(query).trim();
}

/**
 * Validates a bug report draft against `.github/ISSUE_TEMPLATE/bug-report.yml`, scrubs secrets and
 * private literals from every field, caps the output excerpt, and renders both the Markdown issue
 * body and the prefilled GitHub bug-form URL fallback.
 */
export function prepareBugReport(
  input: BugReportDraft,
  options: RedactBugReportOptions & { personal?: CollectedPersonalRedactions } = {},
): PreparedBugReport {
  const parsed = BugReportDraftSchema.parse(input);
  const redactor = options.redactor ?? new Redactor();
  registerBugReportPrivateValues(redactor, options.privateValues, options.personal);

  let hadRedactions = false;
  const scrub = (value: string): string => {
    const redacted = redactor.redact(value);
    if (redacted !== value) hadRedactions = true;
    return redacted;
  };

  let redactedOutput = scrub(parsed.redactedOutput);
  let outputTruncated = false;
  if (redactedOutput.length > MAX_REDACTED_OUTPUT_CHARS) {
    redactedOutput = `${redactedOutput.slice(0, MAX_REDACTED_OUTPUT_CHARS)}\n...[excerpt truncated]`;
    outputTruncated = true;
  }

  const draft: BugReportDraft = {
    title: normalizeTitle(scrub(parsed.title)),
    opscrewVersion: scrub(parsed.opscrewVersion),
    commandOrTool: scrub(parsed.commandOrTool),
    harness: scrub(parsed.harness),
    environment: scrub(parsed.environment),
    expected: scrub(parsed.expected),
    actual: scrub(parsed.actual),
    reproduction: scrub(parsed.reproduction),
    redactedOutput,
  };

  const sections = BUG_REPORT_FORM_FIELDS.map(({ key, label, codeBlock }) => {
    const value = draft[key];
    return `### ${label}\n\n${codeBlock ? fenceTextBlock(value) : value}`;
  });
  const body = `${sections.join("\n\n")}\n`;

  const params = new URLSearchParams();
  params.set("template", BUG_REPORT_TEMPLATE);
  params.set("title", draft.title);
  for (const { key, id } of BUG_REPORT_FORM_FIELDS) {
    params.set(id, draft[key]);
  }
  const formUrl = `${BUG_REPORT_REPO_URL}/issues/new?${params.toString()}`;
  const formUrlTooLong = formUrl.length > MAX_FORM_URL_LENGTH;

  return {
    draft,
    title: draft.title,
    body,
    destination: BUG_REPORT_REPO_URL,
    repo: BUG_REPORT_REPO,
    label: BUG_REPORT_LABEL,
    formUrl,
    formUrlTooLong,
    hadRedactions,
    outputTruncated,
  };
}

export interface ApprovalSummaryInput {
  prepared: PreparedBugReport;
  account: string;
  reusedSavedAccount?: boolean;
  loginCommand?: string;
}

/** Formats the exact user-review summary shown before asking for publication approval. */
export function formatBugReportApproval(input: ApprovalSummaryInput): string {
  const { prepared, account, reusedSavedAccount = false } = input;
  const loginCommand = input.loginCommand ?? "gh auth login --hostname github.com";
  const accountNote = reusedSavedAccount ? " (remembered from previous report)" : "";
  const reviewHash = computeReviewHash(account, prepared.title, prepared.body);
  return [
    `Public destination: ${prepared.destination} (label: ${prepared.label})`,
    `Posting GitHub.com account: @${account}${accountNote}`,
    `Review hash: ${reviewHash}`,
    "Account options: Approve and publish | Change account | Sign in to another GitHub account (`" +
      loginCommand +
      "`) | Decline (do not publish)",
    "",
    `Title: ${prepared.title}`,
    "",
    prepared.body.trimEnd(),
  ].join("\n");
}
