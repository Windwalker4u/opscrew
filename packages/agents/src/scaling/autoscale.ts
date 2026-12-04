/**
 * Bounded Autoscaling Policy Evaluator (Feature 058).
 *
 * Pure policy evaluation library: validates policy bounds, controller state, concurrency lease,
 * metric observations (including optional sustained duration), and provider pricing before
 * emitting an idempotent target-state scaling decision.
 *
 * Installing/running a controller on a target, credential isolation, host-plan approvals, and
 * alerting are intentionally out of scope here and follow the controller ADR.
 */
import type { AuditLog } from "@opscrew/contracts";
import { canonicalJson, sha256Hex } from "@opscrew/core";
import {
  APP_SERVER,
  type AutoscaleMetric,
  type AutoscalePolicy,
  type AutoscalePolicyInput,
  AutoscalePolicySchema,
  ServerNameSchema,
} from "@opscrew/plan-schema";
import { z } from "zod";

/** Computes the canonical SHA-256 hash of an autoscaling policy. */
export function autoscalePolicyHash(policy: AutoscalePolicyInput): string {
  const valid = AutoscalePolicySchema.parse(policy);
  return sha256Hex(canonicalJson(valid));
}

/** Active concurrency lease preventing two concurrent evaluations from double-scaling. */
export const AutoscaleLeaseSchema = z.strictObject({
  holder: z.string().min(1),
  expiresAtMs: z.number().finite().nonnegative(),
});
export type AutoscaleLease = z.infer<typeof AutoscaleLeaseSchema>;

/** Runtime controller state validated before every evaluation. */
export const AutoscaleControllerStateSchema = z.strictObject({
  /** Currently active stateless copy server names (subset of `policy.statelessCopies`, never `app`). */
  activeStatelessCopies: z
    .array(ServerNameSchema)
    .refine((copies) => !copies.includes(APP_SERVER), {
      message: `activeStatelessCopies must not include primary "${APP_SERVER}"`,
    })
    .refine((copies) => new Set(copies).size === copies.length, {
      message: "activeStatelessCopies must not contain duplicate server names",
    }),
  /** Epoch ms of last completed scale action (undefined if none yet). */
  lastScaleAtMs: z.number().finite().nonnegative().optional(),
  /** Active lease held by an in-flight scale action, if any. */
  lease: AutoscaleLeaseSchema.optional(),
});
export type AutoscaleControllerState = z.infer<typeof AutoscaleControllerStateSchema>;

const MetricReadingObjectSchema = z.strictObject({
  value: z.number().finite().nonnegative(),
  sustainedSeconds: z.number().finite().nonnegative(),
});

/** Single metric observation: either a raw number (when `sustainedSeconds === 0`) or value + duration. */
export const MetricReadingSchema = z.union([
  z.number().finite().nonnegative(),
  MetricReadingObjectSchema,
]);
export type MetricReading = z.infer<typeof MetricReadingSchema>;

/** Live metric snapshot fed into the evaluator. */
export const AutoscaleMetricsSchema = z.strictObject({
  cpu_percent: MetricReadingSchema.optional(),
  memory_percent: MetricReadingSchema.optional(),
  request_latency_ms: MetricReadingSchema.optional(),
});
export type AutoscaleMetrics = z.infer<typeof AutoscaleMetricsSchema>;

const PerCopyPricingSchema = z.strictObject({
  billing: z.literal("per-copy").default("per-copy"),
  /** Cloud provider identifier whose rate was priced (carried into the decision). */
  provider: z.string().min(1),
  /** Server type / size identifier whose rate was priced (carried into the decision). */
  serverType: z.string().min(1),
  /** Positive monthly cost per additional copy server in the policy's currency. */
  unitMonthlyCost: z.number().finite().positive(),
  /** Non-negative fixed monthly baseline spend (non-scaling servers, LB, etc.). */
  fixedMonthlyCost: z.number().finite().nonnegative(),
  currency: z.enum(["EUR", "USD"]),
});

const KeptPoolPricingSchema = z.strictObject({
  billing: z.literal("kept"),
  /** Cloud provider identifier or `"own"` (carried into the decision). */
  provider: z.string().min(1),
  /** Server type / size identifier (carried into the decision). */
  serverType: z.string().min(1),
  /** Constant monthly total of the kept pool (0 allowed for own servers already paid for). */
  monthlyTotal: z.number().finite().nonnegative(),
  currency: z.enum(["EUR", "USD"]),
});

/**
 * Live pricing snapshot required to prove projected spend stays within `monthlyBudgetCap`
 * (ADR 0042 D8 & decided point 3):
 * - `billing: "per-copy"` (default): `fixedMonthlyCost + targetCopies * unitMonthlyCost`, refusing
 *   zero, negative, or non-finite unit costs.
 * - `billing: "kept"`: constant `monthlyTotal` for a kept server pool (0 allowed for own servers).
 * Only the hashed recipe sets `billing`, never the run.
 */
export const AutoscalePricingSchema = z.union([KeptPoolPricingSchema, PerCopyPricingSchema]);
export type AutoscalePricing = z.input<typeof AutoscalePricingSchema>;
export type ParsedAutoscalePricing = z.output<typeof AutoscalePricingSchema>;

export type AutoscaleDecision =
  | { action: "noop"; reason: string }
  | { action: "cooldown"; reason: string; retryAfterMs: number }
  | { action: "refused-state"; reason: string }
  | { action: "refused-budget"; reason: string; projectedMonthlyCost?: number }
  | {
      action: "scale-out";
      /** Idempotent total web copy target (primary `app` + `targetStatelessCopies.length`). */
      targetCopies: number;
      /** Exact set of stateless copy server names that should exist after this step. */
      targetStatelessCopies: string[];
      /** Specific named copy from `policy.statelessCopies` to add to reach `targetCopies`. */
      ensureCopy: string;
      /** Provider, server type, and billing mode that were priced for this decision. */
      billing: "per-copy" | "kept";
      provider: string;
      serverType: string;
      projectedMonthlyCost: number;
      leaseHolder: string;
      reason: string;
    }
  | {
      action: "scale-in";
      /** Idempotent total web copy target (primary `app` + `targetStatelessCopies.length`). */
      targetCopies: number;
      /** Exact set of stateless copy server names that should remain after this step. */
      targetStatelessCopies: string[];
      /** Specific owned stateless copy server to drain and remove (never `app`). */
      removeCopy: string;
      /** Ordered steps required before removing the copy. */
      steps: readonly ["drain-copy", "verify-drained", "remove-copy"];
      leaseHolder: string;
      reason: string;
    };

function readMetric(
  metrics: AutoscaleMetrics,
  metric: AutoscaleMetric,
): { value: number; sustainedSeconds: number } | undefined {
  const raw = metrics[metric];
  if (raw === undefined) return undefined;
  if (typeof raw === "number") return { value: raw, sustainedSeconds: 0 };
  return raw;
}

/**
 * Deterministically evaluates one autoscaling cycle against the policy bounds, validated state,
 * concurrency lease, cooldown, sustained trigger thresholds, and monthly budget cap.
 */
export function evaluateAutoscaleDecision(
  policy: AutoscalePolicyInput,
  state: AutoscaleControllerState,
  metrics: AutoscaleMetrics,
  pricing: AutoscalePricing,
  nowMs: number,
  lease?: AutoscaleLease,
): AutoscaleDecision {
  const valid = AutoscalePolicySchema.parse(policy);

  if (typeof nowMs !== "number" || !Number.isFinite(nowMs) || nowMs < 0) {
    return {
      action: "refused-state",
      reason: "Current timestamp (nowMs) is not a finite non-negative number.",
    };
  }

  const parsedState = AutoscaleControllerStateSchema.safeParse(state);
  if (!parsedState.success) {
    return {
      action: "refused-state",
      reason: `Invalid autoscaler state: ${parsedState.error.issues.map((i) => `${i.path.join(".") || "state"}: ${i.message}`).join("; ")}.`,
    };
  }
  const validState = parsedState.data;

  const allowedCopies = new Set(valid.statelessCopies);
  const unowned = validState.activeStatelessCopies.filter((name) => !allowedCopies.has(name));
  if (unowned.length > 0) {
    return {
      action: "refused-state",
      reason: `Active copies include server(s) outside policy.statelessCopies: ${unowned.join(", ")}.`,
    };
  }

  const parsedMetrics = AutoscaleMetricsSchema.safeParse(metrics);
  if (!parsedMetrics.success) {
    return {
      action: "refused-state",
      reason: `Invalid metric observation: ${parsedMetrics.error.issues.map((i) => `${i.path.join(".") || "metrics"}: ${i.message}`).join("; ")}.`,
    };
  }
  const validMetrics = parsedMetrics.data;

  // Enforce active lease owned by another concurrent evaluator.
  if (validState.lease !== undefined && nowMs < validState.lease.expiresAtMs) {
    if (lease === undefined || validState.lease.holder !== lease.holder) {
      return {
        action: "cooldown",
        reason: `Another scale action holds the active lease (${validState.lease.holder}).`,
        retryAfterMs: validState.lease.expiresAtMs - nowMs,
      };
    }
  }

  // Enforce cooldown since last scale action.
  if (validState.lastScaleAtMs !== undefined) {
    const elapsedMs = nowMs - validState.lastScaleAtMs;
    const cooldownMs = valid.cooldownSeconds * 1000;
    if (!Number.isFinite(elapsedMs) || elapsedMs < 0) {
      return {
        action: "refused-state",
        reason: "Controller lastScaleAtMs is in the future or non-finite.",
      };
    }
    if (elapsedMs < cooldownMs) {
      return {
        action: "cooldown",
        reason: `Cooldown active (${Math.ceil((cooldownMs - elapsedMs) / 1000)}s remaining of ${valid.cooldownSeconds}s).`,
        retryAfterMs: cooldownMs - elapsedMs,
      };
    }
  }

  const currentCopies = 1 + validState.activeStatelessCopies.length;

  // Require a valid, non-expired caller lease for any mutating scale decision.
  const parsedLease = lease !== undefined ? AutoscaleLeaseSchema.safeParse(lease) : undefined;
  const activeCallerLease =
    parsedLease?.success && parsedLease.data.expiresAtMs > nowMs ? parsedLease.data : undefined;

  // Scale-out if ANY trigger crosses scaleOutAbove and meets its sustainedSeconds duration.
  const hotTrigger = valid.triggers.find((t) => {
    const obs = readMetric(validMetrics, t.metric);
    return (
      obs !== undefined && obs.value > t.scaleOutAbove && obs.sustainedSeconds >= t.sustainedSeconds
    );
  });
  if (hotTrigger !== undefined) {
    if (currentCopies >= valid.maxCopies) {
      return {
        action: "noop",
        reason: `Already at maxCopies (${valid.maxCopies}); keeping copy count at ${currentCopies}.`,
      };
    }
    const nextCopy = valid.statelessCopies.find(
      (name) => !validState.activeStatelessCopies.includes(name),
    );
    if (nextCopy === undefined) {
      return {
        action: "noop",
        reason: "All declared statelessCopies are already active.",
      };
    }
    if (activeCallerLease === undefined) {
      return {
        action: "refused-state",
        reason: "A valid non-expired concurrency lease is required before scaling out.",
      };
    }

    const parsedPricing = AutoscalePricingSchema.safeParse(pricing);
    if (!parsedPricing.success || parsedPricing.data.currency !== valid.monthlyBudgetCap.currency) {
      return {
        action: "refused-budget",
        reason: `Refusing to scale out: valid pricing (billing: "per-copy" with positive unitMonthlyCost, or billing: "kept" with non-negative monthlyTotal) in ${valid.monthlyBudgetCap.currency} is required to check against monthlyBudgetCap (${valid.monthlyBudgetCap.amount} ${valid.monthlyBudgetCap.currency}).`,
      };
    }
    const priced = parsedPricing.data;
    const targetCopies = Math.min(valid.maxCopies, currentCopies + 1);
    const projectedMonthlyCost =
      priced.billing === "kept"
        ? priced.monthlyTotal
        : priced.fixedMonthlyCost + targetCopies * priced.unitMonthlyCost;
    if (
      !Number.isFinite(projectedMonthlyCost) ||
      projectedMonthlyCost > valid.monthlyBudgetCap.amount
    ) {
      return {
        action: "refused-budget",
        ...(Number.isFinite(projectedMonthlyCost) ? { projectedMonthlyCost } : {}),
        reason: `Projected monthly spend (${Number.isFinite(projectedMonthlyCost) ? projectedMonthlyCost.toFixed(2) : "non-finite"} ${valid.monthlyBudgetCap.currency}) exceeds monthlyBudgetCap (${valid.monthlyBudgetCap.amount} ${valid.monthlyBudgetCap.currency}).`,
      };
    }
    const obs = readMetric(validMetrics, hotTrigger.metric);
    const targetStatelessCopies = [...validState.activeStatelessCopies, nextCopy];
    return {
      action: "scale-out",
      targetCopies,
      targetStatelessCopies,
      ensureCopy: nextCopy,
      billing: priced.billing,
      provider: priced.provider,
      serverType: priced.serverType,
      projectedMonthlyCost,
      leaseHolder: activeCallerLease.holder,
      reason: `${hotTrigger.metric} (${obs?.value}) exceeded ${hotTrigger.scaleOutAbove}; target copies = ${targetCopies} (ensure ${nextCopy} on ${priced.provider} ${priced.serverType}, ${priced.billing}) within budget cap.`,
    };
  }

  // Scale-in ONLY when EVERY configured trigger is reported, below scaleInBelow, and sustained.
  const allCool = valid.triggers.every((t) => {
    const obs = readMetric(validMetrics, t.metric);
    return (
      obs !== undefined && obs.value < t.scaleInBelow && obs.sustainedSeconds >= t.sustainedSeconds
    );
  });
  if (allCool) {
    if (!valid.allowScaleInRemoval) {
      return {
        action: "noop",
        reason: "Metrics are cool, but allowScaleInRemoval is false in the policy.",
      };
    }
    if (currentCopies <= valid.minCopies || validState.activeStatelessCopies.length === 0) {
      return {
        action: "noop",
        reason: `Already at minCopies (${valid.minCopies}); keeping copy count at ${currentCopies}.`,
      };
    }
    if (activeCallerLease === undefined) {
      return {
        action: "refused-state",
        reason: "A valid non-expired concurrency lease is required before scaling in.",
      };
    }
    const removeCopy = validState.activeStatelessCopies.at(-1);
    if (removeCopy === undefined) {
      return {
        action: "noop",
        reason: "No removable stateless copy is active.",
      };
    }
    const targetStatelessCopies = validState.activeStatelessCopies.slice(0, -1);
    const targetCopies = 1 + targetStatelessCopies.length;
    return {
      action: "scale-in",
      targetCopies,
      targetStatelessCopies,
      removeCopy,
      steps: ["drain-copy", "verify-drained", "remove-copy"],
      leaseHolder: activeCallerLease.holder,
      reason: `All configured triggers below scale-in thresholds; target copies = ${targetCopies} (drain and remove ${removeCopy}).`,
    };
  }

  return {
    action: "noop",
    reason: "Metrics within steady band or not yet sustained across all triggers.",
  };
}

/**
 * Appends an autoscaling action or refusal to OpsCrew's audit log.
 * No-op evaluations are intentionally not logged so the audit log stays signal-only.
 */
export async function recordAutoscaleAudit(
  audit: AuditLog,
  policy: AutoscalePolicy,
  decision: AutoscaleDecision,
): Promise<void> {
  if (decision.action === "noop") return;
  await audit.append({
    kind: "provider-call",
    actor: "opscrew",
    action: `autoscale:${decision.action}`,
    target: `${policy.app}:${policy.environment}`,
    decision: decision.action === "scale-out" || decision.action === "scale-in" ? "allow" : "deny",
    detail: decision.reason,
  });
}
