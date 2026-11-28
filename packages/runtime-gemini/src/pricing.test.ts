import { describe, expect, it } from "vitest";
import { calculateUsageCost, GEMINI_PRICING_DATE, resolveModelPrice } from "./pricing";

/**
 * T5202 regression tests (written before the code) for the Gemini price table.
 *
 * Source: specs/052-gemini/research.md R2 (standard tier, USD per 1M tokens, read 2026-11-28)
 * and tasks.md T5202 Accept:
 *   - R2's prices per model id, with dated steps on 2026-12-01 and 2027-01-01 chosen by the run's date
 *   - cached input at its own price
 *   - thinking tokens priced as output
 *   - an unknown model is unpriced
 *
 * Expected API (same pattern as runtime-openai/src/pricing.ts, plus a date for the run):
 *   GEMINI_PRICING_DATE: string                                    // "YYYY-MM-DD"
 *   resolveModelPrice(model: string, at: Date): ModelPrice | undefined
 *   calculateUsageCost(model: string, usage: GeminiUsageLike | null | undefined, at: Date)
 *     : { costUsd: number; priced: boolean }
 * The usage fields use the names from `generateContent` `usageMetadata`: promptTokenCount,
 * cachedContentTokenCount, candidatesTokenCount, thoughtsTokenCount.
 *
 * The test dates are UTC times. A price step takes effect at 00:00:00.000Z on its date.
 *
 * Official sources: aistudio.google.com/docs/pricing (#gemini-4-carbon, #gemini-4-argon: cached
 * 0.20 from 2026-12-01) and aistudio.google.com/api-reference/generate-content (candidate and
 * thought counts are separate; promptTokenCount includes cached input).
 */

const PRE_STEP = new Date("2026-11-28T12:00:00.000Z");
const LAST_MS_BEFORE_DEC = new Date("2026-11-30T23:59:59.999Z");
const DEC_STEP = new Date("2026-12-01T00:00:00.000Z");
const MID_DEC = new Date("2026-12-15T12:00:00.000Z");
const LAST_MS_BEFORE_JAN = new Date("2026-12-31T23:59:59.999Z");
const JAN_STEP = new Date("2027-01-01T00:00:00.000Z");
const LATER = new Date("2027-06-01T00:00:00.000Z");

const M = 1_000_000;

describe("Gemini pricing: table metadata", () => {
  it("labels the static table with the date the prices were read", () => {
    expect(GEMINI_PRICING_DATE).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });
});

describe("Gemini pricing: list prices per model id (research R2)", () => {
  it("resolves every R2 model id at its pre-step list price", () => {
    expect(resolveModelPrice("gemini-4-carbon", PRE_STEP)).toMatchObject({
      inputPerMillion: 2,
      outputPerMillion: 10,
      cachedInputPerMillion: 0.1,
    });
    expect(resolveModelPrice("gemini-4-argon", PRE_STEP)).toMatchObject({
      inputPerMillion: 2,
      outputPerMillion: 10,
      cachedInputPerMillion: 0.1,
    });
    expect(resolveModelPrice("gemini-4-neon", PRE_STEP)).toMatchObject({
      inputPerMillion: 3,
      outputPerMillion: 15,
      cachedInputPerMillion: 0.15,
    });
    expect(resolveModelPrice("gemini-4-hydrogen", PRE_STEP)).toMatchObject({
      inputPerMillion: 1.5,
      outputPerMillion: 7.5,
      cachedInputPerMillion: 0.075,
    });
    expect(resolveModelPrice("gemini-3.8-flash", PRE_STEP)).toMatchObject({
      inputPerMillion: 0.75,
      outputPerMillion: 3.75,
      cachedInputPerMillion: 0.075,
    });
    expect(resolveModelPrice("gemini-3.5-flash-lite", PRE_STEP)).toMatchObject({
      inputPerMillion: 0.3,
      outputPerMillion: 2.5,
      cachedInputPerMillion: 0.03,
    });
    expect(resolveModelPrice("gemini-3.1-flash-lite", PRE_STEP)).toMatchObject({
      inputPerMillion: 0.25,
      outputPerMillion: 1.5,
      cachedInputPerMillion: 0.025,
    });
    expect(resolveModelPrice("gemini-3.1-pro-preview", PRE_STEP)).toBeDefined();
  });

  it.each([
    "gemini-4-carbon",
    "gemini-4-argon",
    "gemini-4-neon",
    "gemini-4-hydrogen",
    "gemini-3.8-flash",
    "gemini-3.5-flash-lite",
    "gemini-3.1-flash-lite",
    "gemini-3.1-pro-preview",
  ])("%s has a sane, non-negative price on every side of both steps", (model) => {
    for (const at of [PRE_STEP, DEC_STEP, JAN_STEP, LATER]) {
      const price = resolveModelPrice(model, at);
      expect(price).toBeDefined();
      if (price === undefined) continue;
      expect(price.inputPerMillion).toBeGreaterThan(0);
      expect(price.outputPerMillion).toBeGreaterThan(0);
      expect(price.cachedInputPerMillion).toBeGreaterThanOrEqual(0);
      expect(price.cachedInputPerMillion).toBeLessThanOrEqual(price.inputPerMillion);
    }
  });
});

describe("Gemini pricing: unknown and deprecated model ids", () => {
  it("does not price unknown ids or let them inherit a sibling's price", () => {
    expect(resolveModelPrice("gemini-4-carbon-ultra", PRE_STEP)).toBeUndefined();
    expect(resolveModelPrice("gemini-4", PRE_STEP)).toBeUndefined();
    expect(resolveModelPrice("gemini-3.8-flash-lite", PRE_STEP)).toBeUndefined();
    expect(resolveModelPrice("gemini-3.1-pro", PRE_STEP)).toBeUndefined();
    expect(resolveModelPrice("totally-unknown-model", PRE_STEP)).toBeUndefined();
    expect(resolveModelPrice("", PRE_STEP)).toBeUndefined();
  });

  it("does not price deprecated gemini-2.5-* ids (not in R2's table)", () => {
    expect(resolveModelPrice("gemini-2.5-pro", PRE_STEP)).toBeUndefined();
    expect(resolveModelPrice("gemini-2.5-flash", DEC_STEP)).toBeUndefined();
  });

  it("returns { costUsd: 0, priced: false } for an unknown model so maxBudgetUsd fails closed", () => {
    expect(
      calculateUsageCost(
        "unknown-model",
        { promptTokenCount: 1000, candidatesTokenCount: 1000, thoughtsTokenCount: 1000 },
        PRE_STEP,
      ),
    ).toEqual({ costUsd: 0, priced: false });
    expect(calculateUsageCost("unknown-model", undefined, PRE_STEP)).toEqual({
      costUsd: 0,
      priced: false,
    });
    expect(calculateUsageCost("unknown-model", null, PRE_STEP)).toEqual({
      costUsd: 0,
      priced: false,
    });
  });

  it("returns { costUsd: 0, priced: true } for a known model with no usage reported", () => {
    expect(calculateUsageCost("gemini-3.8-flash", undefined, PRE_STEP)).toEqual({
      costUsd: 0,
      priced: true,
    });
    expect(calculateUsageCost("gemini-3.8-flash", null, PRE_STEP)).toEqual({
      costUsd: 0,
      priced: true,
    });
  });
});

describe("Gemini pricing: dated step on 2026-12-01 (gemini-4-carbon and gemini-4-argon double)", () => {
  it.each(["gemini-4-carbon", "gemini-4-argon"])(
    "%s keeps 2.00 / 10.00 until the last millisecond of 2026-11-30 UTC",
    (model) => {
      expect(resolveModelPrice(model, LAST_MS_BEFORE_DEC)).toMatchObject({
        inputPerMillion: 2,
        outputPerMillion: 10,
        cachedInputPerMillion: 0.1,
      });
    },
  );

  it.each(["gemini-4-carbon", "gemini-4-argon"])(
    "%s costs 4.00 / 20.00 / 0.20 cached from 2026-12-01T00:00:00Z onward",
    (model) => {
      // aistudio.google.com/docs/pricing#gemini-4-carbon / #gemini-4-argon: cached rises to 0.20.
      for (const at of [DEC_STEP, MID_DEC, JAN_STEP, LATER]) {
        expect(resolveModelPrice(model, at)).toMatchObject({
          inputPerMillion: 4,
          outputPerMillion: 20,
          cachedInputPerMillion: 0.2,
        });
      }
    },
  );

  it("bills a carbon turn at the price of the run's date, on each side of the boundary", () => {
    const usage = { promptTokenCount: M, candidatesTokenCount: M };
    // Before: 1 * 2 + 1 * 10 = 12
    const before = calculateUsageCost("gemini-4-carbon", usage, LAST_MS_BEFORE_DEC);
    expect(before.priced).toBe(true);
    expect(before.costUsd).toBeCloseTo(12, 9);
    // After: 1 * 4 + 1 * 20 = 24
    const after = calculateUsageCost("gemini-4-carbon", usage, DEC_STEP);
    expect(after.priced).toBe(true);
    expect(after.costUsd).toBeCloseTo(24, 9);
  });

  it.each(["gemini-4-carbon", "gemini-4-argon"])(
    "%s bills cached input at 0.10 before and 0.20 from 2026-12-01",
    (model) => {
      const usage = { promptTokenCount: M, cachedContentTokenCount: M, candidatesTokenCount: 0 };
      expect(calculateUsageCost(model, usage, LAST_MS_BEFORE_DEC).costUsd).toBeCloseTo(0.1, 9);
      expect(calculateUsageCost(model, usage, DEC_STEP).costUsd).toBeCloseTo(0.2, 9);
    },
  );

  it("leaves the other models unchanged on 2026-12-01", () => {
    expect(resolveModelPrice("gemini-4-neon", DEC_STEP)).toMatchObject({
      inputPerMillion: 3,
      outputPerMillion: 15,
      cachedInputPerMillion: 0.15,
    });
    expect(resolveModelPrice("gemini-4-hydrogen", DEC_STEP)).toMatchObject({
      inputPerMillion: 1.5,
      outputPerMillion: 7.5,
      cachedInputPerMillion: 0.075,
    });
    expect(resolveModelPrice("gemini-3.8-flash", DEC_STEP)).toMatchObject({
      inputPerMillion: 0.75,
      outputPerMillion: 3.75,
      cachedInputPerMillion: 0.075,
    });
  });
});

describe("Gemini pricing: dated step on 2027-01-01 (gemini-3.8-flash rises)", () => {
  it("keeps 0.75 / 3.75 / 0.075 through the last millisecond of 2026-12-31 UTC", () => {
    for (const at of [PRE_STEP, DEC_STEP, MID_DEC, LAST_MS_BEFORE_JAN]) {
      expect(resolveModelPrice("gemini-3.8-flash", at)).toMatchObject({
        inputPerMillion: 0.75,
        outputPerMillion: 3.75,
        cachedInputPerMillion: 0.075,
      });
    }
  });

  it("costs 1.50 / 7.50 / 0.15 from 2027-01-01T00:00:00Z onward", () => {
    for (const at of [JAN_STEP, LATER]) {
      expect(resolveModelPrice("gemini-3.8-flash", at)).toMatchObject({
        inputPerMillion: 1.5,
        outputPerMillion: 7.5,
        cachedInputPerMillion: 0.15,
      });
    }
  });

  it("leaves the flash-lite and Gemini 4 non-stepping models unchanged on 2027-01-01", () => {
    expect(resolveModelPrice("gemini-3.5-flash-lite", JAN_STEP)).toMatchObject({
      inputPerMillion: 0.3,
      outputPerMillion: 2.5,
      cachedInputPerMillion: 0.03,
    });
    expect(resolveModelPrice("gemini-3.1-flash-lite", JAN_STEP)).toMatchObject({
      inputPerMillion: 0.25,
      outputPerMillion: 1.5,
      cachedInputPerMillion: 0.025,
    });
    expect(resolveModelPrice("gemini-4-neon", JAN_STEP)).toMatchObject({
      inputPerMillion: 3,
      outputPerMillion: 15,
      cachedInputPerMillion: 0.15,
    });
  });
});

describe("Gemini pricing: cost calculation", () => {
  const mixedUsage = {
    promptTokenCount: M, // includes the 200k cached tokens
    cachedContentTokenCount: 200_000,
    candidatesTokenCount: 300_000,
    thoughtsTokenCount: 200_000,
  };

  it("prices uncached input, cached input, output and thoughts (gemini-3.8-flash, before 2027)", () => {
    // 0.8 * 0.75 + 0.2 * 0.075 + (0.3 + 0.2) * 3.75 = 0.6 + 0.015 + 1.875 = 2.49
    const result = calculateUsageCost("gemini-3.8-flash", mixedUsage, PRE_STEP);
    expect(result.priced).toBe(true);
    expect(result.costUsd).toBeCloseTo(2.49, 9);
  });

  it("prices the same usage at the 2027 flash price from 2027-01-01", () => {
    // 0.8 * 1.5 + 0.2 * 0.15 + 0.5 * 7.5 = 1.2 + 0.03 + 3.75 = 4.98
    const result = calculateUsageCost("gemini-3.8-flash", mixedUsage, JAN_STEP);
    expect(result.priced).toBe(true);
    expect(result.costUsd).toBeCloseTo(4.98, 9);
  });

  it("charges cached input at the cached price, not the input price", () => {
    // gemini-4-neon: 1M prompt tokens, all of them cached -> 1 * 0.15 = 0.15 (not 3.00)
    const allCached = calculateUsageCost(
      "gemini-4-neon",
      { promptTokenCount: M, cachedContentTokenCount: M, candidatesTokenCount: 0 },
      PRE_STEP,
    );
    expect(allCached.costUsd).toBeCloseTo(0.15, 9);

    const noneCached = calculateUsageCost(
      "gemini-4-neon",
      { promptTokenCount: M, candidatesTokenCount: 0 },
      PRE_STEP,
    );
    expect(noneCached.costUsd).toBeCloseTo(3, 9);
  });

  it("prices thinking tokens as output", () => {
    // gemini-4-hydrogen output is 7.50 per 1M
    const thoughtsOnly = calculateUsageCost(
      "gemini-4-hydrogen",
      { promptTokenCount: 0, candidatesTokenCount: 0, thoughtsTokenCount: M },
      PRE_STEP,
    );
    const candidatesOnly = calculateUsageCost(
      "gemini-4-hydrogen",
      { promptTokenCount: 0, candidatesTokenCount: M, thoughtsTokenCount: 0 },
      PRE_STEP,
    );
    expect(thoughtsOnly.priced).toBe(true);
    expect(thoughtsOnly.costUsd).toBeCloseTo(7.5, 9);
    expect(candidatesOnly.costUsd).toBeCloseTo(7.5, 9);
  });

  it("bills output as candidates plus thoughts, which the API reports as separate counts", () => {
    // aistudio.google.com/api-reference/generate-content: candidatesTokenCount and
    // thoughtsTokenCount are separate, so the sum is the true output (no double count).
    // 0.5M candidates + 0.5M thoughts on gemini-4-neon -> 1M * 15 = 15
    const result = calculateUsageCost(
      "gemini-4-neon",
      { promptTokenCount: 0, candidatesTokenCount: 500_000, thoughtsTokenCount: 500_000 },
      PRE_STEP,
    );
    expect(result.costUsd).toBeCloseTo(15, 9);
  });

  it("treats missing token fields as zero", () => {
    const result = calculateUsageCost("gemini-3.1-flash-lite", { promptTokenCount: M }, PRE_STEP);
    expect(result).toEqual({ costUsd: expect.closeTo(0.25, 9), priced: true });
    expect(calculateUsageCost("gemini-3.1-flash-lite", {}, PRE_STEP)).toEqual({
      costUsd: 0,
      priced: true,
    });
  });

  it("caps cached tokens at the prompt token count and ignores negative or non-finite counts", () => {
    // 1000 prompt tokens, all treated as cached: 1000 * 0.15 / 1M
    const result = calculateUsageCost(
      "gemini-4-neon",
      {
        promptTokenCount: 1000,
        cachedContentTokenCount: 5000,
        candidatesTokenCount: -10,
        thoughtsTokenCount: Number.NaN,
      },
      PRE_STEP,
    );
    expect(result.priced).toBe(true);
    expect(result.costUsd).toBeCloseTo((1000 * 0.15) / M, 12);
    expect(result.costUsd).toBeGreaterThanOrEqual(0);
  });

  it("prices the flash-lite models from their own rows", () => {
    const usage = {
      promptTokenCount: M,
      cachedContentTokenCount: 500_000,
      candidatesTokenCount: M,
    };
    // 3.5-flash-lite: 0.5 * 0.30 + 0.5 * 0.03 + 1 * 2.50 = 0.15 + 0.015 + 2.5 = 2.665
    expect(calculateUsageCost("gemini-3.5-flash-lite", usage, PRE_STEP).costUsd).toBeCloseTo(
      2.665,
      9,
    );
    // 3.1-flash-lite: 0.5 * 0.25 + 0.5 * 0.025 + 1 * 1.50 = 0.125 + 0.0125 + 1.5 = 1.6375
    expect(calculateUsageCost("gemini-3.1-flash-lite", usage, PRE_STEP).costUsd).toBeCloseTo(
      1.6375,
      9,
    );
  });
});

describe("Gemini pricing: invalid date", () => {
  const INVALID = new Date(Number.NaN);

  it("falls back to the latest known price for each stepped model (fail closed)", () => {
    for (const model of ["gemini-4-carbon", "gemini-4-argon"]) {
      expect(resolveModelPrice(model, INVALID)).toEqual({
        inputPerMillion: 4,
        outputPerMillion: 20,
        cachedInputPerMillion: 0.2,
      });
    }
    expect(resolveModelPrice("gemini-3.8-flash", INVALID)).toEqual({
      inputPerMillion: 1.5,
      outputPerMillion: 7.5,
      cachedInputPerMillion: 0.15,
    });
    expect(resolveModelPrice("gemini-4-neon", INVALID)).toEqual({
      inputPerMillion: 3,
      outputPerMillion: 15,
      cachedInputPerMillion: 0.15,
    });
  });

  it("bills a turn at the latest price and keeps unknown models unpriced", () => {
    // carbon latest: 1 * 4 + 1 * 20 = 24
    expect(
      calculateUsageCost(
        "gemini-4-carbon",
        { promptTokenCount: M, candidatesTokenCount: M },
        INVALID,
      ),
    ).toEqual({ costUsd: expect.closeTo(24, 9), priced: true });
    expect(calculateUsageCost("unknown-model", { promptTokenCount: M }, INVALID)).toEqual({
      costUsd: 0,
      priced: false,
    });
  });
});

describe("Gemini pricing: gemini-3.1-pro-preview long-prompt tier (over 200k prompt tokens)", () => {
  it("resolveModelPrice returns the lower (<= 200k) tier, 2.00 / 12.00 / 0.20, at every date", () => {
    for (const at of [PRE_STEP, DEC_STEP, JAN_STEP, LATER]) {
      expect(resolveModelPrice("gemini-3.1-pro-preview", at)).toEqual({
        inputPerMillion: 2,
        outputPerMillion: 12,
        cachedInputPerMillion: 0.2,
      });
    }
  });

  it("uses 2.00 / 12.00 / 0.20 for a prompt of exactly 200,000 tokens", () => {
    // 0.2 * 2 + 0.1 * 12 = 0.4 + 1.2 = 1.6
    const result = calculateUsageCost(
      "gemini-3.1-pro-preview",
      { promptTokenCount: 200_000, candidatesTokenCount: 100_000 },
      PRE_STEP,
    );
    expect(result.priced).toBe(true);
    expect(result.costUsd).toBeCloseTo(1.6, 9);
  });

  it("uses 4.00 / 18.00 / 0.40 once the prompt goes over 200,000 tokens", () => {
    // 200_001 * 4 / 1M + 0.1 * 18 = 0.800004 + 1.8 = 2.600004
    const result = calculateUsageCost(
      "gemini-3.1-pro-preview",
      { promptTokenCount: 200_001, candidatesTokenCount: 100_000 },
      PRE_STEP,
    );
    expect(result.priced).toBe(true);
    expect(result.costUsd).toBeCloseTo(2.600004, 9);
  });

  it("decides the tier by the whole prompt, cached tokens included, and charges the long-tier cached price", () => {
    // 400k prompt tokens (100k cached) -> long tier: 0.3 * 4 + 0.1 * 0.40 = 1.2 + 0.04 = 1.24
    const result = calculateUsageCost(
      "gemini-3.1-pro-preview",
      { promptTokenCount: 400_000, cachedContentTokenCount: 100_000, candidatesTokenCount: 0 },
      PRE_STEP,
    );
    expect(result.costUsd).toBeCloseTo(1.24, 9);
  });

  it("charges thoughts at the long-tier output price too", () => {
    // 300k prompt -> long tier: 0.3 * 4 + (0 + 1) * 18 = 1.2 + 18 = 19.2
    const result = calculateUsageCost(
      "gemini-3.1-pro-preview",
      { promptTokenCount: 300_000, candidatesTokenCount: 0, thoughtsTokenCount: M },
      PRE_STEP,
    );
    expect(result.costUsd).toBeCloseTo(19.2, 9);
  });
});
