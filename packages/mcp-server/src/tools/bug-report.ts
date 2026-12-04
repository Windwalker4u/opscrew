import type { McpServer } from "@modelcontextprotocol/server";
import { publishBugReport } from "@opscrew/connector-github";
import {
  BUG_REPORT_REPO,
  BUG_REPORT_TITLE_PREFIX,
  BugReportDraftSchema,
  OpsCrewError,
  Redactor,
  registerEnvSecrets,
} from "@opscrew/core";
import { z } from "zod";
import type { ResolvedMcpDeps } from "../deps";
import { projectDirInput, runTool } from "./shared";

const draftInputSchema = BugReportDraftSchema.omit({ title: true }).extend({
  title: z.string().trim().min(1).optional(),
});

function normalizeTitle(title: string): string {
  const trimmed = title.trim();
  return trimmed.startsWith(BUG_REPORT_TITLE_PREFIX)
    ? trimmed
    : `${BUG_REPORT_TITLE_PREFIX}${trimmed}`;
}

/**
 * `opscrew_bug_report_publish`: public write to `opscrew-hub/opscrew` through the host app's
 * native tool-permission dialog, so the user sees the exact account, title, reviewHash, and draft
 * before allowing execution. Bound to `reviewHash` from `opscrew bug-report prepare`.
 */
export function registerBugReportTool(server: McpServer, deps: ResolvedMcpDeps): void {
  server.registerTool(
    "opscrew_bug_report_publish",
    {
      title: "Publish a public OpsCrew bug report",
      description: `Public write to ${BUG_REPORT_REPO} (label: bug): publish a reviewed, redacted bug report with its prepare reviewHash.`,
      inputSchema: z.object({
        ...projectDirInput,
        account: z.string().trim().min(1),
        title: z.string().trim().min(1),
        reviewHash: z.string().trim().min(1),
        draft: z.record(z.string(), z.unknown()),
        privateValues: z.array(z.string().min(1)).optional(),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: true,
      },
    },
    ({ projectDir, account, title, reviewHash, draft: rawDraft, privateValues }) =>
      runTool(deps, "opscrew_bug_report_publish", projectDir, async (call) => {
        const parsedDraft = draftInputSchema.safeParse(rawDraft);
        if (!parsedDraft.success) {
          const issues = parsedDraft.error.issues
            .map((issue) => `${issue.path.join(".") || "draft"}: ${issue.message}`)
            .join("; ");
          throw new OpsCrewError(
            "INVALID_INPUT",
            `The bug report draft is invalid (${issues}). Nothing was published.`,
            {
              hint: "Pass the exact draft fields prepared by `opscrew bug-report prepare`.",
            },
          );
        }
        const draft = parsedDraft.data;
        if (draft.title !== undefined && normalizeTitle(draft.title) !== normalizeTitle(title)) {
          throw new OpsCrewError(
            "INVALID_INPUT",
            "The top-level title does not match draft.title. Nothing was published.",
            {
              hint: "Pass the exact reviewed title from `opscrew bug-report prepare` in both title and draft.",
            },
          );
        }
        const redactor = new Redactor();
        registerEnvSecrets(redactor, deps.env);
        const result = await publishBugReport(
          {
            draft: { ...draft, title },
            account,
            approveHash: reviewHash,
            redactOptions: {
              ...(privateValues === undefined ? {} : { privateValues }),
              redactor,
            },
          },
          {
            runner: deps.runner,
            env: deps.env,
            cwd: call.projectDir,
          },
        );
        if (result.outcome === "published") {
          return {
            text: `Published as @${result.account}: ${result.url}`,
            data: { ...result },
          };
        }
        if (result.outcome === "manual-form-fallback") {
          return {
            text: `${result.reason}\nForm URL: ${result.formUrl}`,
            data: { ...result },
          };
        }
        throw new OpsCrewError("APPROVAL_REFUSED", result.reason, {
          hint: "Keep the draft unposted, resolve the mismatch or re-run `opscrew bug-report prepare` for a fresh reviewHash, and ask the user to approve again.",
        });
      }),
  );
}
