import type { PhaseResult } from "@opscrew/contracts";
import { describe, expect, it } from "vitest";
import { runPricing } from "./run";

const result = (over: Partial<PhaseResult<unknown>>): PhaseResult<unknown> =>
  ({ ok: true, stopReason: "completed", turns: 1, costUsd: 0, ...over }) as PhaseResult<unknown>;

describe("runPricing", () => {
  it("passes the runtime's own marker through", () => {
    expect(runPricing(result({ priced: "local" }))).toBe("local");
  });

  it("calls a run that took turns and reported no cost unknown", () => {
    expect(runPricing(result({}))).toBe("unknown");
  });

  it("leaves priced runs, runs without turns and runs that stopped on an error alone", () => {
    expect(runPricing(result({ costUsd: 0.01 }))).toBeUndefined();
    expect(runPricing(result({ turns: 0 }))).toBeUndefined();
    expect(runPricing(result({ ok: false, stopReason: "error" }))).toBeUndefined();
  });
});
