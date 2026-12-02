import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { CommandOptions, CommandResult, CommandRunner } from "@opscrew/contracts";
import { BUG_REPORT_REPO, userSettingsFile } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { withServices } from "../deps";
import { main } from "../program";
import { createTestContext } from "../test-context";

const argv = (...args: string[]) => ["node", "opscrew", ...args];

interface CliGhFixture {
  installed?: boolean;
  accounts: Array<{ username: string; active: boolean }>;
  effectiveLogin?: string;
  created: Array<{ args: readonly string[]; body: string }>;
}

function ghRunner(fixture: CliGhFixture): CommandRunner {
  return {
    async run(
      command: string,
      args: readonly string[],
      options?: CommandOptions,
    ): Promise<CommandResult> {
      if (command !== "gh") throw new Error(`unexpected ${command}`);
      if (fixture.installed === false) {
        const err = new Error("spawn gh ENOENT") as NodeJS.ErrnoException;
        err.code = "ENOENT";
        throw err;
      }
      if (args[0] === "--version") {
        return { exitCode: 0, stdout: "gh version 2.75.0\n", stderr: "" };
      }
      if (args[0] === "auth" && args[1] === "status") {
        return {
          exitCode: fixture.accounts.length > 0 ? 0 : 1,
          stdout: JSON.stringify({
            hosts: {
              "github.com": fixture.accounts.map((a) => ({
                login: a.username,
                active: a.active,
                state: "success",
              })),
            },
          }),
          stderr: "",
        };
      }
      if (args[0] === "auth" && args[1] === "switch") {
        const target = args[args.indexOf("--user") + 1];
        for (const a of fixture.accounts) a.active = a.username === target;
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (args[0] === "api" && args[1] === "user") {
        const active = fixture.effectiveLogin ?? fixture.accounts.find((a) => a.active)?.username;
        return active
          ? { exitCode: 0, stdout: `${active}\n`, stderr: "" }
          : { exitCode: 1, stdout: "", stderr: "401" };
      }
      if (args[0] === "issue" && args[1] === "create") {
        fixture.created.push({ args, body: options?.input ?? "" });
        return {
          exitCode: 0,
          stdout: `https://github.com/${BUG_REPORT_REPO}/issues/777\n`,
          stderr: "",
        };
      }
      if (args[0] === "issue" && args[1] === "list") {
        return { exitCode: 0, stdout: "[]", stderr: "" };
      }
      throw new Error(`unhandled gh ${args.join(" ")}`);
    },
  };
}

let dir: string;
let homeDir: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "opscrew-cli-bug-"));
  homeDir = await mkdtemp(path.join(tmpdir(), "opscrew-cli-bug-home-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
  await rm(homeDir, { recursive: true, force: true });
});

describe("opscrew bug-report CLI", () => {
  it("reports status, redacts prepare output, refuses unapproved publish, publishes once, and reuses saved account in a new session", async () => {
    const token = fakeSecret("hcloud-token");
    const draftPath = path.join(dir, "draft.json");
    await writeFile(
      draftPath,
      JSON.stringify({
        title: "opscrew_verify fails on IPv6-only home server",
        opscrewVersion: "0.2.13",
        commandOrTool: "opscrew_verify --env prod",
        harness: "Google Antigravity 1.5.20",
        environment: "Windows 11, Node.js 22, home server",
        expected: "opscrew_verify checks the AAAA record.",
        actual: "opscrew_verify failed looking up an A record.",
        reproduction: "Run opscrew_verify with target.home.ipv4: false.",
        redactedOutput: `HCLOUD_TOKEN=${token} DNS lookup failed for private.internal.corp`,
      }),
    );

    const fixture: CliGhFixture = {
      accounts: [
        { username: "alice", active: true },
        { username: "bob", active: false },
      ],
      created: [],
    };
    const runner = ghRunner(fixture);
    const env = { OPSCREW_HOME: homeDir };

    // 1. First session status sees two accounts -> choose-or-login.
    const ctx1 = withServices(createTestContext({ cwd: dir, env }), { runner, homedir: homeDir });
    expect(await main(argv("bug-report", "status", "--json"), ctx1)).toBe(0);
    expect(JSON.parse(ctx1.output).decision).toMatchObject({
      action: "choose-or-login",
      reason: "first-use-multiple",
    });

    // 2. Prepare validates fields, redacts token & private host, and renders approval text.
    const ctx2 = withServices(createTestContext({ cwd: dir, env }), { runner, homedir: homeDir });
    expect(
      await main(
        argv(
          "bug-report",
          "prepare",
          "--input",
          draftPath,
          "--account",
          "bob",
          "--private",
          "private.internal.corp",
          "--json",
        ),
        ctx2,
      ),
    ).toBe(0);
    const prepared = JSON.parse(ctx2.output);
    expect(prepared.title).toBe("[Bug] opscrew_verify fails on IPv6-only home server");
    expect(prepared.body).not.toContain(token);
    expect(prepared.body).not.toContain("private.internal.corp");
    expect(prepared.approvalText).toContain("Posting GitHub.com account: @bob");
    expect(prepared.approvalText).toContain("Change account");

    // 3. Publish without --approved declines and posts nothing.
    const ctx3 = withServices(createTestContext({ cwd: dir, env }), { runner, homedir: homeDir });
    expect(
      await main(
        argv("bug-report", "publish", "--input", draftPath, "--account", "bob", "--json"),
        ctx3,
      ),
    ).toBe(1);
    expect(JSON.parse(ctx3.output).outcome).toBe("declined");
    expect(fixture.created).toHaveLength(0);

    // 4. Approved publish posts under @bob and remembers ONLY the username.
    const ctx4 = withServices(createTestContext({ cwd: dir, env }), { runner, homedir: homeDir });
    expect(
      await main(
        argv(
          "bug-report",
          "publish",
          "--input",
          draftPath,
          "--account",
          "bob",
          "--approved",
          "--private",
          "private.internal.corp",
          "--json",
        ),
        ctx4,
      ),
    ).toBe(0);
    const published = JSON.parse(ctx4.output);
    expect(published).toMatchObject({
      outcome: "published",
      account: "bob",
      url: `https://github.com/${BUG_REPORT_REPO}/issues/777`,
    });
    expect(fixture.created).toHaveLength(1);
    expect(fixture.created[0]?.body).not.toContain(token);
    expect(fixture.created[0]?.body).not.toContain("private.internal.corp");
    expect(JSON.parse(await readFile(userSettingsFile({ env }), "utf8"))).toEqual({
      schemaVersion: 1,
      bugReport: { githubAccount: "bob" },
    });

    // 5. New session automatically reuses @bob without a separate account-selection question.
    const ctx5 = withServices(createTestContext({ cwd: dir, env }), { runner, homedir: homeDir });
    expect(await main(argv("bug-report", "status", "--json"), ctx5)).toBe(0);
    expect(JSON.parse(ctx5.output).decision).toMatchObject({
      action: "reuse-saved",
      account: "bob",
    });

    // 6. When @bob signs out, new session keeps draft and asks user to choose/sign in again.
    fixture.accounts = [{ username: "alice", active: true }];
    const ctx6 = withServices(createTestContext({ cwd: dir, env }), { runner, homedir: homeDir });
    expect(await main(argv("bug-report", "status", "--json"), ctx6)).toBe(0);
    expect(JSON.parse(ctx6.output).decision).toMatchObject({
      action: "choose-or-login",
      reason: "saved-account-unavailable",
      unavailableAccount: "bob",
    });
  });
});
