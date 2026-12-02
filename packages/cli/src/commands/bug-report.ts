import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import {
  BugReportDraftSchema,
  checkBugReportAccountStatus,
  formatBugReportApproval,
  NodeCommandRunner,
  OpsCrewError,
  prepareBugReport,
  publishBugReport,
  searchDuplicateIssues,
} from "@opscrew/core";
import type { Command } from "commander";
import type { CliContext } from "../context";
import { servicesOf } from "../deps";
import { CliExit } from "../exit";

function collectOption(value: string, previous: string[]): string[] {
  return [...previous, value];
}

async function readStdinText(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function readDraftInput(ctx: CliContext, inputPath: string) {
  const raw =
    inputPath === "-"
      ? await readStdinText()
      : await readFile(path.resolve(ctx.cwd, inputPath), "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `Could not parse bug report draft JSON (${err instanceof Error ? err.message : String(err)}).`,
    );
  }
  const validated = BugReportDraftSchema.safeParse(parsed);
  if (!validated.success) {
    const first = validated.error.issues[0];
    throw new OpsCrewError(
      "INVALID_INPUT",
      `Bug report draft is incomplete: ${first?.message ?? validated.error.message}`,
      {
        hint: "Provide all required fields from .github/ISSUE_TEMPLATE/bug-report.yml: title, opscrewVersion, commandOrTool, harness, environment, expected, actual, reproduction, and redactedOutput.",
      },
    );
  }
  return validated.data;
}

function runnerDeps(ctx: CliContext) {
  const services = servicesOf(ctx);
  return {
    runner: services.runner ?? new NodeCommandRunner(),
    env: ctx.env,
    homedir: services.homedir ?? homedir(),
    cwd: ctx.cwd,
  };
}

/**
 * `opscrew bug-report`: reusable user-reviewed OpsCrew bug-reporting helpers backed by
 * `.github/ISSUE_TEMPLATE/bug-report.yml` and local per-user GitHub.com account memory.
 */
export function register(program: Command, ctx: CliContext): void {
  const bugReport = program
    .command("bug-report")
    .description(
      "Check GitHub CLI status, prepare a redacted bug report, or publish after approval",
    );

  bugReport
    .command("status")
    .description(
      "Check GitHub CLI availability and resolve the posting account without exposing tokens",
    )
    .option("--json", "Print machine-readable JSON")
    .action(async (options: { json?: boolean }) => {
      const status = await checkBugReportAccountStatus(runnerDeps(ctx));
      if (options.json) {
        ctx.stdout(`${JSON.stringify(status, null, 2)}\n`);
        return;
      }
      const { decision } = status;
      if (decision.action === "skip-offer") {
        ctx.stdout(`GitHub CLI unavailable (${decision.status}): ${decision.reason}\n`);
        return;
      }
      if (decision.action === "offer-login") {
        ctx.stdout(`${decision.reason}\nRun: ${decision.loginCommand}\n`);
        return;
      }
      if (decision.action === "reuse-saved") {
        ctx.stdout(`Posting account: @${decision.account} (remembered)\n`);
        return;
      }
      if (decision.action === "preselect-single") {
        ctx.stdout(`Posting account: @${decision.account} (only signed-in github.com account)\n`);
        return;
      }
      const names = decision.accounts.map((a) => `@${a.username}`).join(", ");
      ctx.stdout(
        decision.reason === "saved-account-unavailable"
          ? `Remembered account @${decision.unavailableAccount} is unavailable. Available github.com accounts: ${names}. Or run: ${decision.loginCommand}\n`
          : `Choose a github.com account (${names}) or run: ${decision.loginCommand}\n`,
      );
    });

  bugReport
    .command("search <query>")
    .description("Search existing opscrew-hub/opscrew issues before drafting a bug report")
    .option("--json", "Print machine-readable JSON")
    .action(async (query: string, options: { json?: boolean }) => {
      const matches = await searchDuplicateIssues(query, runnerDeps(ctx));
      if (options.json) {
        ctx.stdout(`${JSON.stringify({ matches }, null, 2)}\n`);
        return;
      }
      if (matches.length === 0) {
        ctx.stdout("No matching existing issues found.\n");
        return;
      }
      for (const issue of matches) {
        ctx.stdout(`#${issue.number} [${issue.state}] ${issue.title} — ${issue.url}\n`);
      }
    });

  bugReport
    .command("prepare")
    .description(
      "Validate and redact a bug report draft against .github/ISSUE_TEMPLATE/bug-report.yml",
    )
    .requiredOption("--input <path>", "Path to JSON draft file, or - for stdin")
    .option("--account <username>", "Selected github.com account to show in the approval summary")
    .option("--reused", "Note that the account was reused from per-user OpsCrew settings")
    .option("--private <value>", "Private string to redact from all fields", collectOption, [])
    .option("--json", "Print machine-readable JSON")
    .action(
      async (options: {
        input: string;
        account?: string;
        reused?: boolean;
        private: string[];
        json?: boolean;
      }) => {
        const draft = await readDraftInput(ctx, options.input);
        const prepared = prepareBugReport(draft, {
          privateValues: options.private,
          redactor: ctx.redactor,
        });
        const approvalText = options.account
          ? formatBugReportApproval({
              prepared,
              account: options.account,
              reusedSavedAccount: options.reused === true,
            })
          : undefined;
        if (options.json) {
          ctx.stdout(
            `${JSON.stringify(
              {
                ...prepared,
                ...(approvalText === undefined ? {} : { approvalText }),
              },
              null,
              2,
            )}\n`,
          );
          return;
        }
        ctx.stdout(`${approvalText ?? `${prepared.title}\n\n${prepared.body}`}\n`);
      },
    );

  bugReport
    .command("publish")
    .description("Recheck effective GitHub identity and publish an approved redacted bug report")
    .requiredOption("--input <path>", "Path to JSON draft file, or - for stdin")
    .requiredOption("--account <username>", "Approved github.com username to post under")
    .option(
      "--approved",
      "Confirm the user reviewed and explicitly approved publishing this report",
    )
    .option("--private <value>", "Private string to redact from all fields", collectOption, [])
    .option("--json", "Print machine-readable JSON")
    .action(
      async (options: {
        input: string;
        account: string;
        approved?: boolean;
        private: string[];
        json?: boolean;
      }) => {
        const draft = await readDraftInput(ctx, options.input);
        const result = await publishBugReport(
          {
            draft,
            account: options.account,
            approved: options.approved === true,
            redactOptions: {
              privateValues: options.private,
              redactor: ctx.redactor,
            },
          },
          runnerDeps(ctx),
        );
        if (options.json) {
          ctx.stdout(`${JSON.stringify(result, null, 2)}\n`);
        } else if (result.outcome === "published") {
          ctx.stdout(`Published as @${result.account}: ${result.url}\n`);
        } else if (result.outcome === "manual-form-fallback") {
          ctx.stdout(`${result.reason}\nForm URL: ${result.formUrl}\n`);
        } else {
          ctx.stderr(`${result.reason}\n`);
        }
        if (result.outcome === "declined" || result.outcome === "identity-mismatch") {
          throw new CliExit(1);
        }
      },
    );
}
