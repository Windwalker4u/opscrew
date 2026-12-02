import type { PhaseDeps } from "@opscrew/agents";
import type { CostEntry } from "@opscrew/core";
import type { CliContext } from "../context";

/** `$0.0123` for small amounts, `$1.23` from one dollar up. */
export function formatUsd(amount: number): string {
  return `$${amount.toFixed(amount < 1 ? 4 : 2)}`;
}

/** What a phase's model run cost: its USD, and why it is 0 when it is (`AnalyzeResult.priced`). */
export interface RunCost {
  costUsd: number;
  /** `local`: a model on this machine or a private network; `unknown`: no reported price. */
  priced?: "local" | "unknown";
}

/**
 * Prints the model spend of this run and the project total from `.opscrew/costs.jsonl`. Call it
 * only when a model ran. A local model's run says it had no charge, and a run without a known
 * price says so, instead of $0.
 */
export async function printCosts(ctx: CliContext, deps: PhaseDeps, cost: RunCost): Promise<void> {
  let entries: CostEntry[] | undefined;
  try {
    entries = await deps.costs.entries();
  } catch {
    entries = undefined;
  }
  const total = entries?.reduce((sum, entry) => sum + entry.costUsd, 0);
  const project = total === undefined ? "" : `; ${formatUsd(total)} in total for this project`;
  const run =
    cost.priced === "local"
      ? "local model, no charge (compute is yours)"
      : cost.priced === "unknown"
        ? "price unknown for this run (the model reported no cost)"
        : `${formatUsd(cost.costUsd)} for this run`;
  ctx.stdout(`Model cost: ${run}${project}.\n`);
}

/** `rows` (the header first) as plain text: each column as wide as its widest cell. */
export function textTable(rows: readonly (readonly string[])[]): string {
  const widths = (rows[0] ?? []).map((_, i) =>
    Math.max(...rows.map((row) => (row[i] ?? "").length)),
  );
  return rows
    .map((row) =>
      row.map((cell, i) => (i === row.length - 1 ? cell : cell.padEnd(widths[i] ?? 0))).join("  "),
    )
    .join("\n");
}

/** Prints the next steps as a short list. */
export function printNextSteps(ctx: CliContext, steps: readonly string[]): void {
  if (steps.length === 0) return;
  if (steps.length === 1) {
    ctx.stdout(`\nNext: ${steps[0]}\n`);
    return;
  }
  ctx.stdout(`\nNext:\n${steps.map((step) => `  - ${step}`).join("\n")}\n`);
}
