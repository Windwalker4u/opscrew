import { z } from "zod";
import { Redactor } from "../redact";

/** Public repository and form constants matching `.github/ISSUE_TEMPLATE/bug-report.yml`. */
export const BUG_REPORT_REPO = "opscrew-hub/opscrew";
export const BUG_REPORT_REPO_URL = `https://github.com/${BUG_REPORT_REPO}`;
export const BUG_REPORT_LABEL = "bug";
export const BUG_REPORT_TEMPLATE = "bug-report.yml";
export const BUG_REPORT_TITLE_PREFIX = "[Bug] ";
export const MAX_REDACTED_OUTPUT_CHARS = 4_000;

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
  hadRedactions: boolean;
  outputTruncated: boolean;
}

export interface RedactBugReportOptions {
  /** Additional known-sensitive literals (private repo names, hosts, emails, paths) to mask. */
  privateValues?: readonly string[];
  /** Custom redactor instance (defaults to a fresh OpsCrew `Redactor`). */
  redactor?: Redactor;
  /** Maximum characters retained in `redactedOutput` (defaults to 4000 so raw logs are never sent). */
  maxOutputChars?: number;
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
 * Validates a bug report draft against `.github/ISSUE_TEMPLATE/bug-report.yml`, scrubs secrets and
 * private literals from every field, caps the output excerpt, and renders both the Markdown issue
 * body and the prefilled GitHub bug-form URL fallback.
 */
export function prepareBugReport(
  input: BugReportDraft,
  options: RedactBugReportOptions = {},
): PreparedBugReport {
  const parsed = BugReportDraftSchema.parse(input);
  const redactor = options.redactor ?? new Redactor();
  for (const value of options.privateValues ?? []) {
    const trimmed = value.trim();
    if (trimmed.length >= 3) redactor.addName(trimmed, "private");
  }

  let hadRedactions = false;
  const scrub = (value: string): string => {
    const redacted = redactor.redact(value);
    if (redacted !== value) hadRedactions = true;
    return redacted;
  };

  const maxChars = options.maxOutputChars ?? MAX_REDACTED_OUTPUT_CHARS;
  let redactedOutput = scrub(parsed.redactedOutput);
  let outputTruncated = false;
  if (redactedOutput.length > maxChars) {
    redactedOutput = `${redactedOutput.slice(0, maxChars)}\n...[excerpt truncated]`;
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

  return {
    draft,
    title: draft.title,
    body,
    destination: BUG_REPORT_REPO_URL,
    repo: BUG_REPORT_REPO,
    label: BUG_REPORT_LABEL,
    formUrl,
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
  return [
    `Public destination: ${prepared.destination} (label: ${prepared.label})`,
    `Posting GitHub.com account: @${account}${accountNote}`,
    "Account options: Approve and publish | Change account | Sign in to another GitHub account (`" +
      loginCommand +
      "`) | Decline (do not publish)",
    "",
    `Title: ${prepared.title}`,
    "",
    prepared.body.trimEnd(),
  ].join("\n");
}
