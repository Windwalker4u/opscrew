/**
 * Gemini API list prices for OpsCrew's cost ledger (spec 052, task T5202).
 *
 * Source: specs/052-gemini/research.md R2. That section took the prices from
 * aistudio.google.com/docs/pricing and /docs/models, both read 2026-11-28. Standard (paid) tier,
 * USD per 1,000,000 tokens.
 *
 * Assumptions:
 * - Model ids must match exactly. Case, whitespace, a `models/` or gateway prefix and a snapshot
 *   suffix are not stripped, so a dearer variant can't fall through to a cheaper price. Any other
 *   id is unpriced, and callers refuse it under `maxBudgetUsd` (fail closed, as in 044).
 * - Price changes start at 00:00:00.000 UTC on the date R2 gives (2026-12-01 and 2027-01-01). A
 *   time before that gets the older price. An invalid `Date` gets the latest known price. Prices
 *   only go up in R2, so this over-counts rather than under-counts.
 * - `gemini-4-carbon` and `gemini-4-argon` go to 4.00 / 20.00 / 0.20 (input / output / cached) on
 *   2026-12-01. Both standard cached rates rising to 0.20 is confirmed by
 *   https://aistudio.google.com/docs/pricing#gemini-4-carbon and #gemini-4-argon.
 * - `gemini-3.8-flash` goes to 1.50 / 7.50 / 0.15 on 2027-01-01. R2 gives all three prices.
 * - `gemini-3.1-pro-preview` costs more when the request's total prompt (`promptTokenCount`,
 *   which includes the cached tokens) is over 200,000 tokens. Then the higher input, output and
 *   cached prices apply to the whole turn. `resolveModelPrice` returns the lower (<= 200k) tier.
 * - `promptTokenCount` includes cached input (`cachedContentTokenCount`), per
 *   https://aistudio.google.com/api-reference/generate-content. Cached tokens are capped at that
 *   total, and the rest is uncached input.
 * - Thinking tokens are billed as output (R2). The same API reference documents
 *   `candidatesTokenCount` and `thoughtsTokenCount` as separate counts, so billed output is
 *   their sum (no double count).
 * - A token count that is missing, non-numeric, NaN, infinite or negative counts as 0.
 * - Vertex AI prices are assumed to equal the Gemini API's (R2: Vertex prices not confirmed).
 * - Deprecated `gemini-2.5-*` ids are not listed (R2), so they are unpriced.
 */

/** Date the price table below was read from Google's pricing and models pages (research R2). */
export const GEMINI_PRICING_DATE = "2026-11-28";

export interface ModelPrice {
  readonly inputPerMillion: number;
  readonly outputPerMillion: number;
  readonly cachedInputPerMillion: number;
}

/** The `usageMetadata` fields of a `generateContent` response that are used for pricing. */
export interface GeminiUsageLike {
  readonly promptTokenCount?: number | null;
  readonly cachedContentTokenCount?: number | null;
  readonly candidatesTokenCount?: number | null;
  readonly thoughtsTokenCount?: number | null;
}

export interface UsageCostResult {
  readonly costUsd: number;
  /** True when the model is in the dated list-price table, false for an unknown model. */
  readonly priced: boolean;
}

interface PriceStep {
  /** First UTC millisecond at which this price applies. */
  readonly fromUtcMs: number;
  readonly price: ModelPrice;
  /** Price for the whole turn when the total prompt is over {@link LONG_CONTEXT_THRESHOLD_TOKENS}. */
  readonly longContext?: ModelPrice;
}

/** "Over 200k" in R2. The higher tier applies when the prompt is strictly over this many tokens. */
const LONG_CONTEXT_THRESHOLD_TOKENS = 200_000;

const ALWAYS = Number.NEGATIVE_INFINITY;
const UTC_2026_12_01 = Date.UTC(2026, 11, 1);
const UTC_2027_01_01 = Date.UTC(2027, 0, 1);

function price(input: number, output: number, cached: number): ModelPrice {
  return { inputPerMillion: input, outputPerMillion: output, cachedInputPerMillion: cached };
}

/** Price steps per exact model id, oldest first. */
const GEMINI_PRICE_STEPS: ReadonlyMap<string, readonly PriceStep[]> = new Map<
  string,
  readonly PriceStep[]
>([
  [
    "gemini-4-carbon",
    [
      { fromUtcMs: ALWAYS, price: price(2.0, 10.0, 0.1) },
      // aistudio.google.com/docs/pricing#gemini-4-carbon: 4.00 / 20.00 / 0.20 from 2026-12-01.
      { fromUtcMs: UTC_2026_12_01, price: price(4.0, 20.0, 0.2) },
    ],
  ],
  [
    "gemini-4-argon",
    [
      { fromUtcMs: ALWAYS, price: price(2.0, 10.0, 0.1) },
      // aistudio.google.com/docs/pricing#gemini-4-argon: 4.00 / 20.00 / 0.20 from 2026-12-01.
      { fromUtcMs: UTC_2026_12_01, price: price(4.0, 20.0, 0.2) },
    ],
  ],
  ["gemini-4-neon", [{ fromUtcMs: ALWAYS, price: price(3.0, 15.0, 0.15) }]],
  ["gemini-4-hydrogen", [{ fromUtcMs: ALWAYS, price: price(1.5, 7.5, 0.075) }]],
  [
    "gemini-3.8-flash",
    [
      { fromUtcMs: ALWAYS, price: price(0.75, 3.75, 0.075) },
      { fromUtcMs: UTC_2027_01_01, price: price(1.5, 7.5, 0.15) },
    ],
  ],
  ["gemini-3.5-flash-lite", [{ fromUtcMs: ALWAYS, price: price(0.3, 2.5, 0.03) }]],
  ["gemini-3.1-flash-lite", [{ fromUtcMs: ALWAYS, price: price(0.25, 1.5, 0.025) }]],
  [
    "gemini-3.1-pro-preview",
    [
      {
        fromUtcMs: ALWAYS,
        price: price(2.0, 12.0, 0.2),
        longContext: price(4.0, 18.0, 0.4),
      },
    ],
  ],
]);

/** Picks the price step in force at `at`. An invalid date gets the latest step (fail closed). */
function resolveStep(model: string, at: Date): PriceStep | undefined {
  const steps = GEMINI_PRICE_STEPS.get(model);
  if (steps === undefined || steps.length === 0) return undefined;
  const t = at instanceof Date ? at.getTime() : Number.NaN;
  if (Number.isNaN(t)) return steps[steps.length - 1];
  let current: PriceStep | undefined;
  for (const step of steps) {
    if (step.fromUtcMs <= t) current = step;
  }
  return current;
}

/**
 * Returns the standard-tier list price for an exact Gemini model id at `at`, or `undefined` if the
 * model is unknown. For `gemini-3.1-pro-preview` this is the <= 200k-token prompt tier.
 * `calculateUsageCost` applies the long-context tier.
 */
export function resolveModelPrice(model: string, at: Date): ModelPrice | undefined {
  return resolveStep(model, at)?.price;
}

/** Turns a missing, non-numeric, non-finite or negative count into 0. */
function tokenCount(value: number | null | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

/**
 * Works out the USD cost of one `generateContent` turn from its `usageMetadata`, using the price
 * in force at `at`.
 *
 * - Unknown model: `{ costUsd: 0, priced: false }`, so callers can fail closed under a budget.
 * - Known model with no usage: `{ costUsd: 0, priced: true }`.
 * - Otherwise: uncached input, cached input, and output (candidates plus thinking tokens), each
 *   at its own price.
 */
export function calculateUsageCost(
  model: string,
  usage: GeminiUsageLike | null | undefined,
  at: Date,
): UsageCostResult {
  const step = resolveStep(model, at);
  if (step === undefined) return { costUsd: 0, priced: false };
  if (usage === undefined || usage === null) return { costUsd: 0, priced: true };

  const prompt = tokenCount(usage.promptTokenCount);
  const cached = Math.min(prompt, tokenCount(usage.cachedContentTokenCount));
  const uncached = prompt - cached;
  // Separate counts per the generate-content API reference, so summing doesn't double count.
  const output = tokenCount(usage.candidatesTokenCount) + tokenCount(usage.thoughtsTokenCount);

  const p =
    step.longContext !== undefined && prompt > LONG_CONTEXT_THRESHOLD_TOKENS
      ? step.longContext
      : step.price;

  return {
    costUsd:
      (uncached * p.inputPerMillion +
        cached * p.cachedInputPerMillion +
        output * p.outputPerMillion) /
      1_000_000,
    priced: true,
  };
}
