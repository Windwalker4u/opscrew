/**
 * Policy input schemas for bounded autoscaling and one-time crash-loop rollback (Feature 058).
 *
 * These schemas are NOT attached to `DeployPlanSchema` yet: `opscrew/plan.yaml` must not accept
 * fields that have no installed controller behind them. They live here as the single source of
 * truth imported by `@opscrew/agents`'s policy evaluators until the controller ADR and host-plan
 * installers land.
 */
import { z } from "zod";
import { APP_SERVER, ServerNameSchema } from "./components";
import { replicasOn, servicesOn } from "./placement";
import { AppNameSchema, type DeployPlan, EnvironmentNameSchema } from "./plan";

/** Conservative default cooldown (seconds) between scaling actions. */
export const DEFAULT_AUTOSCALE_COOLDOWN_SECONDS = 300;

/** Default duration (seconds) a metric must stay past a threshold before triggering. */
export const DEFAULT_TRIGGER_SUSTAINED_SECONDS = 60;

/** Supported autoscaling trigger metrics. */
export const AUTOSCALE_METRICS = ["cpu_percent", "memory_percent", "request_latency_ms"] as const;
export type AutoscaleMetric = (typeof AUTOSCALE_METRICS)[number];

/**
 * Immutable OCI image reference pinned by SHA-256 digest (`<repository>@sha256:<64 hex>`).
 * Rejects floating tags such as `repo:latest` and any whitespace or control characters.
 */
export const PinnedReleaseDigestSchema = z
  .string()
  .regex(
    /^[a-z0-9](?:[a-z0-9._/-]*[a-z0-9])?@sha256:[0-9a-f]{64}$/,
    "must be a pinned OCI image digest (<repository>@sha256:<64 lowercase hex>)",
  );
export type PinnedReleaseDigest = z.infer<typeof PinnedReleaseDigestSchema>;

/** Extracts the image repository before `@sha256:` from a validated {@link PinnedReleaseDigest}. */
export function imageRepositoryOf(digest: PinnedReleaseDigest): string {
  return digest.slice(0, digest.indexOf("@sha256:"));
}

/** The GHCR label that names an environment's previous known-good release (ADR 0023 D4). */
export function previousReleaseTag(environment: string): string {
  return `opscrew-${environment}-previous`;
}

/** Metric trigger pair (scale out above `scaleOutAbove`, scale in below `scaleInBelow`). */
export const MetricTriggerSchema = z
  .strictObject({
    metric: z.enum(AUTOSCALE_METRICS),
    scaleOutAbove: z.number().finite().positive(),
    scaleInBelow: z.number().finite().nonnegative(),
    /** Minimum consecutive seconds the metric must stay past the threshold (0 = immediate). */
    sustainedSeconds: z.number().int().min(0).max(3600).default(DEFAULT_TRIGGER_SUSTAINED_SECONDS),
  })
  .refine((t) => t.scaleInBelow < t.scaleOutAbove, {
    path: ["scaleInBelow"],
    message: "scaleInBelow must be strictly lower than scaleOutAbove to prevent oscillation",
  });
export type MetricTrigger = z.infer<typeof MetricTriggerSchema>;
export type MetricTriggerInput = z.input<typeof MetricTriggerSchema>;

/**
 * Policy input for the bounded autoscaling evaluator.
 *
 * `statelessCopies` lists the named extra copy servers this policy owns (never `app`, and validated
 * against `plan.app.servers` and non-service servers via {@link validateAutoscalePolicyForPlan}).
 * Total capacity is bounded by `1 + statelessCopies.length` (primary `app` plus the stateless pool).
 */
export const AutoscalePolicySchema = z
  .strictObject({
    app: AppNameSchema,
    environment: EnvironmentNameSchema,
    statelessCopies: z
      .array(ServerNameSchema)
      .min(1, "statelessCopies must name at least one stateless copy server")
      .refine((copies) => !copies.includes(APP_SERVER), {
        message: `statelessCopies must not include the primary "${APP_SERVER}" server`,
      })
      .refine((copies) => new Set(copies).size === copies.length, {
        message: "statelessCopies must not contain duplicate server names",
      }),
    minCopies: z.number().int().min(1).max(50),
    maxCopies: z.number().int().min(2).max(50),
    cooldownSeconds: z
      .number()
      .int()
      .min(60)
      .max(86_400)
      .default(DEFAULT_AUTOSCALE_COOLDOWN_SECONDS),
    triggers: z
      .array(MetricTriggerSchema)
      .min(1)
      .max(5)
      .refine((ts) => new Set(ts.map((t) => t.metric)).size === ts.length, {
        message: "triggers must not repeat the same metric",
      }),
    monthlyBudgetCap: z.strictObject({
      amount: z.number().finite().positive(),
      currency: z.enum(["EUR", "USD"]),
    }),
    allowScaleInRemoval: z.boolean().default(false),
  })
  .refine((r) => r.maxCopies > r.minCopies, {
    path: ["maxCopies"],
    message: "maxCopies must be greater than minCopies",
  })
  .refine((r) => r.maxCopies <= 1 + r.statelessCopies.length, {
    path: ["maxCopies"],
    message:
      "maxCopies cannot exceed 1 + statelessCopies.length (the primary app server plus declared stateless copies)",
  });
export type AutoscalePolicy = z.infer<typeof AutoscalePolicySchema>;
export type AutoscalePolicyInput = z.input<typeof AutoscalePolicySchema>;

/** Policy input for the one-time crash-loop auto-rollback evaluator. */
export const CrashLoopRollbackPolicySchema = z.strictObject({
  app: AppNameSchema,
  environment: EnvironmentNameSchema,
  /** Minimum container restarts inside the observation window before triggering rollback. */
  restartThreshold: z.number().int().min(2).max(20).default(3),
  /** Post-deploy observation window in seconds (60s..3600s). */
  observationWindowSeconds: z.number().int().min(60).max(3600).default(300),
  /** Declared source used to resolve the previous known-good release digest. */
  previousReleaseSource: z
    .enum(["opscrew-previous-tag", "recorded-digest"])
    .default("opscrew-previous-tag"),
});
export type CrashLoopRollbackPolicy = z.infer<typeof CrashLoopRollbackPolicySchema>;
export type CrashLoopRollbackPolicyInput = z.input<typeof CrashLoopRollbackPolicySchema>;

/** Checks an {@link AutoscalePolicy} against a concrete {@link DeployPlan}. */
export function checkAutoscalePolicyForPlan(
  policy: AutoscalePolicyInput,
  plan: Pick<DeployPlan, "app" | "services" | "servers" | "storage" | "move">,
): { ok: true; policy: AutoscalePolicy } | { ok: false; issues: string[] } {
  const parsed = AutoscalePolicySchema.safeParse(policy);
  if (!parsed.success) {
    return {
      ok: false,
      issues: parsed.error.issues.map((i) => `${i.path.join(".") || "policy"}: ${i.message}`),
    };
  }
  const issues: string[] = [];
  if (plan.storage?.sqlite !== undefined) {
    issues.push("statelessCopies: cannot autoscale an app with local SQLite storage");
  }
  if (plan.storage?.files !== undefined) {
    issues.push(
      "statelessCopies: cannot autoscale an app with a local kept folder (storage.files)",
    );
  }
  const webCopies = new Set(plan.app.servers ?? []);
  for (const server of parsed.data.statelessCopies) {
    if (!webCopies.has(server)) {
      issues.push(
        `statelessCopies: "${server}" is not declared in app.servers (${[...webCopies].join(", ") || "none"})`,
      );
      continue;
    }
    const hostedServices = servicesOn(plan, server);
    if (hostedServices.length > 0) {
      issues.push(
        `statelessCopies: "${server}" hosts stateful service(s) (${hostedServices.map((s) => s.name).join(", ")}) and cannot be managed as a stateless copy`,
      );
    }
    const hostedReplicas = replicasOn(plan, server);
    if (hostedReplicas.length > 0) {
      issues.push(
        `statelessCopies: "${server}" hosts database replica(s) (${hostedReplicas.map((r) => r.name).join(", ")}) and cannot be managed as a stateless copy`,
      );
    }
  }
  if (issues.length > 0) {
    return { ok: false, issues };
  }
  return { ok: true, policy: parsed.data };
}

/** Validates an {@link AutoscalePolicy} against a concrete {@link DeployPlan}, throwing on any mismatch. */
export function validateAutoscalePolicyForPlan(
  policy: AutoscalePolicyInput,
  plan: Pick<DeployPlan, "app" | "services" | "servers" | "storage" | "move">,
): AutoscalePolicy {
  const result = checkAutoscalePolicyForPlan(policy, plan);
  if (!result.ok) {
    throw new Error(`Invalid autoscaling policy for plan: ${result.issues.join("; ")}`);
  }
  return result.policy;
}
