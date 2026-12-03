/**
 * Ordered, reversible managed cloud load balancer cutover in `opscrew provision` (Feature 058
 * Wave A, Constitution I):
 * - Moving to a managed LB: `prepare` (create LB alongside, DNS stays on `app`) → read-only
 *   provider target health gate → `active` (move DNS to LB, retire front-server edge balancing).
 * - Moving away (`kind: "edge"` or removed): `rollback` (restore DNS and front-server edge
 *   balancing while LB stays alive) → `edge` (remove the idle LB via approved destroy plan).
 *
 * Each step is an ordinary plan approved by its SHA-256 hash.
 */
import type { LoadBalancerHealth } from "@opscrew/contracts";
import { OpsCrewError, plural } from "@opscrew/core";
import { effectiveLoadBalancerStage, usesManagedLoadBalancer } from "@opscrew/iac-templates";
import { type DeployPlan, isCloudProvider } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { vpsConnector } from "../providers";
import type { ProvisionServices } from "./types";

export type LoadBalancerStage = "prepare" | "active" | "rollback" | "edge";
export type RecordedLoadBalancer = NonNullable<DeployPlan["deployment"]["loadBalancer"]>;

/**
 * The first infrastructure stage `opscrew provision` runs for `plan`:
 * - `"prepare"` when `kind: "provider"` and no LB is active yet (never cuts over DNS in one step);
 * - `"active"` when `kind: "provider"` and the LB is already active;
 * - `"rollback"` when removing an active managed LB (`kind !== "provider"` while `deployment.loadBalancer.stage === "active"`);
 * - `"edge"` when no managed LB is configured (or after `"prepare"`/`"rollback"` when removing it).
 */
export function loadBalancerFirstStage(plan: DeployPlan): LoadBalancerStage {
  const recorded = plan.deployment.loadBalancer;
  if (!usesManagedLoadBalancer(plan) && recorded?.stage === "prepare") {
    // DNS never moved to the LB, so we can remove the idle LB directly without a DNS rollback step.
    return "edge";
  }
  return effectiveLoadBalancerStage(plan);
}

/**
 * The follow-up stage that runs after `firstStage` succeeds (each as its own hash-approved plan),
 * or `undefined` when one stage is sufficient.
 */
export function loadBalancerSecondStage(
  plan: DeployPlan,
  firstStage: LoadBalancerStage,
): "active" | "edge" | undefined {
  if (usesManagedLoadBalancer(plan) && firstStage === "prepare") return "active";
  if (!usesManagedLoadBalancer(plan) && firstStage === "rollback") return "edge";
  return undefined;
}

/** Builds the `deployment.loadBalancer` record to persist after `stage` completes (`undefined` clears it). */
export function recordedLoadBalancer(
  plan: DeployPlan,
  stage: LoadBalancerStage,
  id: string | undefined,
): RecordedLoadBalancer | undefined {
  if (stage === "edge") return undefined;
  const resolvedId = id ?? plan.deployment.loadBalancer?.id;
  if (resolvedId === undefined || resolvedId === "") return undefined;
  const lb = plan.scaling?.loadBalancer;
  const prev = plan.deployment.loadBalancer;
  const size = (lb?.kind === "provider" ? lb.size : undefined) ?? prev?.size;
  const policy = (lb?.kind === "provider" ? lb.policy : undefined) ?? prev?.policy;
  const interval =
    (lb?.kind === "provider" ? lb.healthCheckIntervalSeconds : undefined) ??
    prev?.healthCheckIntervalSeconds;
  return {
    id: resolvedId,
    stage,
    ...(size !== undefined ? { size } : {}),
    ...(policy !== undefined ? { policy } : {}),
    ...(interval !== undefined ? { healthCheckIntervalSeconds: interval } : {}),
  };
}

/** Returns `plan` with `deployment.loadBalancer` updated (or removed when `recorded` is undefined). */
export function withLoadBalancerRecord(
  plan: DeployPlan,
  recorded: RecordedLoadBalancer | undefined,
): DeployPlan {
  const { loadBalancer: _prev, ...rest } = plan.deployment;
  return {
    ...plan,
    deployment: {
      ...rest,
      ...(recorded !== undefined ? { loadBalancer: recorded } : {}),
    },
  };
}

/**
 * Health gate between `"prepare"` and `"active"`: reads live target health from the provider's API
 * and refuses to cut over DNS unless every web target is healthy. Keeps DNS safely on the front
 * server when any target is unhealthy or unknown.
 */
export async function verifyLoadBalancerHealthy(
  deps: PhaseDeps,
  plan: DeployPlan,
  loadBalancerId: string | undefined,
  services: ProvisionServices,
  command: string,
): Promise<LoadBalancerHealth> {
  if (loadBalancerId === undefined || loadBalancerId === "") {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "OpsCrew created the managed load balancer, but could not read its load_balancer_id output from state, so DNS was kept on the front server.",
      { hint: `Check the infrastructure state and run \`${command}\` again.` },
    );
  }
  const api =
    services.loadBalancers ??
    services.provider?.loadBalancers ??
    (isCloudProvider(plan.target.provider)
      ? vpsConnector(plan.target.provider, deps).loadBalancers
      : undefined);
  if (api === undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `OpsCrew cannot verify managed load balancer health on "${plan.target.provider}" because no load balancer API is available; DNS was kept on the front server.`,
      {
        hint: `Check that your provider API token is set and run \`${command}\` again.`,
      },
    );
  }
  deps.reporter.step("Checking managed load balancer target health before DNS cutover");
  const health = await api.health(loadBalancerId);
  if (!health.allHealthy) {
    const unhealthy = health.targets.filter((t) => !t.healthy);
    const detail =
      health.targets.length === 0
        ? `no targets reported (load balancer status: ${health.status})`
        : unhealthy.map((t) => `${t.targetId} (${t.status})`).join(", ");
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `Managed load balancer ${loadBalancerId} is not ready for DNS cutover (${detail}). DNS remains on the front server.`,
      {
        hint: `Ensure app-proxy is serving ${plan.app.healthPath} on port 18090 on every web server and wait for health checks to pass, then run \`${command}\` again to complete cutover.`,
      },
    );
  }
  deps.reporter.success(
    `Managed load balancer ${loadBalancerId} reports all ${plural(health.targets.length, "target")} healthy.`,
  );
  return health;
}

/** Human-readable approval note describing the load balancer cutover stage being applied. */
export function loadBalancerApprovalNote(
  stage: LoadBalancerStage,
  hasFollowUp: boolean,
): string | undefined {
  if (stage === "prepare") {
    return hasFollowUp
      ? "Managed load balancer cutover step 1 of 2 (prepare): creates the load balancer and private-network/firewall attachments while DNS stays on the front server. DNS cutover runs in a second approved plan after every target passes health checks."
      : undefined;
  }
  if (stage === "active") {
    return "Managed load balancer cutover step 2 of 2 (active): moves DNS records to the healthy managed load balancer and retires front-server-only balancing.";
  }
  if (stage === "rollback") {
    return "Managed load balancer removal step 1 of 2 (rollback): restores DNS and front-server edge balancing to the front server while keeping the load balancer alive during DNS propagation. Removal runs in a second approved plan.";
  }
  return undefined;
}
