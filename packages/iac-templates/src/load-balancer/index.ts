/**
 * Registry-driven managed cloud load balancer module renderer, root-module wiring, private-network
 * listener addressing, ordered cutover planner, and dated per-size cost estimator (Feature 058 Wave A).
 *
 * Reads provider load balancer capabilities, published prices (`offering.loadBalancer`), and
 * vendored HCL modules strictly from `@opscrew/providers` (`CLOUD_PROVIDER_DECLARATIONS` /
 * `cloudProvider(id)`). Zero provider IDs are branched on here.
 */
import { CLOUD_PROVIDER_DECLARATIONS, type Currency } from "@opscrew/contracts";
import { OpsCrewError, orText } from "@opscrew/core";
import { APP_SERVER, type DeployPlan, isCloudProvider, webServers } from "@opscrew/plan-schema";
import { cloudProvider } from "@opscrew/providers";
import { APP_COPY_PROXY_PORT } from "../edge";
import { besideInfraDir, moduleBlock, output, type VariableSpec } from "../infra/hcl";
import type { RenderContext, RenderedFile } from "../types";

/** Baseline monthly cost shown in `opscrew design` before approving a managed load balancer. */
export interface ManagedLoadBalancerCost {
  kind: "provider";
  providerName: string;
  size: string;
  priceKey: string;
  monthlyAmount: number;
  currency: Currency;
  /** ISO 8601 date the static published price table was read from official provider docs. */
  pricesAsOf: string;
  /** Official provider pricing documentation URL. */
  pricingSource: string;
  note: string;
}

/** Private HTTP bind details for a web server's `app-proxy` behind a managed cloud load balancer. */
export interface LoadBalancerPrivateBind {
  /** IP or Compose env interpolation bound on host port `port` (never `0.0.0.0`). */
  bindAddress: string;
  /** Host port the managed load balancer forwards plain HTTP and health probes to (`18090`). */
  port: number;
  /**
   * True when `bindAddress` is a deterministic RFC1918 IP declared in Terraform (Hetzner
   * `hcloud_network`); false when the provider assigns a dynamic VPC IP read on the host
   * (`OPSCREW_PRIVATE_IPV4`, DigitalOcean).
   */
  deterministic: boolean;
  /** Provider-private IP of the load balancer itself, when deterministic (Hetzner `10.10.1.2`). */
  loadBalancerIp?: string;
}

/** True when `plan` configures a managed cloud provider load balancer (`kind: "provider"`). */
export function usesManagedLoadBalancer(plan: Pick<DeployPlan, "scaling">): boolean {
  return plan.scaling?.loadBalancer?.kind === "provider";
}

/**
 * Resolves the effective cutover stage for `plan`, defaulting safely to `"prepare"` when a managed
 * load balancer does not exist yet (never jumping straight to `"active"` in one plan) and to
 * `"rollback"` when removing an active managed load balancer.
 */
export function effectiveLoadBalancerStage(
  plan: Pick<DeployPlan, "scaling" | "deployment">,
  override?: RenderContext["loadBalancerStage"],
): "prepare" | "active" | "rollback" | "edge" {
  if (override !== undefined) return override;
  const recorded = plan.deployment.loadBalancer;
  if (usesManagedLoadBalancer(plan)) {
    return recorded?.stage === "active" ? "active" : "prepare";
  }
  if (recorded !== undefined) {
    return recorded.stage === "rollback" ? "edge" : "rollback";
  }
  return "edge";
}

/**
 * True when the managed load balancer is actively serving traffic and the front server's own edge
 * load balancer (`Caddy`/`nginx`/`OpenLiteSpeed` upstream pool) should be retired. Returns `false`
 * for `kind: "edge"` and during `"prepare"` / `"rollback"` cutover stages so the front server keeps
 * balancing across copies until DNS switches (and again before the LB is removed).
 */
export function managedLoadBalancerActive(
  plan: Pick<DeployPlan, "scaling" | "deployment">,
  stage?: RenderContext["loadBalancerStage"],
): boolean {
  return effectiveLoadBalancerStage(plan, stage) === "active";
}

/**
 * Returns the provider-private HTTP bind address on port `18090` (`APP_COPY_PROXY_PORT`) for web
 * server `serverName` (`"app"` or a copy in `plan.app.servers`) whenever a managed provider load
 * balancer is present (`prepare`, `active`, or `rollback`). Returns `undefined` when no managed LB
 * is configured or `serverName` is not a web server.
 */
export function loadBalancerPrivateBind(
  plan: Pick<DeployPlan, "target" | "app" | "scaling" | "deployment">,
  serverName: string,
  stage?: RenderContext["loadBalancerStage"],
): LoadBalancerPrivateBind | undefined {
  if (effectiveLoadBalancerStage(plan, stage) === "edge") return undefined;
  if (!isCloudProvider(plan.target.provider)) return undefined;
  const webs = webServers(plan);
  const index = webs.indexOf(serverName);
  if (index === -1) return undefined;
  const mod = cloudProvider(plan.target.provider).terraform.loadBalancerModule;
  if (mod === undefined) return undefined;
  if (mod.privateNetwork !== undefined) {
    return {
      bindAddress: mod.privateNetwork.serverIp(index),
      port: APP_COPY_PROXY_PORT,
      deterministic: true,
      loadBalancerIp: mod.privateNetwork.loadBalancerIp,
    };
  }
  return {
    // biome-ignore lint/suspicious/noTemplateCurlyInString: Compose environment interpolation, not a JS template.
    bindAddress: "${OPSCREW_PRIVATE_IPV4:?OPSCREW_PRIVATE_IPV4 is not set}",
    port: APP_COPY_PROXY_PORT,
    deterministic: false,
  };
}

/**
 * Computes the baseline monthly price for `plan.scaling.loadBalancer` when `kind` is `"provider"`
 * (`undefined` for `"edge"` or when no managed LB is configured).
 *
 * Reads the single copy of each provider's published monthly prices from `offering.loadBalancer`
 * (`static-prices.ts`) and refuses unknown sizes instead of guessing.
 */
export function managedLoadBalancerCost(plan: DeployPlan): ManagedLoadBalancerCost | undefined {
  const lb = plan.scaling?.loadBalancer;
  if (lb === undefined || lb.kind !== "provider") return undefined;
  if (!isCloudProvider(plan.target.provider)) return undefined;

  const decl = CLOUD_PROVIDER_DECLARATIONS.find((d) => d.id === plan.target.provider);
  const cap = decl?.loadBalancer;
  if (decl === undefined || cap === undefined) return undefined;
  const provider = cloudProvider(plan.target.provider);
  const pricing = provider.offering.loadBalancer;
  if (pricing === undefined) return undefined;

  const size = lb.size ?? cap.defaultSize;
  const monthlyAmount = pricing.monthly[size];
  if (!cap.sizes.includes(size) || monthlyAmount === undefined) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `${provider.displayName} does not offer managed load balancer size "${size}".`,
      {
        hint: `Valid sizes for ${provider.displayName} are ${orText(cap.sizes)} (default "${cap.defaultSize}").`,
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
    pricesAsOf: pricing.pricesAsOf,
    pricingSource: pricing.pricingSource,
    note: `${provider.displayName} managed load balancer (${size}, published rate as of ${pricing.pricesAsOf.slice(0, 10)}).`,
  };
}

/**
 * Renders the vendored Terraform/OpenTofu load balancer module files for `plan` under
 * `<modulesDir>/<module.name>/*` whenever a managed provider load balancer is active, preparing,
 * or rolling back. Returns an empty array for `"edge"` or plans without a managed LB.
 */
export function renderManagedLoadBalancerFiles(
  plan: DeployPlan,
  stage?: RenderContext["loadBalancerStage"],
): RenderedFile[] {
  if (effectiveLoadBalancerStage(plan, stage) === "edge") return [];
  if (!isCloudProvider(plan.target.provider)) return [];
  const modulesDir = besideInfraDir(plan, "modules");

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
        hint: `Providers with managed load balancers are ${orText(supported)}, or switch scaling.loadBalancer.kind to "edge".`,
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
  kind: "provider";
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
  /** When set, passed as `ipv6_record` to `module "dns"` (e.g. `"false"` when LB has no IPv6). */
  dnsIpv6Record?: string;
  /** Optional firewall argument passed to every web server module (e.g. DigitalOcean `load_balancer_uids`). */
  serverFirewallArg?: readonly [string, string];
  /** Private HTTP port the load balancer forwards to on every web server (`18090`). */
  targetPort: number;
  /** Web server names included as LB origins (always includes `"app"` + `plan.app.servers`). */
  origins: readonly string[];
}

/**
 * Renders the root module wiring (`module "load_balancer"`, DNS cutover expressions, variables,
 * outputs, and tfvars) when `effectiveLoadBalancerStage(plan, ctx.loadBalancerStage)` is
 * `"prepare"`, `"active"`, or `"rollback"`. Returns `undefined` for `"edge"`.
 *
 * The front server (`app`, `module.server`) ALWAYS counts as an origin alongside every web copy
 * server in `plan.app.servers` (`module.server_<name>`). TLS ends at the load balancer with the
 * provider's managed Let's Encrypt certificate, and plain HTTP flows over the provider's private
 * network to each web server's `app-proxy:18090`.
 */
export function managedLoadBalancerRoot(
  plan: DeployPlan,
  ctx: RenderContext,
): ManagedLoadBalancerRoot | undefined {
  const stage = effectiveLoadBalancerStage(plan, ctx.loadBalancerStage);
  if (stage === "edge") return undefined;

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
        hint: `Providers with managed load balancers are ${orText(supported)}, or switch scaling.loadBalancer.kind to "edge".`,
      },
    );
  }

  const domain = plan.dns.domain;
  if (domain === undefined || domain === "") {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `${provider.displayName}'s managed load balancer requires dns.domain to issue a managed TLS certificate.`,
      { hint: 'Set a domain in opscrew/plan.yaml, or switch scaling.loadBalancer.kind to "edge".' },
    );
  }
  const domains = plan.dns.www ? [domain, `www.${domain}`] : [domain];

  const lb = plan.scaling?.loadBalancer;
  const recorded = plan.deployment.loadBalancer;
  const size = (lb?.kind === "provider" ? lb.size : undefined) ?? recorded?.size ?? cap.defaultSize;
  if (!cap.sizes.includes(size)) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `${provider.displayName} does not offer managed load balancer size "${size}".`,
      {
        hint: `Valid sizes for ${provider.displayName} are ${orText(cap.sizes)} (default "${cap.defaultSize}").`,
      },
    );
  }
  const policy =
    (lb?.kind === "provider" ? lb.policy : undefined) ?? recorded?.policy ?? "round_robin";
  const interval =
    (lb?.kind === "provider" ? lb.healthCheckIntervalSeconds : undefined) ??
    recorded?.healthCheckIntervalSeconds ??
    Math.max(15, cap.minHealthIntervalSeconds);

  const webServerModules = webServers(plan).map((name) => ({
    name,
    module: name === APP_SERVER ? "server" : `server_${name}`,
  }));
  const origins = webServerModules.map((s) => s.name);
  const active = stage === "active";
  const hasIpv6 = mod.hasIpv6Output === true;

  return {
    kind: "provider",
    stage,
    moduleName: mod.name,
    main: moduleBlock({
      comment: [
        `# Managed ${provider.displayName} load balancer across all web origins (${origins.join(", ")}) -> private app-proxy:${APP_COPY_PROXY_PORT}.`,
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
        domains,
        targetPort: APP_COPY_PROXY_PORT,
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
    targetPort: APP_COPY_PROXY_PORT,
    origins,
  };
}

/** One ordered, hash-approved step in moving to or from a managed load balancer (Constitution I). */
export interface LoadBalancerCutoverStep {
  step: number;
  stage: "prepare" | "active" | "rollback" | "edge";
  title: string;
  dnsTarget: "front-server" | "load-balancer";
  frontServerBalances: boolean;
  action: string;
}

/**
 * Returns the ordered, reversible cutover plan (Constitution I) for moving from the `$0` edge
 * balancer to a managed cloud load balancer (`"to-managed"`) or rolling back to the front-server
 * edge balancer (`"to-edge"`). Every step is an ordinary hash-approved plan.
 */
export function loadBalancerCutoverPlan(
  direction: "to-managed" | "to-edge",
): LoadBalancerCutoverStep[] {
  if (direction === "to-managed") {
    return [
      {
        step: 1,
        stage: "prepare",
        title: "Create managed load balancer and verify every target healthy",
        dnsTarget: "front-server",
        frontServerBalances: true,
        action:
          "Create the provider load balancer, managed TLS certificate, and private-network/firewall attachments while DNS and the front-server edge balancer stay on the front server; wait until the provider reports every web target healthy on app-proxy:18090.",
      },
      {
        step: 2,
        stage: "active",
        title: "Cut over DNS to the managed load balancer and retire front-only edge balancing",
        dnsTarget: "load-balancer",
        frontServerBalances: false,
        action:
          "Point module.dns A/AAAA records at module.load_balancer and retire the front server's edge upstream pool.",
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
        "Re-enable the front server's edge upstream pool and point module.dns A/AAAA records back to module.server while keeping the managed load balancer alive during DNS propagation.",
    },
    {
      step: 2,
      stage: "edge",
      title: "Remove the managed load balancer",
      dnsTarget: "front-server",
      frontServerBalances: true,
      action:
        "Apply the approved removal plan to destroy the idle managed load balancer resources.",
    },
  ];
}
