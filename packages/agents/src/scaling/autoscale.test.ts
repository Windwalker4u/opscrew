import type { AuditLog } from "@opscrew/contracts";
import { type AutoscalePolicyInput, AutoscalePolicySchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import {
  type AutoscalePricing,
  autoscalePolicyHash,
  evaluateAutoscaleDecision,
  recordAutoscaleAudit,
} from "./autoscale";

function basePolicy(overrides: Partial<AutoscalePolicyInput> = {}): AutoscalePolicyInput {
  return {
    app: "shop",
    environment: "prod",
    statelessCopies: ["web-2", "web-3"],
    minCopies: 1,
    maxCopies: 3,
    cooldownSeconds: 300,
    triggers: [
      { metric: "cpu_percent", scaleOutAbove: 75, scaleInBelow: 30, sustainedSeconds: 60 },
      { metric: "memory_percent", scaleOutAbove: 80, scaleInBelow: 40, sustainedSeconds: 60 },
    ],
    monthlyBudgetCap: { amount: 60, currency: "EUR" },
    allowScaleInRemoval: true,
    ...overrides,
  };
}

const PRICING: AutoscalePricing = {
  billing: "per-copy",
  provider: "hetzner",
  serverType: "cx22",
  fixedMonthlyCost: 15,
  unitMonthlyCost: 10,
  currency: "EUR",
};

const NOW = 1_000_000;
const LEASE = { holder: "eval-1", expiresAtMs: NOW + 60_000 };

describe("058 bounded autoscaling policy evaluator (Wave B)", () => {
  it("computes deterministic policy hash that changes whenever any bound changes", () => {
    const a = autoscalePolicyHash(basePolicy());
    const b = autoscalePolicyHash(basePolicy());
    const c = autoscalePolicyHash(basePolicy({ maxCopies: 2 }));
    const d = autoscalePolicyHash(
      basePolicy({ monthlyBudgetCap: { amount: 75, currency: "EUR" } }),
    );
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(a).toBe(b);
    expect(a).not.toBe(c);
    expect(a).not.toBe(d);
  });

  it("fails closed on bad/missing/zero/NaN/negative prices and names provider + serverType when scaling out", () => {
    const policy = basePolicy();
    const state = { activeStatelessCopies: [] };
    const hot = { cpu_percent: { value: 90, sustainedSeconds: 60 } };

    // NaN fixedMonthlyCost -> refused-budget (never scales out!)
    expect(
      evaluateAutoscaleDecision(
        policy,
        state,
        hot,
        { ...PRICING, fixedMonthlyCost: Number.NaN },
        NOW,
        LEASE,
      ).action,
    ).toBe("refused-budget");

    // Negative fixedMonthlyCost -> refused-budget
    expect(
      evaluateAutoscaleDecision(
        policy,
        state,
        hot,
        { ...PRICING, fixedMonthlyCost: -1000 },
        NOW,
        LEASE,
      ).action,
    ).toBe("refused-budget");

    // Zero unitMonthlyCost -> refused-budget (never treated as free!)
    expect(
      evaluateAutoscaleDecision(policy, state, hot, { ...PRICING, unitMonthlyCost: 0 }, NOW, LEASE)
        .action,
    ).toBe("refused-budget");

    // NaN unitMonthlyCost / wrong currency / over cap -> refused-budget
    expect(
      evaluateAutoscaleDecision(
        policy,
        state,
        hot,
        { ...PRICING, unitMonthlyCost: Number.NaN },
        NOW,
        LEASE,
      ).action,
    ).toBe("refused-budget");
    expect(
      evaluateAutoscaleDecision(policy, state, hot, { ...PRICING, currency: "USD" }, NOW, LEASE)
        .action,
    ).toBe("refused-budget");
    expect(
      evaluateAutoscaleDecision(
        policy,
        state,
        hot,
        { ...PRICING, fixedMonthlyCost: 50, unitMonthlyCost: 10 },
        NOW,
        LEASE,
      ).action,
    ).toBe("refused-budget");

    // Valid pricing within cap -> idempotent target naming provider, serverType, and exact copy
    const ok = evaluateAutoscaleDecision(policy, state, hot, PRICING, NOW, LEASE);
    expect(ok).toMatchObject({
      action: "scale-out",
      targetCopies: 2,
      targetStatelessCopies: ["web-2"],
      ensureCopy: "web-2",
      billing: "per-copy",
      provider: "hetzner",
      serverType: "cx22",
      projectedMonthlyCost: 35,
      leaseHolder: "eval-1",
    });
  });

  it("supports billing: kept pricing (ADR 0042 point 3) for kept cloud pools and own servers", () => {
    const policy = basePolicy();
    const state = { activeStatelessCopies: [] };
    const hot = { cpu_percent: { value: 90, sustainedSeconds: 60 } };

    // Own server kept pool (monthlyTotal: 0) -> allowed
    const ownOk = evaluateAutoscaleDecision(
      policy,
      state,
      hot,
      { billing: "kept", provider: "own", serverType: "own", monthlyTotal: 0, currency: "EUR" },
      NOW,
      LEASE,
    );
    expect(ownOk).toMatchObject({
      action: "scale-out",
      targetCopies: 2,
      ensureCopy: "web-2",
      billing: "kept",
      provider: "own",
      serverType: "own",
      projectedMonthlyCost: 0,
    });

    // Cloud kept pool within cap -> constant monthlyTotal regardless of targetCopies
    const keptOk = evaluateAutoscaleDecision(
      policy,
      { activeStatelessCopies: ["web-2"] },
      hot,
      {
        billing: "kept",
        provider: "hetzner",
        serverType: "cx22",
        monthlyTotal: 45,
        currency: "EUR",
      },
      NOW,
      LEASE,
    );
    expect(keptOk).toMatchObject({
      action: "scale-out",
      targetCopies: 3,
      ensureCopy: "web-3",
      billing: "kept",
      projectedMonthlyCost: 45,
    });

    // Cloud kept pool over cap -> refused-budget
    expect(
      evaluateAutoscaleDecision(
        policy,
        state,
        hot,
        {
          billing: "kept",
          provider: "hetzner",
          serverType: "cx22",
          monthlyTotal: 65,
          currency: "EUR",
        },
        NOW,
        LEASE,
      ).action,
    ).toBe("refused-budget");

    // Negative / NaN monthlyTotal / wrong currency -> refused-budget
    expect(
      evaluateAutoscaleDecision(
        policy,
        state,
        hot,
        { billing: "kept", provider: "own", serverType: "own", monthlyTotal: -1, currency: "EUR" },
        NOW,
        LEASE,
      ).action,
    ).toBe("refused-budget");
    expect(
      evaluateAutoscaleDecision(
        policy,
        state,
        hot,
        {
          billing: "kept",
          provider: "own",
          serverType: "own",
          monthlyTotal: Number.NaN,
          currency: "EUR",
        },
        NOW,
        LEASE,
      ).action,
    ).toBe("refused-budget");
    expect(
      evaluateAutoscaleDecision(
        policy,
        state,
        hot,
        { billing: "kept", provider: "own", serverType: "own", monthlyTotal: 0, currency: "USD" },
        NOW,
        LEASE,
      ).action,
    ).toBe("refused-budget");
  });

  it("enforces concurrency leases, cooldowns, non-finite state refusal, and sustained durations", () => {
    const policy = basePolicy();
    const hot = { cpu_percent: { value: 88, sustainedSeconds: 60 } };

    // Brief spike below sustainedSeconds -> noop
    expect(
      evaluateAutoscaleDecision(
        policy,
        { activeStatelessCopies: [] },
        { cpu_percent: { value: 95, sustainedSeconds: 15 } },
        PRICING,
        NOW,
        LEASE,
      ).action,
    ).toBe("noop");

    // NaN lastScaleAtMs -> refused-state (never skips cooldown!)
    expect(
      evaluateAutoscaleDecision(
        policy,
        { activeStatelessCopies: [], lastScaleAtMs: Number.NaN },
        hot,
        PRICING,
        NOW,
        LEASE,
      ).action,
    ).toBe("refused-state");

    // Active cooldown -> cooldown
    expect(
      evaluateAutoscaleDecision(
        policy,
        { activeStatelessCopies: ["web-2"], lastScaleAtMs: NOW - 60_000 },
        hot,
        PRICING,
        NOW,
        LEASE,
      ),
    ).toMatchObject({ action: "cooldown", retryAfterMs: 240_000 });

    // Concurrent evaluator with a different lease holder while a lease is active -> cooldown
    expect(
      evaluateAutoscaleDecision(
        policy,
        {
          activeStatelessCopies: ["web-2"],
          lease: { holder: "eval-1", expiresAtMs: NOW + 30_000 },
        },
        hot,
        PRICING,
        NOW,
        { holder: "eval-2", expiresAtMs: NOW + 60_000 },
      ),
    ).toMatchObject({ action: "cooldown", retryAfterMs: 30_000 });

    // Missing or expired lease -> refused-state
    expect(
      evaluateAutoscaleDecision(policy, { activeStatelessCopies: [] }, hot, PRICING, NOW).action,
    ).toBe("refused-state");
    expect(
      evaluateAutoscaleDecision(policy, { activeStatelessCopies: [] }, hot, PRICING, NOW, {
        holder: "eval-1",
        expiresAtMs: NOW - 1,
      }).action,
    ).toBe("refused-state");

    // At maxCopies -> noop
    expect(
      evaluateAutoscaleDecision(
        policy,
        { activeStatelessCopies: ["web-2", "web-3"] },
        hot,
        PRICING,
        NOW,
        LEASE,
      ).action,
    ).toBe("noop");
  });

  it("never scales in on partial metrics, names an owned copy to drain/remove, and never logs noops", async () => {
    const policy = AutoscalePolicySchema.parse(basePolicy());
    const state = { activeStatelessCopies: ["web-2", "web-3"] };

    // Partial metrics (only cpu reported, memory missing) -> noop (NEVER scales in!)
    const partial = evaluateAutoscaleDecision(
      policy,
      state,
      { cpu_percent: { value: 10, sustainedSeconds: 120 } },
      PRICING,
      NOW,
      LEASE,
    );
    expect(partial.action).toBe("noop");

    // Both triggers cool and sustained -> scale-in naming specific owned copy "web-3" (never "app")
    const cool = evaluateAutoscaleDecision(
      policy,
      state,
      {
        cpu_percent: { value: 10, sustainedSeconds: 120 },
        memory_percent: { value: 20, sustainedSeconds: 120 },
      },
      PRICING,
      NOW,
      LEASE,
    );
    expect(cool).toMatchObject({
      action: "scale-in",
      targetCopies: 2,
      targetStatelessCopies: ["web-2"],
      removeCopy: "web-3",
      steps: ["drain-copy", "verify-drained", "remove-copy"],
      leaseHolder: "eval-1",
    });

    // Audit log skips noops and records actions/refusals
    const entries: Array<Parameters<AuditLog["append"]>[0]> = [];
    const audit: AuditLog = {
      append: async (e) => {
        entries.push(e);
      },
    };
    await recordAutoscaleAudit(audit, policy, partial);
    expect(entries).toHaveLength(0);
    await recordAutoscaleAudit(audit, policy, cool);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ action: "autoscale:scale-in", decision: "allow" });
  });
});
