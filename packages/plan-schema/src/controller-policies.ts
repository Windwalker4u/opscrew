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
import { onOneServer } from "./enums";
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

/**
 * Pure facts checked before installing a version 1 scaling controller on a target (ADR 0042 D3,
 * D4, D7, D8, and decided point 4).
 */
export interface ControllerInstallFacts {
  /** Autoscaling policy being installed (omit when installing crash-loop rollback alone). */
  autoscale?: AutoscalePolicyInput;
  /** Crash-loop rollback policy being installed (omit when installing autoscaling alone). */
  crashLoop?: CrashLoopRollbackPolicyInput;
  /** Other apps detected on `app` or any server in `statelessCopies` (D4 isolation check). */
  otherApps?: readonly string[];
  /** True when pull-request previews of another environment share `app` or a copy server (D4). */
  sharedWithPreviews?: boolean;
  /** True when another app's self-hosted runner runs on `app` or a copy server (D4). */
  otherAppRunner?: boolean;
  /** True when the copy-control key's public half appears outside this app's copies or without its forced command (D4). */
  copyKeyMisplaced?: boolean;
  /**
   * Whether an alert path is active for this environment (D7: 017's check with its key on the
   * server, or 046's server reports). Defaults to `plan.observability?.check?.enabled === true`.
   */
  hasAlertPath?: boolean;
  /**
   * Load balancer kind for this environment (`"edge"`, `"provider"`, or `"cloudflare"`).
   * Version 1 autoscaling supports `"edge"` only (D3).
   */
  loadBalancerKind?: "edge" | "provider" | "cloudflare";
  /**
   * Monthly total of the whole kept pool (every server in the environment, running or not), in the
   * policy's currency (0 for own servers already paid for), checked against `monthlyBudgetCap` (D8).
   */
  fullPoolMonthlyCost?: { amount: number; currency: "EUR" | "USD" };
}

/**
 * Checks every ADR 0042 version 1 install precondition for a plan and its inspected facts:
 * - target kind (single/multi-server Linux targets only; home server allows crash-loop only);
 * - no preview environment;
 * - D4 isolation: no shared server (`target.shares` or `otherApps`), no shared previews, no other
 *   app's runner, no misplaced copy-control key;
 * - D7 alert path required;
 * - D7 crash-loop policy valid and no `opscrew-previous-tag` on a server target;
 * - D3/D8/point 4 autoscaler policy valid against plan, `edge` load balancer only, no unmeasured
 *   `request_latency_ms` trigger, and full kept pool monthly cost within `monthlyBudgetCap`.
 *
 * Returns an empty array when installation is allowed, or one plain-English refusal per issue.
 */
export function controllerInstallIssues(
  plan: Pick<
    DeployPlan,
    "app" | "target" | "services" | "servers" | "storage" | "move" | "environment" | "observability"
  >,
  facts: ControllerInstallFacts,
): string[] {
  if (facts.autoscale === undefined && facts.crashLoop === undefined) {
    return ["Specify at least one controller policy (autoscale or crashLoop) to check."];
  }

  const issues: string[] = [];
  const isServer = onOneServer(plan.target.provider);
  const isHomeServer = plan.target.provider === "own" && plan.target.home !== undefined;
  const isSharedServer = plan.target.provider === "own" && plan.target.shares !== undefined;

  // D4: target kind
  if (!isServer) {
    issues.push(
      `Autonomous scaling controllers only run on a cloud server OpsCrew created or your own Linux server (not ${plan.target.provider}).`,
    );
  } else if (isHomeServer && facts.autoscale !== undefined) {
    issues.push(
      "A home server can run crash-loop rollback, but not the autoscaler (home hosting supports one server only).",
    );
  }

  // D4: preview environments
  if (plan.environment?.previews !== undefined) {
    issues.push("Autonomous controllers cannot be installed in a preview environment.");
  }

  // D4: isolation on `app` and copy servers
  if (isSharedServer) {
    issues.push(
      "Cannot install an autonomous controller on a shared server (target.shares): Docker access reaches every container on the host.",
    );
  }
  const others = (facts.otherApps ?? []).filter((name) => name.trim().length > 0);
  if (others.length > 0) {
    issues.push(
      `Cannot install an autonomous controller on a server shared with other app(s) (${others.join(", ")}): Docker access reaches every container on the host.`,
    );
  }
  if (facts.sharedWithPreviews === true) {
    issues.push(
      "Cannot install an autonomous controller on a server shared with pull-request previews.",
    );
  }
  if (facts.otherAppRunner === true) {
    issues.push(
      "Cannot install an autonomous controller on a server running another app's deploy runner.",
    );
  }
  if (facts.copyKeyMisplaced === true) {
    issues.push(
      "The copy-control SSH key is installed outside this app's copy servers or without its forced command.",
    );
  }

  // D7: alert path required
  const hasAlertPath = facts.hasAlertPath ?? plan.observability?.check?.enabled === true;
  if (!hasAlertPath) {
    issues.push(
      "An alert path (scheduled check with its check key on the server, or server uptime reports) is required before installing an autonomous controller.",
    );
  }

  // D7: crash-loop rollback checks
  if (facts.crashLoop !== undefined) {
    const parsedCrashLoop = CrashLoopRollbackPolicySchema.safeParse(facts.crashLoop);
    if (!parsedCrashLoop.success) {
      for (const issue of parsedCrashLoop.error.issues) {
        issues.push(`crashLoop.${issue.path.join(".") || "policy"}: ${issue.message}`);
      }
    } else if (isServer && parsedCrashLoop.data.previousReleaseSource === "opscrew-previous-tag") {
      issues.push(
        'crashLoop.previousReleaseSource: "opscrew-previous-tag" is not supported on a server target because reading the registry would require a registry credential on the server; use "recorded-digest".',
      );
    }
  }

  // D3, D8 & decided point 4: autoscaler version 1 checks
  if (facts.autoscale !== undefined) {
    const checked = checkAutoscalePolicyForPlan(facts.autoscale, plan);
    if (!checked.ok) {
      issues.push(...checked.issues);
    } else {
      const policy = checked.policy;
      if (facts.loadBalancerKind !== undefined && facts.loadBalancerKind !== "edge") {
        issues.push(
          `Version 1 autoscaling only supports the edge load balancer (not ${facts.loadBalancerKind}), because ${facts.loadBalancerKind} load balancer members are managed in OpenTofu state.`,
        );
      }
      if (policy.triggers.some((t) => t.metric === "request_latency_ms")) {
        issues.push(
          'Version 1 autoscaling cannot measure "request_latency_ms"; use "cpu_percent" or "memory_percent".',
        );
      }
      if (facts.fullPoolMonthlyCost === undefined) {
        issues.push(
          `The kept pool's full monthly cost in ${policy.monthlyBudgetCap.currency} is required to verify it fits monthlyBudgetCap (${policy.monthlyBudgetCap.amount} ${policy.monthlyBudgetCap.currency}).`,
        );
      } else if (
        !Number.isFinite(facts.fullPoolMonthlyCost.amount) ||
        facts.fullPoolMonthlyCost.amount < 0
      ) {
        issues.push("The kept pool's full monthly cost must be a finite non-negative amount.");
      } else if (facts.fullPoolMonthlyCost.currency !== policy.monthlyBudgetCap.currency) {
        issues.push(
          `The kept pool's full monthly cost currency (${facts.fullPoolMonthlyCost.currency}) does not match monthlyBudgetCap (${policy.monthlyBudgetCap.currency}).`,
        );
      } else if (facts.fullPoolMonthlyCost.amount > policy.monthlyBudgetCap.amount) {
        issues.push(
          `The kept pool's full monthly cost (${facts.fullPoolMonthlyCost.amount.toFixed(2)} ${facts.fullPoolMonthlyCost.currency}) exceeds monthlyBudgetCap (${policy.monthlyBudgetCap.amount} ${policy.monthlyBudgetCap.currency}).`,
        );
      }
    }
  }

  return issues;
}
