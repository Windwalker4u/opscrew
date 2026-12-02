import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { CommandOptions, CommandResult, CommandRunner } from "@opscrew/contracts";
import { fakeSecret } from "@opscrew/core/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  BUG_REPORT_FORM_FIELDS,
  BUG_REPORT_LABEL,
  BUG_REPORT_REPO,
  BUG_REPORT_TITLE_PREFIX,
  type BugReportDraft,
  checkBugReportAccountStatus,
  clearBugReportAccount,
  formatBugReportApproval,
  GH_LOGIN_COMMAND,
  parseGhAuthStatusText,
  prepareBugReport,
  publishBugReport,
  readSavedBugReportAccount,
  searchDuplicateIssues,
  userSettingsFile,
  verifyEffectiveIdentity,
} from "./index";

const REPO_ROOT = fileURLToPath(new URL("../../../../", import.meta.url));

function sampleDraft(overrides: Partial<BugReportDraft> = {}): BugReportDraft {
  return {
    title: "opscrew_plan crashes on empty portainer env",
    opscrewVersion: "0.2.13",
    commandOrTool: "opscrew_plan --env staging",
    harness: "Google Antigravity 1.5.20",
    environment: "Windows 11, Node.js 22.14, existing server",
    expected: "opscrew_plan returns a readable validation error naming the missing field.",
    actual: "opscrew_plan threw an unhandled TypeError while rendering the stack plan.",
    reproduction:
      "1. Run opscrew_plan in a repo with empty portainer.env. Exact stack version unknown.",
    redactedOutput: "TypeError: Cannot read properties of undefined (reading 'trim')",
    ...overrides,
  };
}

interface FakeGhState {
  installed?: boolean;
  blocked?: boolean;
  accounts: Array<{ username: string; active: boolean; state?: string; tokenSource?: string }>;
  effectiveLogin?: string;
  useTextAuthStatusOnly?: boolean;
  labelPermissionDenied?: boolean;
  switchFails?: boolean;
  issues?: Array<{ number: number; title: string; url: string; state: string }>;
  createdIssues: Array<{ args: readonly string[]; body: string; account?: string }>;
  calls: string[];
}

function fakeGhRunner(state: FakeGhState): CommandRunner {
  return {
    async run(
      command: string,
      args: readonly string[],
      options?: CommandOptions,
    ): Promise<CommandResult> {
      state.calls.push(`${command} ${args.join(" ")}`);
      if (command !== "gh") {
        throw new Error(`Unexpected command ${command}`);
      }
      if (state.blocked) {
        const err = new Error("spawn gh EACCES") as NodeJS.ErrnoException;
        err.code = "EACCES";
        throw err;
      }
      if (state.installed === false) {
        const err = new Error("spawn gh ENOENT") as NodeJS.ErrnoException;
        err.code = "ENOENT";
        throw err;
      }
      if (args[0] === "--version") {
        return { exitCode: 0, stdout: "gh version 2.75.0 (2026-10-01)\n", stderr: "" };
      }
      if (args[0] === "auth" && args[1] === "status") {
        if (args.includes("--json")) {
          if (state.useTextAuthStatusOnly) {
            return { exitCode: 1, stdout: "", stderr: "unknown flag: --json" };
          }
          if (state.accounts.length === 0) {
            return { exitCode: 1, stdout: JSON.stringify({ hosts: {} }), stderr: "not logged in" };
          }
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              hosts: {
                "github.com": state.accounts.map((a) => ({
                  login: a.username,
                  active: a.active,
                  state: a.state ?? "success",
                  tokenSource: a.tokenSource ?? "keyring",
                })),
              },
            }),
            stderr: "",
          };
        }
        if (state.accounts.length === 0) {
          return { exitCode: 1, stdout: "", stderr: "You are not logged into any GitHub hosts." };
        }
        const text = state.accounts
          .map(
            (a) =>
              `github.com\n  ✓ Logged in to github.com account ${a.username} (${a.tokenSource ?? "keyring"})\n  - Active account: ${a.active ? "true" : "false"}`,
          )
          .join("\n");
        return { exitCode: 0, stdout: text, stderr: "" };
      }
      if (args[0] === "auth" && args[1] === "switch") {
        if (state.switchFails) {
          return { exitCode: 1, stdout: "", stderr: "failed to switch account" };
        }
        const userIndex = args.indexOf("--user");
        const target = userIndex >= 0 ? args[userIndex + 1] : undefined;
        let found = false;
        for (const a of state.accounts) {
          a.active = a.username.toLowerCase() === target?.toLowerCase();
          if (a.active) found = true;
        }
        return found
          ? { exitCode: 0, stdout: `Switched active account to ${target}\n`, stderr: "" }
          : { exitCode: 1, stdout: "", stderr: `account ${target} not found` };
      }
      if (args[0] === "api" && args[1] === "user") {
        const active = state.accounts.find((a) => a.active)?.username;
        const login = state.effectiveLogin ?? active;
        if (!login) return { exitCode: 1, stdout: "", stderr: "HTTP 401: Bad credentials" };
        return { exitCode: 0, stdout: `${login}\n`, stderr: "" };
      }
      if (args[0] === "issue" && args[1] === "list") {
        return { exitCode: 0, stdout: JSON.stringify(state.issues ?? []), stderr: "" };
      }
      if (args[0] === "issue" && args[1] === "create") {
        if (state.labelPermissionDenied) {
          return {
            exitCode: 1,
            stdout: "",
            stderr: "could not add label: 'bug' — HTTP 403 Resource not accessible by integration",
          };
        }
        const active = state.effectiveLogin ?? state.accounts.find((a) => a.active)?.username;
        state.createdIssues.push({ args, body: options?.input ?? "", account: active });
        const num = 500 + state.createdIssues.length;
        return {
          exitCode: 0,
          stdout: `https://github.com/${BUG_REPORT_REPO}/issues/${num}\n`,
          stderr: "",
        };
      }
      throw new Error(`Unhandled gh args: ${args.join(" ")}`);
    },
  };
}

let homeDir: string;

beforeEach(async () => {
  homeDir = await mkdtemp(path.join(tmpdir(), "opscrew-bug-report-"));
});

afterEach(async () => {
  await rm(homeDir, { recursive: true, force: true });
});

describe("bug-report form contract (.github/ISSUE_TEMPLATE/bug-report.yml)", () => {
  it("matches every required field, title prefix, and bug label in the repository template", async () => {
    const template = await readFile(
      path.join(REPO_ROOT, ".github", "ISSUE_TEMPLATE", "bug-report.yml"),
      "utf8",
    );
    expect(template).toContain(`title: "${BUG_REPORT_TITLE_PREFIX}"`);
    expect(template).toMatch(/labels:\r?\n\s*-\s*bug\b/);
    const ids = [...template.matchAll(/^\s*id:\s*([a-z0-9-]+)\s*$/gm)].map((m) => m[1]);
    const labels = [...template.matchAll(/^\s*label:\s*(.+?)\s*$/gm)].map((m) => m[1]);
    expect(ids).toEqual(BUG_REPORT_FORM_FIELDS.map((f) => f.id));
    expect(labels).toEqual(BUG_REPORT_FORM_FIELDS.map((f) => f.label));
  });

  it("redacts synthetic secrets, private literals, and truncates oversized raw output", () => {
    const token = fakeSecret("hcloud-token");
    const ghToken = fakeSecret("github-pat");
    const prepared = prepareBugReport(
      sampleDraft({
        commandOrTool: `HCLOUD_TOKEN=${token} opscrew provision --repo acme-secret/internal-app`,
        redactedOutput: `Authorization: Bearer ${ghToken}\n${"x".repeat(5_000)}`,
      }),
      { privateValues: ["acme-secret/internal-app"] },
    );

    expect(prepared.title).toBe("[Bug] opscrew_plan crashes on empty portainer env");
    expect(prepared.label).toBe(BUG_REPORT_LABEL);
    expect(prepared.hadRedactions).toBe(true);
    expect(prepared.outputTruncated).toBe(true);
    expect(prepared.body).not.toContain(token);
    expect(prepared.body).not.toContain(ghToken);
    expect(prepared.body).not.toContain("acme-secret/internal-app");
    expect(prepared.body).toContain("...[excerpt truncated]");
    expect(prepared.formUrl).toContain("template=bug-report.yml");
    expect(prepared.formUrl).not.toContain(token);
    expect(prepared.formUrl).not.toContain(ghToken);

    const approval = formatBugReportApproval({
      prepared,
      account: "octocat",
      reusedSavedAccount: true,
    });
    expect(approval).toContain(
      "Public destination: https://github.com/opscrew-hub/opscrew (label: bug)",
    );
    expect(approval).toContain(
      "Posting GitHub.com account: @octocat (remembered from previous report)",
    );
    expect(approval).toContain("Change account");
    expect(approval).toContain(GH_LOGIN_COMMAND);
    expect(approval).toContain(prepared.title);
  });

  it("rejects drafts missing required bug-form fields", () => {
    expect(() => prepareBugReport(sampleDraft({ actual: "   " }))).toThrow(/Actual behavior/);
    expect(() => prepareBugReport(sampleDraft({ opscrewVersion: "" }))).toThrow(/OpsCrew version/);
  });
});

describe("bug-report GitHub CLI availability, account memory, and publication", () => {
  it("skips the publishing offer when gh is missing or blocked", async () => {
    const missingState: FakeGhState = {
      installed: false,
      accounts: [],
      createdIssues: [],
      calls: [],
    };
    const missing = await checkBugReportAccountStatus({
      runner: fakeGhRunner(missingState),
      env: { OPSCREW_HOME: homeDir },
    });
    expect(missing.decision).toMatchObject({ action: "skip-offer", status: "missing" });

    const blockedState: FakeGhState = { blocked: true, accounts: [], createdIssues: [], calls: [] };
    const blocked = await checkBugReportAccountStatus({
      runner: fakeGhRunner(blockedState),
      env: { OPSCREW_HOME: homeDir },
    });
    expect(blocked.decision).toMatchObject({ action: "skip-offer", status: "blocked" });
  });

  it("offers gh auth login and keeps the draft when gh is installed but signed out", async () => {
    const state: FakeGhState = { accounts: [], createdIssues: [], calls: [] };
    const status = await checkBugReportAccountStatus({
      runner: fakeGhRunner(state),
      env: { OPSCREW_HOME: homeDir },
    });
    expect(status.decision).toMatchObject({
      action: "offer-login",
      loginCommand: GH_LOGIN_COMMAND,
      keepDraft: true,
      savedAccountUnavailable: false,
    });
  });

  it("preselects a single signed-in account on first use and supports plain-text gh auth status fallback", async () => {
    const state: FakeGhState = {
      accounts: [{ username: "solo-dev", active: true }],
      useTextAuthStatusOnly: true,
      createdIssues: [],
      calls: [],
    };
    const status = await checkBugReportAccountStatus({
      runner: fakeGhRunner(state),
      env: { OPSCREW_HOME: homeDir },
    });
    expect(status.decision).toMatchObject({
      action: "preselect-single",
      account: "solo-dev",
      canChangeAccount: true,
    });

    const parsed = parseGhAuthStatusText(
      "github.com\n  ✓ Logged in to github.com account alice (keyring)\n  - Active account: false\n  ✓ Logged in to github.com account bob (keyring)\n  - Active account: true\n",
    );
    expect(parsed).toEqual([
      { username: "alice", active: false, tokenSource: "keyring" },
      { username: "bob", active: true, tokenSource: "keyring" },
    ]);
  });

  it("handles two accounts: picks one, posts once, saves ONLY username, reuses in new session, updates on change, and recovers when saved account signs out", async () => {
    const env = { OPSCREW_HOME: homeDir };
    const state: FakeGhState = {
      accounts: [
        { username: "work-user", active: true },
        { username: "personal-user", active: false },
      ],
      createdIssues: [],
      calls: [],
    };
    const runner = fakeGhRunner(state);

    // 1. First use with two signed-in accounts -> asks user to choose or sign in to another.
    const first = await checkBugReportAccountStatus({ runner, env });
    expect(first.decision).toMatchObject({
      action: "choose-or-login",
      reason: "first-use-multiple",
      keepDraft: true,
    });

    // 2. Declining publication creates zero issues and saves nothing.
    const declined = await publishBugReport(
      { draft: sampleDraft(), account: "personal-user", approved: false },
      { runner, env },
    );
    expect(declined.outcome).toBe("declined");
    expect(state.createdIssues).toHaveLength(0);
    expect(await readSavedBugReportAccount({ env })).toBeUndefined();

    // 3. Approved publication under second account switches gh, verifies identity, posts once, saves ONLY username.
    const posted = await publishBugReport(
      { draft: sampleDraft(), account: "personal-user", approved: true },
      { runner, env },
    );
    expect(posted).toMatchObject({
      outcome: "published",
      account: "personal-user",
      url: `https://github.com/${BUG_REPORT_REPO}/issues/501`,
    });
    expect(state.createdIssues).toHaveLength(1);
    expect(state.createdIssues[0]?.account).toBe("personal-user");
    expect(state.createdIssues[0]?.args).toEqual(
      expect.arrayContaining(["issue", "create", "--repo", BUG_REPORT_REPO, "--label", "bug"]),
    );

    const savedRaw = await readFile(userSettingsFile({ env }), "utf8");
    expect(JSON.parse(savedRaw)).toEqual({
      schemaVersion: 1,
      bugReport: { githubAccount: "personal-user" },
    });

    // 4. New session reuses remembered account without a separate account-selection prompt.
    const newSession = await checkBugReportAccountStatus({ runner, env });
    expect(newSession.savedAccount).toBe("personal-user");
    expect(newSession.decision).toMatchObject({
      action: "reuse-saved",
      account: "personal-user",
      canChangeAccount: true,
    });

    // 5. Choosing a different account and posting updates the remembered preference.
    const switchedPost = await publishBugReport(
      { draft: sampleDraft({ title: "second issue" }), account: "work-user", approved: true },
      { runner, env },
    );
    expect(switchedPost).toMatchObject({ outcome: "published", account: "work-user" });
    expect(await readSavedBugReportAccount({ env })).toBe("work-user");

    // 6. Saved account signs out / is removed in a later session -> keeps draft and asks again (never silently switches!).
    state.accounts = [{ username: "personal-user", active: true }];
    const afterSignOut = await checkBugReportAccountStatus({ runner, env });
    expect(afterSignOut.decision).toMatchObject({
      action: "choose-or-login",
      reason: "saved-account-unavailable",
      unavailableAccount: "work-user",
      keepDraft: true,
    });

    // 7. Adding another account via login and re-checking refreshes choices; clearing works too.
    state.accounts.push({ username: "fresh-account", active: true });
    const afterLogin = await checkBugReportAccountStatus({ runner, env });
    expect(afterLogin.decision).toMatchObject({
      action: "choose-or-login",
      reason: "saved-account-unavailable",
      accounts: expect.arrayContaining([
        expect.objectContaining({ username: "personal-user" }),
        expect.objectContaining({ username: "fresh-account" }),
      ]),
    });

    await clearBugReportAccount({ env });
    expect(await readSavedBugReportAccount({ env })).toBeUndefined();
  });

  it("pauses with draft unposted when effective identity differs (e.g. GH_TOKEN override or canceled login)", async () => {
    const env = { OPSCREW_HOME: homeDir, GH_TOKEN: fakeSecret("github-pat") };
    const state: FakeGhState = {
      accounts: [{ username: "approved-user", active: true }],
      effectiveLogin: "env-token-bot",
      createdIssues: [],
      calls: [],
    };
    const runner = fakeGhRunner(state);

    const check = await verifyEffectiveIdentity("approved-user", { runner, env });
    expect(check).toMatchObject({
      ok: false,
      expectedUsername: "approved-user",
      effectiveUsername: "env-token-bot",
      envTokenOverride: true,
      envTokenVar: "GH_TOKEN",
    });

    const published = await publishBugReport(
      { draft: sampleDraft(), account: "approved-user", approved: true },
      { runner, env },
    );
    expect(published).toMatchObject({
      outcome: "identity-mismatch",
      expectedUsername: "approved-user",
      effectiveUsername: "env-token-bot",
      keepDraft: true,
    });
    expect(state.createdIssues).toHaveLength(0);
  });

  it("falls back to prefilled bug-report.yml form URL when contributor lacks CLI label permission, and searches duplicates", async () => {
    const env = { OPSCREW_HOME: homeDir };
    const state: FakeGhState = {
      accounts: [{ username: "public-contrib", active: true }],
      labelPermissionDenied: true,
      issues: [
        {
          number: 42,
          title: "[Bug] opscrew_plan crashes on empty portainer env",
          url: `https://github.com/${BUG_REPORT_REPO}/issues/42`,
          state: "OPEN",
        },
      ],
      createdIssues: [],
      calls: [],
    };
    const runner = fakeGhRunner(state);

    const dupes = await searchDuplicateIssues("opscrew_plan portainer", { runner, env });
    expect(dupes).toHaveLength(1);
    expect(dupes[0]?.number).toBe(42);

    const fallback = await publishBugReport(
      { draft: sampleDraft(), account: "public-contrib", approved: true },
      { runner, env },
    );
    expect(fallback).toMatchObject({
      outcome: "manual-form-fallback",
      account: "public-contrib",
    });
    if (fallback.outcome === "manual-form-fallback") {
      expect(fallback.formUrl).toContain(
        "https://github.com/opscrew-hub/opscrew/issues/new?template=bug-report.yml",
      );
    }
    expect(await readSavedBugReportAccount({ env })).toBeUndefined();
  });
});
