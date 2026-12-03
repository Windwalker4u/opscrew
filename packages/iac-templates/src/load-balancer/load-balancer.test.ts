import { APP_SERVER, type CloudProvider, DeployPlanSchema } from "@opscrew/plan-schema";
import { cloudProvider } from "@opscrew/providers";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { testCloudflare, testContext, testPlan } from "../__fixtures__/plans";
import { APP_COPY_PROXY_PORT, APP_KAMAL_PROXY_SERVICE } from "../edge";
import { renderInfra } from "../infra";
import { renderCaddyfile, renderCompose, renderServerCompose } from "../runtime";
import { copyServerSwitchCommands, proxyHosts } from "../workflow/switch";
import {
  effectiveLoadBalancerStage,
  loadBalancerCutoverPlan,
  loadBalancerPrivateBind,
  managedLoadBalancerActive,
  managedLoadBalancerCost,
  renderManagedLoadBalancerFiles,
} from "./index";

const WG_KEY = (n: number) => `${String(n).repeat(42)}A=`;

function scaledPlan(
  provider: CloudProvider,
  lb: {
    kind: "edge" | "provider";
    policy?: "round_robin" | "least_conn" | "ip_hash";
    size?: string;
    healthCheckIntervalSeconds?: number;
  },
  deploymentLb?: {
    id: string;
    stage: "prepare" | "active" | "rollback";
    size?: string;
    policy?: "round_robin" | "least_conn" | "ip_hash";
  },
) {
  const base = testPlan({ domain: "shop.example.com" });
  const sample = cloudProvider(provider).samples;
  const target = {
    provider,
    mode: "vps-compose" as const,
    location: sample.location,
    serverType: sample.serverType,
    backups: true,
    edge: "caddy" as const,
  };
  const copyTarget = {
    provider,
    mode: "vps-compose" as const,
    location: sample.location,
    serverType: sample.serverType,
    backups: false,
  };
  return DeployPlanSchema.parse({
    ...base,
    target,
    app: { ...base.app, healthPath: "/api/health", servers: ["web2"] },
    servers: [{ name: "web2", target: copyTarget }],
    scaling: { loadBalancer: lb },
    deployment: {
      ...base.deployment,
      ...(deploymentLb !== undefined ? { loadBalancer: deploymentLb } : {}),
    },
    network: {
      range: "10.200.4.0/24",
      members: [
        { name: APP_SERVER, address: "10.200.4.1", port: 51820, publicKey: WG_KEY(1) },
        { name: "web2", address: "10.200.4.2", port: 51820, publicKey: WG_KEY(2) },
      ],
    },
  });
}

describe("Feature 058 Wave A: managed cloud load balancers (Hetzner & DigitalOcean)", () => {
  it("computes dated published per-size costs from static-prices.ts and refuses unknown sizes", () => {
    expect(managedLoadBalancerCost(scaledPlan("hetzner", { kind: "edge" }))).toBeUndefined();

    const hetznerDefault = managedLoadBalancerCost(scaledPlan("hetzner", { kind: "provider" }));
    expect(hetznerDefault).toMatchObject({
      kind: "provider",
      providerName: "Hetzner Cloud",
      size: "lb11",
      monthlyAmount: 7.49,
      currency: "EUR",
      pricesAsOf: "2026-12-03T00:00:00.000Z",
    });
    expect(hetznerDefault?.note).not.toContain("live provider pricing");

    const hetzner21 = managedLoadBalancerCost(
      scaledPlan("hetzner", { kind: "provider", size: "lb21" }),
    );
    expect(hetzner21?.monthlyAmount).toBe(21.49);

    const hetzner31 = managedLoadBalancerCost(
      scaledPlan("hetzner", { kind: "provider", size: "lb31" }),
    );
    expect(hetzner31?.monthlyAmount).toBe(42.99);

    const doCost = managedLoadBalancerCost(
      scaledPlan("digitalocean", { kind: "provider", size: "2" }),
    );
    expect(doCost).toMatchObject({
      kind: "provider",
      providerName: "DigitalOcean",
      size: "2",
      monthlyAmount: 24,
      currency: "USD",
    });

    const badSizePlan = {
      ...scaledPlan("hetzner", { kind: "provider" }),
      scaling: {
        loadBalancer: { kind: "provider" as const, policy: "round_robin" as const, size: "lb99" },
      },
    };
    expect(() => managedLoadBalancerCost(badSizePlan)).toThrow(
      /does not offer managed load balancer size "lb99"/,
    );
  });

  it("defaults to prepare when no load balancer exists yet, keeping DNS and edge balancing on the front server", () => {
    const plan = scaledPlan("hetzner", { kind: "provider", policy: "least_conn" });
    expect(effectiveLoadBalancerStage(plan)).toBe("prepare");
    expect(managedLoadBalancerActive(plan)).toBe(false);

    const ctx = testContext({ cloudflare: testCloudflare() });
    const infra = renderInfra(plan, ctx);
    const main = infra.find((f) => f.path.endsWith("/main.tf"))?.content ?? "";
    expect(main).toContain('module "load_balancer"');
    expect(main).toContain('source = "../modules/hetzner-load-balancer"');
    // DNS stays on the front server during default prepare stage.
    expect(main).toMatch(/ipv4\s+=\s+module\.server\.ipv4_address/);
    expect(main).not.toContain("module.load_balancer.load_balancer_ipv4");

    // Front server keeps balancing across web2 during prepare.
    const caddy = renderCaddyfile(plan, ctx).content;
    expect(caddy).toContain("10.200.4.2:18090");
  });

  it("cuts over DNS and retires front-server edge balancing in active stage, and reverses cleanly in rollback and edge", () => {
    const activePlan = scaledPlan(
      "hetzner",
      { kind: "provider", policy: "least_conn", size: "lb21" },
      { id: "77", stage: "active", size: "lb21", policy: "least_conn" },
    );
    expect(effectiveLoadBalancerStage(activePlan)).toBe("active");
    expect(managedLoadBalancerActive(activePlan)).toBe(true);

    const ctx = testContext({ cloudflare: testCloudflare() });
    const activeMain =
      renderInfra(activePlan, ctx).find((f) => f.path.endsWith("/main.tf"))?.content ?? "";
    expect(activeMain).toMatch(/ipv4\s+=\s+module\.load_balancer\.load_balancer_ipv4/);
    expect(activeMain).toMatch(/ipv6\s+=\s+module\.load_balancer\.load_balancer_ipv6/);
    expect(renderCaddyfile(activePlan, ctx).content).not.toContain("10.200.4.2:18090");

    // Switching back to kind: "edge" while deployment.loadBalancer is active defaults to "rollback":
    // keeps module.load_balancer alive while restoring DNS and front-server balancing.
    const rollbackPlan = scaledPlan(
      "hetzner",
      { kind: "edge", policy: "least_conn" },
      { id: "77", stage: "active", size: "lb21", policy: "least_conn" },
    );
    expect(effectiveLoadBalancerStage(rollbackPlan)).toBe("rollback");
    const rollbackMain =
      renderInfra(rollbackPlan, ctx).find((f) => f.path.endsWith("/main.tf"))?.content ?? "";
    expect(rollbackMain).toContain('module "load_balancer"');
    expect(rollbackMain).toMatch(/load_balancer_type\s+=\s+"lb21"/);
    expect(rollbackMain).toMatch(/ipv4\s+=\s+module\.server\.ipv4_address/);
    expect(renderCaddyfile(rollbackPlan, ctx).content).toContain("10.200.4.2:18090");

    // Step 2 ("edge"): omits module.load_balancer so Terraform deletes it.
    const edgeMain =
      renderInfra(rollbackPlan, { ...ctx, loadBalancerStage: "edge" }).find((f) =>
        f.path.endsWith("/main.tf"),
      )?.content ?? "";
    expect(edgeMain).not.toContain('module "load_balancer"');
    expect(edgeMain).toMatch(/ipv4\s+=\s+module\.server\.ipv4_address/);
  });

  it("terminates TLS at the Hetzner LB and publishes app-proxy:18090 on private IPs on every web server (app + copies)", () => {
    const plan = scaledPlan("hetzner", { kind: "provider", policy: "least_conn", size: "lb11" });
    const ctx = testContext({ cloudflare: testCloudflare() });
    const infra = renderInfra(plan, ctx);
    const main = infra.find((f) => f.path.endsWith("/main.tf"))?.content ?? "";
    const lbMain =
      infra.find((f) => f.path.endsWith("/hetzner-load-balancer/main.tf"))?.content ?? "";

    // Hetzner LB terminates TLS with hcloud_managed_certificate and probes HTTP on var.target_port (18090).
    expect(lbMain).toContain('resource "hcloud_managed_certificate" "app"');
    expect(lbMain).toContain('protocol         = "https"');
    expect(lbMain).toContain("destination_port = var.target_port");
    expect(lbMain).toContain("redirect_http = true");
    expect(lbMain).toContain("use_private_ip   = true");
    expect(lbMain).toContain('protocol = "http"');
    expect(lbMain).toContain("port     = var.target_port");
    expect(lbMain).toContain("path         = var.health_path");
    expect(lbMain).toContain("tls          = false");

    // Root passes target_port = 18090, health_path = "/api/health", domains, and deterministic private IPs for BOTH app and web2.
    expect(main).toMatch(new RegExp(`target_port\\s+=\\s+${APP_COPY_PROXY_PORT}`));
    expect(main).toMatch(/health_path\s+=\s+"\/api\/health"/);
    expect(main).toMatch(/domains\s+=\s+\["shop\.example\.com"\]/);
    expect(main).toContain(
      '"app" = { server_id = tonumber(module.server.server_id), private_ip = "10.10.1.10" }',
    );
    expect(main).toContain(
      '"web2" = { server_id = tonumber(module.server_web2.server_id), private_ip = "10.10.1.11" }',
    );
    // Copy server opens NO public web port.
    expect(main).toMatch(/web\s+=\s+false/);

    // Every web target (front server `app` AND copy `web2`) publishes app-proxy on port 18090 matching the LB target_port.
    const appCompose = parseYaml(renderCompose(plan).content) as {
      services: Record<string, { ports?: string[] }>;
    };
    expect(appCompose.services[APP_KAMAL_PROXY_SERVICE]?.ports).toEqual([
      `10.10.1.10:${APP_COPY_PROXY_PORT}:80`,
    ]);

    const copyCompose = parseYaml(renderServerCompose(plan, "web2").content) as {
      services: Record<string, { ports?: string[] }>;
    };
    expect(copyCompose.services[APP_KAMAL_PROXY_SERVICE]?.ports).toEqual([
      `10.200.4.2:${APP_COPY_PROXY_PORT}:80`,
      `10.10.1.11:${APP_COPY_PROXY_PORT}:80`,
    ]);

    // Copy deploy registers app-proxy with health path `/api/health` and without restrictive --host so LB health checks pass on the copy.
    expect(proxyHosts(plan, undefined)).toBe("");
    const copySwitch = copyServerSwitchCommands(plan, "web2").join("\n");
    expect(copySwitch).toContain("--health-check-path '/api/health'");
    expect(copySwitch).toContain(`10.200.4.2:${APP_COPY_PROXY_PORT}/api/health`);
  });

  it("terminates TLS at the DigitalOcean LB, restricts TCP 18090 by source_load_balancer_uids, and binds app-proxy on VPC private IP on every web server", () => {
    const plan = scaledPlan("digitalocean", { kind: "provider", policy: "round_robin", size: "1" });
    const ctx = testContext({ cloudflare: testCloudflare() });
    const infra = renderInfra(plan, ctx);
    const main = infra.find((f) => f.path.endsWith("/main.tf"))?.content ?? "";
    const lbMain =
      infra.find((f) => f.path.endsWith("/digitalocean-load-balancer/main.tf"))?.content ?? "";
    const dropletMain =
      infra.find((f) => f.path.endsWith("/digitalocean-droplet/main.tf"))?.content ?? "";

    // DigitalOcean LB uses managed Let's Encrypt cert and forwards HTTPS 443 -> HTTP 18090 with HTTP healthcheck on /api/health.
    expect(lbMain).toContain('resource "digitalocean_certificate" "app"');
    expect(lbMain).toContain('type    = "lets_encrypt"');
    expect(lbMain).toContain("redirect_http_to_https = true");
    expect(lbMain).toContain("target_port      = var.target_port");
    expect(lbMain).toContain('target_protocol  = "http"');
    expect(lbMain).toContain('protocol                 = "http"');
    expect(lbMain).toContain("port                     = var.target_port");
    expect(lbMain).toContain("path                     = var.health_path");

    // Droplet firewall opens ONLY TCP 18090 to source_load_balancer_uids; copy stays web = false.
    expect(dropletMain).toContain('for_each = length(var.load_balancer_uids) > 0 ? ["18090"] : []');
    expect(dropletMain).toContain("source_load_balancer_uids = var.load_balancer_uids");
    expect(main).toMatch(/load_balancer_uids\s+=\s+\[module\.load_balancer\.load_balancer_id\]/);
    expect(main).toMatch(/web\s+=\s+false/);
    expect(main).toMatch(new RegExp(`target_port\\s+=\\s+${APP_COPY_PROXY_PORT}`));
    expect(main).toMatch(/health_path\s+=\s+"\/api\/health"/);
    expect(main).toMatch(/domains\s+=\s+\["shop\.example\.com"\]/);

    // Both `app` and `web2` bind app-proxy:18090 on the Droplet's private VPC IPv4 (never 0.0.0.0).
    const appBind = loadBalancerPrivateBind(plan, APP_SERVER);
    expect(appBind).toMatchObject({ port: APP_COPY_PROXY_PORT, deterministic: false });
    const appCompose = parseYaml(renderCompose(plan).content) as {
      services: Record<string, { ports?: string[] }>;
    };
    expect(appCompose.services[APP_KAMAL_PROXY_SERVICE]?.ports).toEqual([
      `${appBind?.bindAddress}:${APP_COPY_PROXY_PORT}:80`,
    ]);
    const copyCompose = parseYaml(renderServerCompose(plan, "web2").content) as {
      services: Record<string, { ports?: string[] }>;
    };
    expect(copyCompose.services[APP_KAMAL_PROXY_SERVICE]?.ports).toEqual([
      `10.200.4.2:${APP_COPY_PROXY_PORT}:80`,
      `${appBind?.bindAddress}:${APP_COPY_PROXY_PORT}:80`,
    ]);

    // Copy deploy resolves OPSCREW_PRIVATE_IPV4 on the host before starting app-proxy and omits --host for DO LB health checks.
    const copySwitch = copyServerSwitchCommands(plan, "web2").join("\n");
    expect(copySwitch).toContain("OPSCREW_PRIVATE_IPV4");
    expect(copySwitch).toContain("--health-check-path '/api/health'");
    expect(proxyHosts(plan, undefined)).toBe("");

    // Active DigitalOcean LB disables AAAA (DO LB is IPv4-only).
    const activeMain =
      renderInfra(plan, { ...ctx, loadBalancerStage: "active" }).find((f) =>
        f.path.endsWith("/main.tf"),
      )?.content ?? "";
    expect(activeMain).toMatch(/ipv4\s+=\s+module\.load_balancer\.load_balancer_ipv4/);
    expect(activeMain).toMatch(/ipv6_record\s+=\s+false/);
  });

  it("renders vendored LB modules only when a managed LB is present and returns ordered cutover steps", () => {
    expect(renderManagedLoadBalancerFiles(scaledPlan("hetzner", { kind: "edge" }))).toEqual([]);
    const files = renderManagedLoadBalancerFiles(scaledPlan("hetzner", { kind: "provider" }));
    expect(files.map((f) => f.path)).toEqual([
      "opscrew/infra/modules/hetzner-load-balancer/main.tf",
      "opscrew/infra/modules/hetzner-load-balancer/outputs.tf",
      "opscrew/infra/modules/hetzner-load-balancer/variables.tf",
      "opscrew/infra/modules/hetzner-load-balancer/versions.tf",
    ]);

    expect(loadBalancerCutoverPlan("to-managed").map((s) => s.stage)).toEqual([
      "prepare",
      "active",
    ]);
    expect(loadBalancerCutoverPlan("to-edge").map((s) => s.stage)).toEqual(["rollback", "edge"]);
  });
});
