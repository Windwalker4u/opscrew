import type { CheckRun } from "@opscrew/connector-github";
import { listText, OpsCrewError } from "@opscrew/core";
import type { DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { NOTHING, type PromoteRepository } from "./shared";

/** Only check runs created by GitHub Actions itself satisfy the promotion check gate. */
export const GITHUB_ACTIONS_APP_SLUG = "github-actions";

/** Outcome of evaluating one required check run against a commit. */
export interface CheckEvaluation {
  name: string;
  outcome: "passed" | "missing" | "pending" | "failed";
  status?: string;
  conclusion?: string | null;
  htmlUrl?: string;
}

/** Result of evaluating all required checks for a promotion. */
export interface CheckGateResult {
  /** Deduplicated required check names in evaluation order. */
  required: string[];
  /** Checks that passed (`status === "completed" && conclusion === "success"`). */
  passed: CheckEvaluation[];
  /** Missing, pending, or failed checks bypassed because the user passed `--override-check`. */
  overridden: CheckEvaluation[];
}

/** POSIX shell-safe quoting for check-run names in CLI hints (never expands `$` or backticks). */
function shellQuoteArg(value: string): string {
  if (/^[A-Za-z0-9._/@:+-]+$/.test(value)) return value;
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/**
 * Merges `plan.environment.deploySource.requiredChecks` with any per-invocation `extraChecks`
 * (`--require-check`), rejecting empty CLI/MCP check names and preserving order without repeats.
 */
export function resolveRequiredChecks(plan: DeployPlan, extraChecks?: readonly string[]): string[] {
  const fromPlan =
    plan.environment?.deploySource.from === "promote"
      ? (plan.environment.deploySource.requiredChecks ?? [])
      : [];
  const fromCli: string[] = [];
  for (const raw of extraChecks ?? []) {
    const trimmed = raw.trim();
    if (trimmed === "") {
      throw new OpsCrewError("INVALID_INPUT", "--require-check names no check run.", {
        hint: "Pass the exact check-run name from GitHub Actions, such as `--require-check e2e`.",
      });
    }
    fromCli.push(trimmed);
  }
  const seen = new Set<string>();
  const merged: string[] = [];
  for (const name of [...fromPlan, ...fromCli]) {
    if (!seen.has(name)) {
      seen.add(name);
      merged.push(name);
    }
  }
  return merged;
}

/**
 * Evaluates each required check name against `runs`:
 * - Only runs created by GitHub Actions (`appSlug === "github-actions"`) count, so third-party
 *   GitHub Apps with `checks: write` cannot spoof a passing check.
 * - Runs are grouped by `checkSuiteId` (falling back to unique `run.id` when absent), and the
 *   latest run (highest `id`) in EVERY suite reporting that name must have completed with
 *   `conclusion === "success"`.
 */
export function evaluateCheckRuns(
  required: readonly string[],
  runs: readonly CheckRun[],
): CheckEvaluation[] {
  return required.map((name) => {
    const matching = runs.filter(
      (run) => run.name === name && run.appSlug === GITHUB_ACTIONS_APP_SLUG,
    );
    if (matching.length === 0) return { name, outcome: "missing" };

    const latestBySuite = new Map<string, CheckRun>();
    for (const run of matching) {
      const suiteKey =
        run.checkSuiteId !== undefined ? `suite:${run.checkSuiteId}` : `run:${run.id}`;
      const prev = latestBySuite.get(suiteKey);
      if (prev === undefined || run.id > prev.id) {
        latestBySuite.set(suiteKey, run);
      }
    }

    const suiteLatest = [...latestBySuite.values()];
    const toEval = (run: CheckRun, outcome: "passed" | "pending" | "failed"): CheckEvaluation => ({
      name,
      outcome,
      status: run.status,
      conclusion: run.conclusion,
      ...(run.htmlUrl !== undefined ? { htmlUrl: run.htmlUrl } : {}),
    });

    // Fail closed: any failed suite blocks first, then any pending suite; only pass if all suites pass.
    const failed = suiteLatest.find(
      (run) => run.status === "completed" && run.conclusion !== "success",
    );
    if (failed !== undefined) return toEval(failed, "failed");

    const pending = suiteLatest.find((run) => run.status !== "completed");
    if (pending !== undefined) return toEval(pending, "pending");

    const newest = suiteLatest.reduce((best, candidate) =>
      candidate.id > best.id ? candidate : best,
    );
    return toEval(newest, "passed");
  });
}

/** Plain-English summary of blocking check-run evaluations for refusals, approvals, and audit logs. */
export function formatBlockingChecks(evaluations: readonly CheckEvaluation[]): string {
  return evaluations
    .map((entry) => {
      const link = entry.htmlUrl ? `, ${entry.htmlUrl}` : "";
      if (entry.outcome === "missing") {
        return `"${entry.name}" (missing — no GitHub Actions check run recorded on this commit)`;
      }
      if (entry.outcome === "pending") {
        return `"${entry.name}" (pending: ${entry.status ?? "in_progress"}${link})`;
      }
      return `"${entry.name}" (${entry.conclusion ?? "did not succeed"}${link})`;
    })
    .join("; ");
}

/**
 * Enforces required check runs for a forward promotion of `commit` to `target`:
 * - Queries `listCheckRuns(owner, repo, commit, name)` per required check name.
 * - Passes only when every required check has at least one `github-actions` run and the latest run
 *   in every suite reporting that name has `status === "completed"` and `conclusion === "success"`.
 * - Refuses (`PHASE_PRECONDITION`) before approval when any check is missing, pending, or failed,
 *   unless `overrideCheck` is explicitly true (in which case it warns and returns the overridden
 *   checks so the caller binds them into the promotion hash, approval prompt, and audit log).
 */
export async function enforceRequiredChecks(
  deps: PhaseDeps,
  github: PromoteRepository,
  input: {
    target: string;
    commit: string;
    plan: DeployPlan;
    command: string;
    requireChecks?: readonly string[];
    overrideCheck?: boolean;
  },
): Promise<CheckGateResult> {
  const required = resolveRequiredChecks(input.plan, input.requireChecks);
  if (required.length === 0) {
    if (input.overrideCheck === true) {
      deps.reporter.info(
        "Note: --override-check had no effect because no required checks are configured or requested for this promotion.",
      );
    }
    return { required: [], passed: [], overridden: [] };
  }

  const shortSha = input.commit.slice(0, 12);
  deps.reporter.step(`Checking required status checks (${listText(required)}) on ${shortSha}`);
  const runs: CheckRun[] = [];
  for (const name of required) {
    const pageRuns = await github.api.listCheckRuns(github.owner, github.repo, input.commit, name);
    runs.push(...pageRuns);
  }
  const evaluations = evaluateCheckRuns(required, runs);
  const passed = evaluations.filter((entry) => entry.outcome === "passed");
  const blocking = evaluations.filter((entry) => entry.outcome !== "passed");

  if (blocking.length === 0) {
    deps.reporter.info(`Required checks passed on ${shortSha}: ${listText(required)}.`);
    if (input.overrideCheck === true) {
      deps.reporter.info(
        "Note: --override-check had no effect because all required checks already passed.",
      );
    }
    return { required, passed, overridden: [] };
  }

  const summary = formatBlockingChecks(blocking);
  if (input.overrideCheck !== true) {
    const checkFlags = (input.requireChecks ?? [])
      .map((name) => ` --require-check ${shellQuoteArg(name.trim())}`)
      .join("");
    const rerun = `${input.command}${checkFlags}`;
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `Cannot promote commit ${shortSha} to ${input.target}: required check gate did not pass (${summary}). ${NOTHING}`,
      {
        hint: `Wait for the required checks to pass on ${shortSha} (or fix and push again), then run \`${rerun}\` again. Only if you explicitly choose to bypass the gate (recorded in the approval prompt and audit log), pass \`--override-check\`.`,
      },
    );
  }

  deps.reporter.warn(
    `Overriding required check gate on ${shortSha} for ${input.target}: ${summary}. This override will appear in the promotion approval and audit log.`,
  );
  return { required, passed, overridden: blocking };
}

/** Approval-prompt lines summarizing check-gate status (empty when no checks were gated). */
export function checkGateDetails(commit: string, gate: CheckGateResult): string[] {
  if (gate.required.length === 0) return [];
  const shortSha = commit.slice(0, 12);
  if (gate.overridden.length === 0) {
    return [`Checks: passed on ${shortSha} (${listText(gate.required)})`];
  }
  return [
    `Checks (--override-check): OVERRIDDEN on ${shortSha} (${formatBlockingChecks(gate.overridden)}); recorded in the audit log`,
  ];
}

/** Records an explicit check-gate override in the audit log once the promotion is approved. */
export async function auditCheckGateOverride(
  deps: PhaseDeps,
  input: {
    target: string;
    commit: string;
    hash: string;
    overridden: readonly CheckEvaluation[];
  },
): Promise<void> {
  if (input.overridden.length === 0) return;
  await deps.audit.append({
    kind: "approval",
    actor: "user",
    action: "promote check-gate override",
    target: `${input.target} (${input.commit})`,
    decision: "approved",
    detail: `overrode required checks on ${input.commit}: ${formatBlockingChecks(input.overridden)} (promotion ${input.hash})`,
  });
}
