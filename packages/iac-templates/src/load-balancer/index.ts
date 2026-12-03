/**
 * Registry-driven managed load balancer module renderer and cost estimator (Feature 058 Wave A).
 *
 * Reads provider load balancer capabilities and vendored HCL modules strictly from
 * `@opscrew/providers` (`CLOUD_PROVIDER_DECLARATIONS` / `cloudProvider(id)`) and
 * `@opscrew/edge-providers` (`edgeProvider("cloudflare")`). Zero provider IDs are branched on here.
 */
import { CLOUD_PROVIDER_DECLARATIONS, type Currency } from "@opscrew/contracts";
import { OpsCrewError, orText } from "@opscrew/core";
import { edgeProvider } from "@opscrew/edge-providers";
import { type DeployPlan, webServers } from "@opscrew/plan-schema";
import { cloudProvider } from "@opscrew/providers";
import { besideInfraDir } from "../infra/hcl";
import type { RenderedFile } from "../types";

/** Baseline monthly cost shown in `opscrew design` before approving a managed load balancer. */
export interface ManagedLoadBalancerCost {
  kind: "provider" | "cloudflare";
  providerName: string;
  size: string;
  priceKey: string;
  monthlyAmount: number;
  currency: Currency;
  note: string;
}

/**
 * Computes the baseline monthly price for `plan.scaling.loadBalancer` when `kind` is `"provider"`
 * or `"cloudflare"` (`undefined` for `"edge"` or when no managed LB is configured).
 */
export function managedLoadBalancerCost(plan: DeployPlan): ManagedLoadBalancerCost | undefined {
  const lb = plan.scaling?.loadBalancer;
  if (lb === undefined || lb.kind === "edge") return undefined;

  if (lb.kind === "cloudflare") {
    const cf = edgeProvider("cloudflare");
    const cap = cf.capabilities.loadBalancing;
    if (cap === undefined) return undefined;
    const origins = Math.max(2, webServers(plan).length);
    const extraOrigins = Math.max(0, origins - 2);
    return {
      kind: "cloudflare",
      providerName: cf.displayName,
      size: `${origins}-origins`,
      priceKey: "cloudflare-load-balancer",
      monthlyAmount: cap.baseMonthlyUsd + extraOrigins * cap.perAdditionalOriginUsd,
      currency: "USD",
      note: `${cf.displayName} Load Balancing ($${cap.baseMonthlyUsd}/mo base for 2 origins + $${cap.perAdditionalOriginUsd}/mo per additional origin, excluding usage add-ons).`,
    };
  }

  const decl = CLOUD_PROVIDER_DECLARATIONS.find((d) => d.id === plan.target.provider);
  const cap = decl?.loadBalancer;
  if (decl === undefined || cap === undefined) return undefined;
  const provider = cloudProvider(plan.target.provider);
  const size = lb.size ?? cap.defaultSize;
  const numericMultiplier = /^\d+$/.test(size) ? Math.max(1, Number.parseInt(size, 10)) : 1;
  return {
    kind: "provider",
    providerName: provider.displayName,
    size,
    priceKey: cap.priceKey,
    monthlyAmount: cap.monthlyPrice * numericMultiplier,
    currency: cap.currency,
    note: `${provider.displayName} managed load balancer (${size}; live provider pricing takes precedence when available).`,
  };
}

/**
 * Renders the vendored Terraform/OpenTofu load balancer module files for `plan` under
 * `<modulesDir>/<module.name>/*` when `plan.scaling.loadBalancer.kind` is `"provider"` or
 * `"cloudflare"`. Returns an empty array for `"edge"` or plans without a managed LB.
 */
export function renderManagedLoadBalancerFiles(plan: DeployPlan): RenderedFile[] {
  const lb = plan.scaling?.loadBalancer;
  if (lb === undefined || lb.kind === "edge") return [];
  const modulesDir = besideInfraDir(plan, "modules");

  if (lb.kind === "cloudflare") {
    const cf = edgeProvider("cloudflare");
    const mod = cf.capabilities.loadBalancing?.module;
    if (mod === undefined) {
      throw new OpsCrewError(
        "INVALID_INPUT",
        `${cf.displayName} does not ship a managed load balancer module.`,
      );
    }
    return Object.entries(mod.files)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([file, content]) => ({
        path: `${modulesDir}/${mod.name}/${file}`,
        kind: "infra" as const,
        content,
      }));
  }

  const provider = cloudProvider(plan.target.provider);
  const mod = provider.terraform.loadBalancerModule;
  if (mod === undefined) {
    const supported = CLOUD_PROVIDER_DECLARATIONS.filter((d) => d.loadBalancer !== undefined).map(
      (d) => d.id,
    );
    throw new OpsCrewError(
      "INVALID_INPUT",
      `${provider.displayName} does not ship a managed cloud load balancer module in OpsCrew.`,
      {
        hint: `Providers with managed load balancers are ${orText(supported)}, or switch scaling.loadBalancer.kind to "edge" or "cloudflare".`,
      },
    );
  }
  return Object.entries(mod.files)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([file, content]) => ({
      path: `${modulesDir}/${mod.name}/${file}`,
      kind: "infra" as const,
      content,
    }));
}
