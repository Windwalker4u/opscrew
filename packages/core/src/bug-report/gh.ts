import type { CommandRunner } from "@opscrew/contracts";
import { NodeCommandRunner } from "../exec";
import {
  BUG_REPORT_LABEL,
  BUG_REPORT_REPO,
  type BugReportDraft,
  type PreparedBugReport,
  prepareBugReport,
  type RedactBugReportOptions,
} from "./form";
import {
  GITHUB_USERNAME_PATTERN,
  readSavedBugReportAccount,
  saveBugReportAccount,
  type UserSettingsOptions,
} from "./settings";

export const GH_LOGIN_COMMAND = "gh auth login --hostname github.com";

export interface GitHubAccountInfo {
  username: string;
  active: boolean;
  tokenSource?: string;
}

export type GitHubCliProbe =
  | { status: "missing"; reason: string }
  | { status: "blocked"; reason: string }
  | { status: "signed-out"; loginCommand: string; reason: string }
  | {
      status: "ready";
      accounts: readonly GitHubAccountInfo[];
      activeAccount?: string;
      envTokenOverride: boolean;
      envTokenVar?: "GH_TOKEN" | "GITHUB_TOKEN";
    };

export type PostingAccountDecision =
  | { action: "skip-offer"; status: "missing" | "blocked"; reason: string }
  | {
      action: "offer-login";
      loginCommand: string;
      keepDraft: true;
      savedAccountUnavailable: boolean;
      unavailableAccount?: string;
      reason: string;
    }
  | {
      action: "reuse-saved";
      account: string;
      accounts: readonly GitHubAccountInfo[];
      canChangeAccount: true;
      loginCommand: string;
      envTokenOverride: boolean;
      envTokenVar?: "GH_TOKEN" | "GITHUB_TOKEN";
    }
  | {
      action: "preselect-single";
      account: string;
      accounts: readonly GitHubAccountInfo[];
      canChangeAccount: true;
      loginCommand: string;
      envTokenOverride: boolean;
      envTokenVar?: "GH_TOKEN" | "GITHUB_TOKEN";
    }
  | {
      action: "choose-or-login";
      reason: "first-use-multiple" | "saved-account-unavailable";
      unavailableAccount?: string;
      accounts: readonly GitHubAccountInfo[];
      keepDraft: true;
      loginCommand: string;
      envTokenOverride: boolean;
      envTokenVar?: "GH_TOKEN" | "GITHUB_TOKEN";
    };

export interface BugReportRunnerDeps {
  runner?: CommandRunner;
  env?: Record<string, string | undefined>;
  homedir?: string;
  cwd?: string;
}

export interface DuplicateIssueMatch {
  number: number;
  title: string;
  url: string;
  state: string;
}

export type EffectiveIdentityResult =
  | { ok: true; username: string }
  | {
      ok: false;
      expectedUsername: string;
      effectiveUsername?: string;
      envTokenOverride: boolean;
      envTokenVar?: "GH_TOKEN" | "GITHUB_TOKEN";
      reason: string;
    };

export type PublishBugReportResult =
  | {
      outcome: "declined";
      reason: string;
    }
  | {
      outcome: "identity-mismatch";
      expectedUsername: string;
      effectiveUsername?: string;
      envTokenOverride: boolean;
      envTokenVar?: "GH_TOKEN" | "GITHUB_TOKEN";
      reason: string;
      keepDraft: true;
    }
  | {
      outcome: "manual-form-fallback";
      account: string;
      title: string;
      body: string;
      formUrl: string;
      reason: string;
    }
  | {
      outcome: "published";
      account: string;
      url: string;
      title: string;
      body: string;
      settingsFile: string;
    };

function envTokenInfo(env: Record<string, string | undefined>): {
  envTokenOverride: boolean;
  envTokenVar?: "GH_TOKEN" | "GITHUB_TOKEN";
} {
  if (env.GH_TOKEN && env.GH_TOKEN.trim().length > 0) {
    return { envTokenOverride: true, envTokenVar: "GH_TOKEN" };
  }
  if (env.GITHUB_TOKEN && env.GITHUB_TOKEN.trim().length > 0) {
    return { envTokenOverride: true, envTokenVar: "GITHUB_TOKEN" };
  }
  return { envTokenOverride: false };
}

function classifySpawnFailure(err: unknown): "missing" | "blocked" {
  const code =
    (err as { code?: string; cause?: { code?: string } } | undefined)?.cause?.code ??
    (err as { code?: string } | undefined)?.code;
  const msg = err instanceof Error ? err.message : String(err);
  if (
    code === "EACCES" ||
    code === "EPERM" ||
    /permission denied|blocked|not allowed|EACCES|EPERM/i.test(msg)
  ) {
    return "blocked";
  }
  return "missing";
}

function dedupeAccounts(accounts: readonly GitHubAccountInfo[]): GitHubAccountInfo[] {
  const byLower = new Map<string, GitHubAccountInfo>();
  for (const acc of accounts) {
    const clean = acc.username.trim();
    if (!GITHUB_USERNAME_PATTERN.test(clean)) continue;
    const key = clean.toLowerCase();
    const existing = byLower.get(key);
    if (!existing || (acc.active && !existing.active)) {
      byLower.set(key, {
        username: clean,
        active: acc.active,
        ...(acc.tokenSource ? { tokenSource: acc.tokenSource } : {}),
      });
    }
  }
  return [...byLower.values()];
}

/** Parses `gh auth status --hostname github.com --json hosts` output without reading tokens. */
export function parseGhAuthStatusJson(stdout: string): GitHubAccountInfo[] | undefined {
  try {
    const parsed = JSON.parse(stdout) as {
      hosts?: Record<
        string,
        Array<{
          login?: string;
          active?: boolean;
          state?: string;
          tokenSource?: string;
        }>
      >;
    };
    const entries = parsed.hosts?.["github.com"];
    if (!Array.isArray(entries)) return undefined;
    const accounts: GitHubAccountInfo[] = [];
    for (const entry of entries) {
      if (typeof entry.login !== "string") continue;
      if (entry.state !== undefined && entry.state !== "success") continue;
      accounts.push({
        username: entry.login,
        active: entry.active === true,
        ...(typeof entry.tokenSource === "string" ? { tokenSource: entry.tokenSource } : {}),
      });
    }
    return dedupeAccounts(accounts);
  } catch {
    return undefined;
  }
}

/** Parses plain-text `gh auth status --hostname github.com` output (for older `gh` without `--json`). */
export function parseGhAuthStatusText(output: string): GitHubAccountInfo[] {
  const accounts: GitHubAccountInfo[] = [];
  const lines = output.split(/\r?\n/);
  let current: GitHubAccountInfo | undefined;
  for (const line of lines) {
    const loggedIn = /Logged in to github\.com account ([A-Za-z0-9-]+)\b/i.exec(line);
    if (loggedIn?.[1]) {
      current = { username: loggedIn[1], active: false };
      accounts.push(current);
      const tokenSrc = /\(([^)]+)\)/.exec(line)?.[1];
      if (tokenSrc) current.tokenSource = tokenSrc;
      continue;
    }
    if (current && /Active account:\s*true\b/i.test(line)) {
      current.active = true;
    }
  }
  if (accounts.length === 1 && accounts[0] && !accounts[0].active) {
    accounts[0].active = true;
  }
  return dedupeAccounts(accounts);
}

/** Checks whether `gh` is installed, runnable, and signed in to `github.com` (never exposes tokens). */
export async function probeGitHubCli(deps: BugReportRunnerDeps = {}): Promise<GitHubCliProbe> {
  const runner = deps.runner ?? new NodeCommandRunner();
  const env = deps.env ?? process.env;
  const runOpts = { ...(deps.cwd ? { cwd: deps.cwd } : {}), env, timeoutMs: 15_000 };

  try {
    const version = await runner.run("gh", ["--version"], runOpts);
    if (version.exitCode !== 0) {
      const combined = `${version.stdout}\n${version.stderr}`.trim();
      const blocked = /permission denied|blocked|not allowed|EACCES|EPERM/i.test(combined);
      return blocked
        ? { status: "blocked", reason: "GitHub CLI (`gh`) cannot run under current permissions." }
        : { status: "missing", reason: "GitHub CLI (`gh`) is not available." };
    }
  } catch (err) {
    const status = classifySpawnFailure(err);
    return {
      status,
      reason:
        status === "blocked"
          ? "GitHub CLI (`gh`) is blocked under current permissions."
          : "GitHub CLI (`gh`) is not installed or not on PATH.",
    };
  }

  let accounts: GitHubAccountInfo[] | undefined;
  try {
    const jsonStatus = await runner.run(
      "gh",
      ["auth", "status", "--hostname", "github.com", "--json", "hosts"],
      runOpts,
    );
    accounts = parseGhAuthStatusJson(jsonStatus.stdout);
    if (accounts === undefined) {
      // Fallback for older `gh` versions without `--json hosts` support.
      const textStatus = await runner.run(
        "gh",
        ["auth", "status", "--hostname", "github.com"],
        runOpts,
      );
      accounts = parseGhAuthStatusText(`${textStatus.stdout}\n${textStatus.stderr}`);
    }
  } catch (err) {
    const status = classifySpawnFailure(err);
    return {
      status,
      reason:
        status === "blocked"
          ? "GitHub CLI (`gh auth status`) is blocked under current permissions."
          : "Could not inspect GitHub CLI authentication status.",
    };
  }

  if (accounts.length === 0) {
    return {
      status: "signed-out",
      loginCommand: GH_LOGIN_COMMAND,
      reason: "GitHub CLI is installed but not signed in to github.com.",
    };
  }

  const activeAccount = accounts.find((a) => a.active)?.username ?? accounts[0]?.username;
  return {
    status: "ready",
    accounts,
    ...(activeAccount ? { activeAccount } : {}),
    ...envTokenInfo(env),
  };
}

/**
 * Applies the posting-account policy:
 * - missing/blocked `gh` -> skip public publishing offer;
 * - signed-out `gh` -> offer `gh auth login --hostname github.com` and keep draft;
 * - saved username still available -> reuse without a separate account-selection question;
 * - saved username unavailable/signed out -> keep draft and ask user to choose or sign in (never silently switch);
 * - first use with 1 account -> preselect and show it;
 * - first use with multiple accounts -> ask user to choose or sign in to another.
 */
export function resolvePostingAccount(
  probe: GitHubCliProbe,
  savedUsername?: string,
): PostingAccountDecision {
  if (probe.status === "missing" || probe.status === "blocked") {
    return { action: "skip-offer", status: probe.status, reason: probe.reason };
  }
  if (probe.status === "signed-out") {
    return {
      action: "offer-login",
      loginCommand: probe.loginCommand,
      keepDraft: true,
      savedAccountUnavailable: savedUsername !== undefined,
      ...(savedUsername !== undefined ? { unavailableAccount: savedUsername } : {}),
      reason:
        savedUsername !== undefined
          ? `Remembered GitHub.com account @${savedUsername} is signed out. Sign in with \`${probe.loginCommand}\` to keep and publish this draft.`
          : probe.reason,
    };
  }

  const envMeta = {
    envTokenOverride: probe.envTokenOverride,
    ...(probe.envTokenVar ? { envTokenVar: probe.envTokenVar } : {}),
  };

  if (savedUsername !== undefined) {
    const match = probe.accounts.find(
      (a) => a.username.toLowerCase() === savedUsername.toLowerCase(),
    );
    if (match) {
      return {
        action: "reuse-saved",
        account: match.username,
        accounts: probe.accounts,
        canChangeAccount: true,
        loginCommand: GH_LOGIN_COMMAND,
        ...envMeta,
      };
    }
    return {
      action: "choose-or-login",
      reason: "saved-account-unavailable",
      unavailableAccount: savedUsername,
      accounts: probe.accounts,
      keepDraft: true,
      loginCommand: GH_LOGIN_COMMAND,
      ...envMeta,
    };
  }

  if (probe.accounts.length === 1 && probe.accounts[0]) {
    return {
      action: "preselect-single",
      account: probe.accounts[0].username,
      accounts: probe.accounts,
      canChangeAccount: true,
      loginCommand: GH_LOGIN_COMMAND,
      ...envMeta,
    };
  }

  return {
    action: "choose-or-login",
    reason: "first-use-multiple",
    accounts: probe.accounts,
    keepDraft: true,
    loginCommand: GH_LOGIN_COMMAND,
    ...envMeta,
  };
}

/** Probes `gh` and resolves the posting account against local per-user OpsCrew settings. */
export async function checkBugReportAccountStatus(deps: BugReportRunnerDeps = {}): Promise<{
  probe: GitHubCliProbe;
  savedAccount?: string;
  decision: PostingAccountDecision;
}> {
  const settingsOpts: UserSettingsOptions = {
    ...(deps.env ? { env: deps.env } : {}),
    ...(deps.homedir ? { homedir: deps.homedir } : {}),
  };
  const [probe, savedAccount] = await Promise.all([
    probeGitHubCli(deps),
    readSavedBugReportAccount(settingsOpts),
  ]);
  return {
    probe,
    ...(savedAccount ? { savedAccount } : {}),
    decision: resolvePostingAccount(probe, savedAccount),
  };
}

/** Searches existing `opscrew-hub/opscrew` issues to avoid filing duplicates. */
export async function searchDuplicateIssues(
  query: string,
  deps: BugReportRunnerDeps = {},
): Promise<DuplicateIssueMatch[]> {
  const trimmed = query.trim();
  if (!trimmed) return [];
  const runner = deps.runner ?? new NodeCommandRunner();
  const env = deps.env ?? process.env;
  const runOpts = { ...(deps.cwd ? { cwd: deps.cwd } : {}), env, timeoutMs: 20_000 };
  const result = await runner.run(
    "gh",
    [
      "issue",
      "list",
      "--repo",
      BUG_REPORT_REPO,
      "--search",
      trimmed,
      "--state",
      "all",
      "--limit",
      "5",
      "--json",
      "number,title,url,state",
    ],
    runOpts,
  );
  if (result.exitCode !== 0) return [];
  try {
    const parsed = JSON.parse(result.stdout) as Array<Partial<DuplicateIssueMatch>>;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is DuplicateIssueMatch =>
        typeof item.number === "number" &&
        typeof item.title === "string" &&
        typeof item.url === "string" &&
        typeof item.state === "string",
    );
  } catch {
    return [];
  }
}

/**
 * Switches `gh` to `expectedUsername` when needed (and no env token overrides it), then rechecks
 * the real effective GitHub.com identity (`gh api user --hostname github.com --jq .login`) right
 * before publishing.
 */
export async function verifyEffectiveIdentity(
  expectedUsername: string,
  deps: BugReportRunnerDeps = {},
): Promise<EffectiveIdentityResult> {
  const runner = deps.runner ?? new NodeCommandRunner();
  const env = deps.env ?? process.env;
  const runOpts = { ...(deps.cwd ? { cwd: deps.cwd } : {}), env, timeoutMs: 20_000 };
  const { envTokenOverride, envTokenVar } = envTokenInfo(env);
  const expected = expectedUsername.trim();

  const probe = await probeGitHubCli(deps);
  if (probe.status !== "ready") {
    return {
      ok: false,
      expectedUsername: expected,
      envTokenOverride,
      ...(envTokenVar ? { envTokenVar } : {}),
      reason: `Cannot verify GitHub.com account @${expected}: ${probe.reason}`,
    };
  }

  const matched = probe.accounts.find((a) => a.username.toLowerCase() === expected.toLowerCase());
  if (!matched && !envTokenOverride) {
    return {
      ok: false,
      expectedUsername: expected,
      envTokenOverride,
      reason: `Selected GitHub.com account @${expected} is no longer signed in to gh. Keep the draft and choose an available account or sign in again.`,
    };
  }

  if (matched && !matched.active && !envTokenOverride) {
    const switched = await runner.run(
      "gh",
      ["auth", "switch", "--hostname", "github.com", "--user", matched.username],
      runOpts,
    );
    if (switched.exitCode !== 0) {
      return {
        ok: false,
        expectedUsername: expected,
        envTokenOverride,
        reason: `Could not switch GitHub CLI to @${matched.username}. Leave the draft unposted until the account is active.`,
      };
    }
  }

  const whoami = await runner.run(
    "gh",
    ["api", "user", "--hostname", "github.com", "--jq", ".login"],
    runOpts,
  );
  if (whoami.exitCode !== 0) {
    return {
      ok: false,
      expectedUsername: expected,
      envTokenOverride,
      ...(envTokenVar ? { envTokenVar } : {}),
      reason: `Could not verify effective GitHub.com identity for @${expected} before publishing.`,
    };
  }

  const effective = whoami.stdout.trim();
  if (!effective || effective.toLowerCase() !== expected.toLowerCase()) {
    const overrideNote = envTokenOverride
      ? ` (${envTokenVar} in the environment takes precedence over gh's active account)`
      : "";
    return {
      ok: false,
      expectedUsername: expected,
      ...(effective ? { effectiveUsername: effective } : {}),
      envTokenOverride,
      ...(envTokenVar ? { envTokenVar } : {}),
      reason: `Effective GitHub.com identity is @${effective || "unknown"}, which differs from approved account @${expected}${overrideNote}. Paused with the draft unposted.`,
    };
  }

  return { ok: true, username: effective };
}

function isLabelPermissionFailure(stderr: string): boolean {
  return /could not add label|label.*permission|resource not accessible|403|forbidden|not allowed to set labels/i.test(
    stderr,
  );
}

function extractIssueUrl(stdout: string): string | undefined {
  const match = /https:\/\/github\.com\/opscrew-hub\/opscrew\/issues\/\d+/.exec(stdout);
  return match?.[0];
}

export interface PublishBugReportInput {
  draft: BugReportDraft;
  account: string;
  approved: boolean;
  redactOptions?: RedactBugReportOptions;
}

/**
 * Publishes at most one user-reviewed OpsCrew bug report to `opscrew-hub/opscrew` with label `bug`.
 * Never publishes when declined or when effective GitHub identity fails verification.
 * Falls back to the prefilled `bug-report.yml` web form URL when the contributor cannot apply
 * labels via the CLI. Saves ONLY the GitHub.com username on successful publication.
 */
export async function publishBugReport(
  input: PublishBugReportInput,
  deps: BugReportRunnerDeps = {},
): Promise<PublishBugReportResult> {
  if (!input.approved) {
    return {
      outcome: "declined",
      reason: "Publication was not approved; no GitHub issue was created.",
    };
  }

  const prepared: PreparedBugReport = prepareBugReport(input.draft, input.redactOptions);
  const identity = await verifyEffectiveIdentity(input.account, deps);
  if (!identity.ok) {
    return {
      outcome: "identity-mismatch",
      expectedUsername: identity.expectedUsername,
      ...(identity.effectiveUsername ? { effectiveUsername: identity.effectiveUsername } : {}),
      envTokenOverride: identity.envTokenOverride,
      ...(identity.envTokenVar ? { envTokenVar: identity.envTokenVar } : {}),
      reason: identity.reason,
      keepDraft: true,
    };
  }

  const runner = deps.runner ?? new NodeCommandRunner();
  const env = deps.env ?? process.env;
  const runOpts = {
    ...(deps.cwd ? { cwd: deps.cwd } : {}),
    env,
    input: prepared.body,
    timeoutMs: 30_000,
  };

  const created = await runner.run(
    "gh",
    [
      "issue",
      "create",
      "--repo",
      BUG_REPORT_REPO,
      "--title",
      prepared.title,
      "--label",
      BUG_REPORT_LABEL,
      "--body-file",
      "-",
    ],
    runOpts,
  );

  if (created.exitCode !== 0) {
    const combined = `${created.stderr}\n${created.stdout}`.trim();
    if (isLabelPermissionFailure(combined)) {
      return {
        outcome: "manual-form-fallback",
        account: identity.username,
        title: prepared.title,
        body: prepared.body,
        formUrl: prepared.formUrl,
        reason:
          "GitHub CLI could not apply the `bug` label with this account's repository permissions. Open the prefilled OpsCrew bug form URL so the form applies the `bug` label.",
      };
    }
    throw new Error(
      `Could not create GitHub issue via gh: ${combined || `exit ${created.exitCode}`}`,
    );
  }

  const url = extractIssueUrl(created.stdout) ?? created.stdout.trim();
  const settingsFile = await saveBugReportAccount(identity.username, {
    ...(deps.env ? { env: deps.env } : {}),
    ...(deps.homedir ? { homedir: deps.homedir } : {}),
  });

  return {
    outcome: "published",
    account: identity.username,
    url,
    title: prepared.title,
    body: prepared.body,
    settingsFile,
  };
}
