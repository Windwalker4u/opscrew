/**
 * Registry-driven managed load balancer module renderer, root-module wiring, ordered cutover
 * planner, and dated per-size cost estimator (Feature 058 Wave A).
 *
 * Reads provider load balancer capabilities and vendored HCL modules strictly from
 * `@opscrew/providers` (`CLOUD_PROVIDER_DECLARATIONS` / `cloudProvider(id)`) and
 * `@opscrew/edge-providers` (`edgeProvider("cloudflare")`). Zero provider IDs are branched on here.
 */
import { CLOUD_PROVIDER_DECLARATIONS, type Currency } from "@opscrew/contracts";
import { OpsCrewError, orText } from "@opscrew/core";
import { edgeProvider } from "@opscrew/edge-providers";
import { APP_SERVER, type DeployPlan, isCloudProvider, webServers } from "@opscrew/plan-schema";
import { cloudProvider } from "@opscrew/providers";
import { accountId } from "../infra/cloudflare";
import { besideInfraDir, moduleBlock, output, type VariableSpec } from "../infra/hcl";
import type { RenderContext, RenderedFile } from "../types";

/** Baseline monthly cost shown in `opscrew design` before approving a managed load balancer. */
export interface ManagedLoadBalancerCost {
  kind: "provider" | "cloudflare";
  providerName: string;
  size: string;
  priceKey: string;
  monthlyAmount: number;
  currency: Currency;
  /** ISO 8601 date the static fallback price table was read from official provider docs/API. */
  pricesAsOf: string;
  /** Official provider pricing documentation URL. */
  pricingSource: string;
  note: string;
}

/** True when `plan` configures a managed load balancer (`"provider"` or `"cloudflare"`). */
export function usesManagedLoadBalancer(plan: Pick<DeployPlan, "scaling">): boolean {
  const kind = plan.scaling?.loadBalancer?.kind;
  return kind === "provider" || kind === "cloudflare";
}

/**
 * True when the managed load balancer is actively serving traffic and the front server's own edge
 * load balancer (`Caddy`/`nginx`/`OpenLiteSpeed` upstream pool) should be retired. Returns `false`
 * for `kind: "edge"` and during `"prepare"` / `"rollback"` cutover stages so the front server keeps
 * balancing across copies until DNS switches (and again before the LB is removed).
 */
export function managedLoadBalancerActive(
  plan: Pick<DeployPlan, "scaling">,
  stage: RenderContext["loadBalancerStage"],
): boolean {
  if (!usesManagedLoadBalancer(plan)) return false;
  return stage !== "prepare" && stage !== "rollback";
}

/**
 * Computes the baseline monthly price for `plan.scaling.loadBalancer` when `kind` is `"provider"`
 * or `"cloudflare"` (`undefined` for `"edge"` or when no managed LB is configured).
 *
 * Uses each provider's dated, sourced per-size price table (`declaration.json` / `static-prices.ts`)
 * and refuses unknown sizes instead of multiplying generically. The front server (`app`) counts as
 * an origin alongside `plan.app.servers`.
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
      pricesAsOf: cap.pricesAsOf,
      pricingSource: cap.pricingSource,
      note: `${cf.displayName} Load Balancing ($${cap.baseMonthlyUsd}/mo base for 2 origins + $${cap.perAdditionalOriginUsd}/mo per additional origin, excluding usage add-ons; front server counts as an origin).`,
    };
  }

  const decl = CLOUD_PROVIDER_DECLARATIONS.find((d) => d.id === plan.target.provider);
  const cap = decl?.loadBalancer;
  if (decl === undefined || cap === undefined) return undefined;
  const provider = cloudProvider(plan.target.provider);
  const size = lb.size ?? cap.defaultSize;
  const monthlyAmount = cap.sizes[size];
  if (monthlyAmount === undefined) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `${provider.displayName} does not offer managed load balancer size "${size}".`,
      {
        hint: `Valid sizes for ${provider.displayName} are ${orText(Object.keys(cap.sizes))} (default "${cap.defaultSize}").`,
      },
    );
  }
  return {
    kind: "provider",
    providerName: provider.displayName,
    size,
    priceKey: `${cap.priceKey}:${size}`,
    monthlyAmount,
    currency: cap.currency,
    pricesAsOf: cap.pricesAsOf,
    pricingSource: cap.pricingSource,
    note: `${provider.displayName} managed load balancer (${size}, static rate as of ${cap.pricesAsOf.slice(0, 10)}; live provider pricing takes precedence when available).`,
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

/** Root Terraform fragments contributed by a managed load balancer in `renderInfra`. */
export interface ManagedLoadBalancerRoot {
  kind: "provider" | "cloudflare";
  stage: "prepare" | "active" | "rollback";
  moduleName: string;
  main: string[];
  variables: VariableSpec[];
  outputs: string[];
  tfvars: Record<string, unknown>;
  /** When set, `module "dns"` points IPv4 at this expression instead of `module.server`. */
  dnsIpv4?: string;
  /** When set, `module "dns"` points IPv6 at this expression instead of `module.server`. */
  dnsIpv6?: string;
  /** When set, passed as `ipv4_record` to `module "dns"` (e.g. `"false"` when Cloudflare LB owns `var.domain`). */
  dnsIpv4Record?: string;
  /** When set, passed as `ipv6_record` to `module "dns"` (e.g. `"false"` when LB has no IPv6 or Cloudflare LB owns `var.domain`). */
  dnsIpv6Record?: string;
  /** Optional firewall argument passed to every web server module (e.g. DigitalOcean `load_balancer_uids`). */
  serverFirewallArg?: readonly [string, string];
  /**
   * True when web copy servers in `plan.app.servers` must open ports 80/443 to `http_allowed_cidrs`
   * (Cloudflare compact CIDRs + Origin Pulls mTLS) rather than receiving LB traffic privately.
   */
  openCopyWeb: boolean;
  /** Web server names included as LB origins (always includes `"app"` + `plan.app.servers`). */
  origins: readonly string[];
}

/**
 * Renders the root module wiring (`module "load_balancer"`, DNS cutover expressions, variables,
 * outputs, and tfvars) for `plan.scaling.loadBalancer` when `kind` is `"provider"` or `"cloudflare"`.
 * Returns `undefined` for `"edge"` or when `plan` has no managed load balancer.
 *
 * The front server (`app`, `module.server`) ALWAYS counts as an origin alongside every web copy
 * server in `plan.app.servers` (`module.server_<name>`).
 */
export function managedLoadBalancerRoot(
  plan: DeployPlan,
  ctx: RenderContext,
  options: { hasCloudflareAccountIdVar: boolean },
): ManagedLoadBalancerRoot | undefined {
  const lb = plan.scaling?.loadBalancer;
  if (lb === undefined || lb.kind === "edge") return undefined;
  const stage = ctx.loadBalancerStage ?? "active";
  const policy = lb.policy ?? "round_robin";
  const webServerModules = webServers(plan).map((name) => ({
    name,
    module: name === APP_SERVER ? "server" : `server_${name}`,
  }));
  const origins = webServerModules.map((s) => s.name);

  if (lb.kind === "cloudflare") {
    const cf = edgeProvider("cloudflare");
    const cap = cf.capabilities.loadBalancing;
    if (cap === undefined) {
      throw new OpsCrewError(
        "INVALID_INPUT",
        `${cf.displayName} does not ship a managed load balancer module.`,
      );
    }
    const interval = lb.healthCheckIntervalSeconds ?? Math.max(60, cap.minHealthIntervalSeconds);
    const steering =
      policy === "least_conn" ? "dynamic_latency" : policy === "ip_hash" ? "geo" : "random";
    const originsExpr = `{ ${webServerModules.map((s) => `${JSON.stringify(s.name)} = module.${s.module}.ipv4_address`).join(", ")} }`;
    const active = stage === "active";
    const acctId = accountId(ctx);
    const variables: VariableSpec[] = options.hasCloudflareAccountIdVar
      ? []
      : [
          {
            name: "cloudflare_account_id",
            type: "string",
            description: "Cloudflare account ID that owns the Load Balancer monitors and pools.",
          },
        ];
    return {
      kind: "cloudflare",
      stage,
      moduleName: cap.module.name,
      main: moduleBlock({
        comment: [
          `# Managed Cloudflare Load Balancing across all web origins (${origins.join(", ")}).`,
          active
            ? "# Active cutover: Cloudflare Load Balancer owns var.domain; module.dns skips A/AAAA to avoid conflicts."
            : `# Stage "${stage}": monitor and pool verify origin health while module.dns keeps A/AAAA on the front server.`,
        ],
        name: "load_balancer",
        source: cap.module.name,
        args: [
          ["app_name", "var.app_name"],
          ["account_id", "var.cloudflare_account_id"],
          ["zone_id", "var.cloudflare_zone_id"],
          ["domain", "var.domain"],
          ["origins", originsExpr],
          ["health_path", JSON.stringify(plan.app.healthPath)],
          ["health_interval_seconds", String(interval)],
          ["steering_policy", JSON.stringify(steering)],
          ["enable_load_balancer", active ? "true" : "false"],
        ],
      }),
      variables,
      outputs: [
        ...output("load_balancer_id", "module.load_balancer.load_balancer_id"),
        ...output("load_balancer_hostname", "module.load_balancer.load_balancer_hostname"),
      ],
      tfvars: options.hasCloudflareAccountIdVar ? {} : { cloudflare_account_id: acctId },
      // When active, Cloudflare LB owns var.domain so module.dns does NOT create colliding A/AAAA records.
      ...(active ? { dnsIpv4Record: "false", dnsIpv6Record: "false" } : {}),
      openCopyWeb: true,
      origins,
    };
  }

  if (!isCloudProvider(plan.target.provider)) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `Managed provider load balancers require a cloud server target (got "${plan.target.provider}").`,
    );
  }
  const decl = CLOUD_PROVIDER_DECLARATIONS.find((d) => d.id === plan.target.provider);
  const provider = cloudProvider(plan.target.provider);
  const mod = provider.terraform.loadBalancerModule;
  const cap = decl?.loadBalancer;
  if (mod === undefined || cap === undefined) {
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
  const size = lb.size ?? cap.defaultSize;
  if (!Object.hasOwn(cap.sizes, size)) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `${provider.displayName} does not offer managed load balancer size "${size}".`,
      {
        hint: `Valid sizes for ${provider.displayName} are ${orText(Object.keys(cap.sizes))} (default "${cap.defaultSize}").`,
      },
    );
  }
  const interval = lb.healthCheckIntervalSeconds ?? Math.max(15, cap.minHealthIntervalSeconds);
  const active = stage === "active";
  const hasIpv6 = mod.hasIpv6Output === true;
  return {
    kind: "provider",
    stage,
    moduleName: mod.name,
    main: moduleBlock({
      comment: [
        `# Managed ${provider.displayName} load balancer across all web origins (${origins.join(", ")}).`,
        active
          ? "# Active cutover: DNS points at the managed load balancer; front-server edge balancing is retired."
          : `# Stage "${stage}": load balancer is provisioned and health-checked while DNS stays on the front server.`,
      ],
      name: "load_balancer",
      source: mod.name,
      args: mod.arguments({
        webServerModules,
        policy,
        size,
        healthPath: plan.app.healthPath,
        healthIntervalSeconds: interval,
        ...(plan.dns.domain !== undefined ? { domain: plan.dns.domain } : {}),
      }),
    }),
    variables: [],
    outputs: [
      ...output("load_balancer_id", "module.load_balancer.load_balancer_id"),
      ...output("load_balancer_ipv4", "module.load_balancer.load_balancer_ipv4"),
      ...(hasIpv6 ? output("load_balancer_ipv6", "module.load_balancer.load_balancer_ipv6") : []),
    ],
    tfvars: {},
    ...(active
      ? {
          dnsIpv4: "module.load_balancer.load_balancer_ipv4",
          ...(hasIpv6
            ? { dnsIpv6: "module.load_balancer.load_balancer_ipv6" }
            : { dnsIpv6Record: "false" }),
        }
      : {}),
    ...(mod.serverFirewallArg !== undefined ? { serverFirewallArg: mod.serverFirewallArg } : {}),
    openCopyWeb: false,
    origins,
  };
}

/** One ordered, hash-approved step in moving to or from a managed load balancer (Constitution I). */
export interface LoadBalancerCutoverStep {
  step: number;
  stage: "prepare" | "active" | "rollback" | "edge";
  title: string;
  dnsTarget: "front-server" | "load-balancer" | "cloudflare-lb";
  frontServerBalances: boolean;
  action: string;
}

/**
 * Returns the ordered, reversible cutover plan (Constitution I) for moving from the `$0` edge
 * balancer to a managed load balancer (`"to-managed"`) or rolling back to the front-server edge
 * balancer (`"to-edge"`). Every step is an ordinary hash-approved plan.
 */
export function loadBalancerCutoverPlan(
  direction: "to-managed" | "to-edge",
  kind: "provider" | "cloudflare",
): LoadBalancerCutoverStep[] {
  const targetDns = kind === "cloudflare" ? "cloudflare-lb" : "load-balancer";
  if (direction === "to-managed") {
    return [
      {
        step: 1,
        stage: "prepare",
        title: "Create managed load balancer and verify origins healthy",
        dnsTarget: "front-server",
        frontServerBalances: true,
        action:
          kind === "cloudflare"
            ? "Create the Cloudflare monitor and pool (enable_load_balancer = false) while DNS A/AAAA and the front-server edge balancer stay active; wait until every origin passes HTTPS health checks."
            : "Create the provider load balancer and private-network/firewall attachments while DNS and the front-server edge balancer stay on the front server; wait until every target passes health checks.",
      },
      {
        step: 2,
        stage: "active",
        title: "Cut over DNS to the managed load balancer and retire front-only edge balancing",
        dnsTarget: targetDns,
        frontServerBalances: false,
        action:
          kind === "cloudflare"
            ? "Enable cloudflare_load_balancer on var.domain, remove colliding module.dns A/AAAA records (keeping www and CAA), and retire the front server's edge upstream pool."
            : "Point module.dns A/AAAA records at module.load_balancer and retire the front server's edge upstream pool.",
      },
    ];
  }
  return [
    {
      step: 1,
      stage: "rollback",
      title: "Restore front-server edge balancing and move DNS back to the front server",
      dnsTarget: "front-server",
      frontServerBalances: true,
      action:
        kind === "cloudflare"
          ? "Disable cloudflare_load_balancer, restore module.dns A/AAAA records to module.server, and re-enable the front server's edge upstream pool while keeping the pool/monitor intact."
          : "Re-enable the front server's edge upstream pool and point module.dns A/AAAA records back to module.server while keeping the managed load balancer alive during DNS propagation.",
    },
    {
      step: 2,
      stage: "edge",
      title: "Remove the managed load balancer",
      dnsTarget: "front-server",
      frontServerBalances: true,
      action:
        'Switch scaling.loadBalancer.kind back to "edge" and apply the approved plan to destroy the idle managed load balancer resources.',
    },
  ];
}
