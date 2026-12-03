import { randomBytes } from "node:crypto";
import { CLOUD_PROVIDER_DECLARATIONS } from "@opscrew/contracts";
import { DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { testPlan } from "../__fixtures__/plans";
import { renderInfra } from "../infra";
import { renderCaddyfile } from "../runtime";
import type { RenderContext } from "../types";
import {
  loadBalancerCutoverPlan,
  managedLoadBalancerActive,
  managedLoadBalancerCost,
  renderManagedLoadBalancerFiles,
} from "./index";

const key = () => randomBytes(32).toString("base64");

function renderCtx(extra: Partial<RenderContext> = {}): RenderContext {
  return {
    opscrewVersion: "0.0.0-test",
    github: { owner: "acme", repo: "shop" },
    deploySshPublicKey: "ssh-ed25519 AAAA test@opscrew",
    cloudflare: { zoneId: "zone-123", accountId: "acct-123" },
    ...extra,
  };
}

function multiCopyPlan(
  overrides: {
    provider?: "hetzner" | "digitalocean" | "ovhcloud" | "contabo";
    location?: string;
    serverType?: string;
    lbKind?: "edge" | "provider" | "cloudflare";
    size?: string;
    extraWebCopies?: number;
  } = {},
) {
  const provider = overrides.provider ?? "hetzner";
  const location =
    overrides.location ??
    (provider === "digitalocean" ? "fra1" : provider === "ovhcloud" ? "GRA11" : "nbg1");
  const serverType =
    overrides.serverType ??
    (provider === "digitalocean" ? "s-2vcpu-2gb" : provider === "ovhcloud" ? "b3-8" : "cpx22");
  const extraCount = overrides.extraWebCopies ?? 1;
  const copyNames = Array.from({ length: extraCount }, (_, i) => `web${i + 2}`);
  const base = testPlan({ domain: "shop.example.com" });
  return DeployPlanSchema.parse({
    ...base,
    app: {
      ...base.app,
      servers: copyNames,
    },
    target: {
      provider,
      mode: "vps-compose",
      location,
      serverType,
      backups: false,
      edge: "caddy",
    },
    servers: copyNames.map((name) => ({
      name,
      target: { provider, mode: "vps-compose", location, serverType, backups: false },
    })),
    network: {
      range: "10.200.4.0/24",
      members: [
        { name: "app", address: "10.200.4.1", port: 51820, publicKey: key() },
        ...copyNames.map((name, i) => ({
          name,
          address: `10.200.4.${i + 2}`,
          port: 51820,
          publicKey: key(),
        })),
      ],
    },
    scaling: {
      loadBalancer: {
        kind: overrides.lbKind ?? "provider",
        policy: "least_conn",
        ...(overrides.size !== undefined ? { size: overrides.size } : {}),
      },
    },
  });
}

describe("registry-driven managed load balancers (Feature 058 Wave A)", () => {
  it("returns empty files and undefined cost for edge (Phase 1 unchanged)", () => {
    const plan = multiCopyPlan({ lbKind: "edge" });
    expect(renderManagedLoadBalancerFiles(plan)).toEqual([]);
    expect(managedLoadBalancerCost(plan)).toBeUndefined();
    expect(managedLoadBalancerActive(plan, "active")).toBe(false);
  });

  it("renders every provider's own vendored load balancer module from the registry with dated per-size pricing", () => {
    const lbProviders = CLOUD_PROVIDER_DECLARATIONS.filter((d) => d.loadBalancer !== undefined);
    expect(lbProviders.map((d) => d.id)).toEqual(["hetzner", "digitalocean", "ovhcloud"]);

    for (const decl of lbProviders) {
      const cap = decl.loadBalancer;
      if (cap === undefined) throw new Error(`missing loadBalancer declaration for ${decl.id}`);
      const plan = multiCopyPlan({
        provider: decl.id as "hetzner" | "digitalocean" | "ovhcloud",
        lbKind: "provider",
      });
      const files = renderManagedLoadBalancerFiles(plan);
      expect(files.map((f) => f.path.split("/").at(-1))).toEqual([
        "main.tf",
        "outputs.tf",
        "variables.tf",
        "versions.tf",
      ]);
      const main = files.find((f) => f.path.endsWith("main.tf"))?.content ?? "";
      expect(main).toContain("resource ");
      const versions = files.find((f) => f.path.endsWith("versions.tf"))?.content ?? "";
      expect(versions).toContain('required_version = ">= 1.6.0"');

      const defaultCost = managedLoadBalancerCost(plan);
      expect(defaultCost).toMatchObject({
        kind: "provider",
        size: cap.defaultSize,
        priceKey: `${cap.priceKey}:${cap.defaultSize}`,
        monthlyAmount: cap.sizes[cap.defaultSize],
        currency: cap.currency,
        pricesAsOf: cap.pricesAsOf,
        pricingSource: cap.pricingSource,
      });

      // Every declared size prices from its explicit per-size table, never a generic multiplier.
      for (const [size, expectedPrice] of Object.entries(cap.sizes)) {
        const sizedPlan = multiCopyPlan({
          provider: decl.id as "hetzner" | "digitalocean" | "ovhcloud",
          lbKind: "provider",
          size,
        });
        expect(managedLoadBalancerCost(sizedPlan)?.monthlyAmount).toBe(expectedPrice);
      }
    }
  });

  it("wires Hetzner managed LB into root infra over a private network with strict HTTPS 2xx health checks", () => {
    const plan = multiCopyPlan({ provider: "hetzner", lbKind: "provider", size: "lb21" });
    const files = renderInfra(plan, renderCtx());
    const main = files.find((f) => f.path.endsWith("/main.tf"))?.content ?? "";
    const outputs = files.find((f) => f.path.endsWith("/outputs.tf"))?.content ?? "";
    const lbMain =
      files.find((f) => f.path.endsWith("modules/hetzner-load-balancer/main.tf"))?.content ?? "";

    // Root wires both app (front server) AND web2 into module "load_balancer" and points DNS to the LB.
    expect(main).toContain('module "load_balancer"');
    expect(main).toContain('source = "../modules/hetzner-load-balancer"');
    expect(main).toMatch(
      /server_ids\s+=\s+\{ "app" = tonumber\(module\.server\.server_id\), "web2" = tonumber\(module\.server_web2\.server_id\) \}/,
    );
    expect(main).toMatch(/load_balancer_type\s+=\s+"lb21"/);
    expect(main).toMatch(/ipv4\s+=\s+module\.load_balancer\.load_balancer_ipv4/);
    expect(main).toMatch(/ipv6\s+=\s+module\.load_balancer\.load_balancer_ipv6/);
    expect(outputs).toContain('output "load_balancer_ipv4"');
    expect(outputs).toContain('output "load_balancer_ipv6"');

    // Hetzner LB uses a private network so copy servers keep public 80/443 closed, and checks HTTPS 2xx.
    expect(lbMain).toContain('resource "hcloud_network" "lb"');
    expect(lbMain).toMatch(/use_private_ip\s+=\s+true/);
    expect(lbMain).toContain('status_codes = ["2??"]');
    expect(lbMain).toMatch(/tls\s+=\s+true/);
    expect(lbMain).not.toContain("3??");
  });

  it("wires DigitalOcean managed LB via source_load_balancer_uids so copy servers stay closed to the public internet", () => {
    const plan = multiCopyPlan({ provider: "digitalocean", lbKind: "provider", size: "2" });
    const files = renderInfra(plan, renderCtx());
    const main = files.find((f) => f.path.endsWith("/main.tf"))?.content ?? "";
    const lbMain =
      files.find((f) => f.path.endsWith("modules/digitalocean-load-balancer/main.tf"))?.content ??
      "";
    const serverMain =
      files.find((f) => f.path.endsWith("modules/digitalocean-droplet/main.tf"))?.content ?? "";

    expect(main).toContain('module "load_balancer"');
    expect(main).toMatch(
      /droplet_ids\s+=\s+\[tonumber\(module\.server\.server_id\), tonumber\(module\.server_web2\.server_id\)\]/,
    );
    expect(main).toMatch(/size_unit\s+=\s+2/);
    expect(main).toMatch(/load_balancer_uids\s+=\s+\[module\.load_balancer\.load_balancer_id\]/);
    // Copy server stays closed to public internet (web = false), accepting 80/443 only from the LB UID.
    const web2Block = main.slice(main.indexOf('module "server_web2"'));
    expect(web2Block).toMatch(/web\s+=\s+false/);
    expect(web2Block).toMatch(
      /load_balancer_uids\s+=\s+\[module\.load_balancer\.load_balancer_id\]/,
    );
    expect(serverMain).toContain("source_load_balancer_uids = var.load_balancer_uids");
    expect(lbMain).toMatch(/protocol\s+=\s+"https"/);
    expect(lbMain).toMatch(/port\s+=\s+443/);
  });

  it("wires OVHcloud managed LB with current ovh_cloud_loadbalancer resources (never deprecated ovh_cloud_project_loadbalancer)", () => {
    const plan = multiCopyPlan({ provider: "ovhcloud", lbKind: "provider", size: "medium" });
    const files = renderInfra(plan, renderCtx());
    const main = files.find((f) => f.path.endsWith("/main.tf"))?.content ?? "";
    const lbMain =
      files.find((f) => f.path.endsWith("modules/ovhcloud-load-balancer/main.tf"))?.content ?? "";

    expect(main).toContain('module "load_balancer"');
    expect(main).toMatch(
      /member_ips\s+=\s+\{ "app" = module\.server\.ipv4_address, "web2" = module\.server_web2\.ipv4_address \}/,
    );
    expect(main).toMatch(/flavor_name\s+=\s+"medium"/);
    expect(lbMain).toContain('resource "ovh_cloud_loadbalancer" "app"');
    expect(lbMain).toContain('resource "ovh_cloud_loadbalancer_listener" "https"');
    expect(lbMain).toContain('resource "ovh_cloud_loadbalancer_pool" "https"');
    expect(lbMain).toContain('resource "ovh_cloud_loadbalancer_pool_member" "https"');
    expect(lbMain).toContain('data "ovh_cloud_project_loadbalancer_flavors" "this"');
    expect(lbMain).toContain("health_monitor {");
    expect(lbMain).not.toContain('ovh_cloud_project_loadbalancer"');
  });

  it("wires Cloudflare Load Balancing v5 module with Host header, account variable, origin firewall CIDRs, and suppresses colliding A/AAAA DNS records", () => {
    const plan = multiCopyPlan({
      provider: "contabo",
      location: "EU",
      serverType: "V45",
      lbKind: "cloudflare",
      extraWebCopies: 2,
    });
    const files = renderInfra(plan, renderCtx());
    const main = files.find((f) => f.path.endsWith("/main.tf"))?.content ?? "";
    const vars = files.find((f) => f.path.endsWith("/variables.tf"))?.content ?? "";
    const lbMain =
      files.find((f) => f.path.endsWith("modules/cloudflare-load-balancer/main.tf"))?.content ?? "";

    expect(main).toContain('module "load_balancer"');
    expect(main).toMatch(/account_id\s+=\s+var\.cloudflare_account_id/);
    expect(main).toMatch(
      /origins\s+=\s+\{ "app" = module\.server\.ipv4_address, "web2" = module\.server_web2\.ipv4_address, "web3" = module\.server_web3\.ipv4_address \}/,
    );
    // Colliding apex A/AAAA records are suppressed while Cloudflare LB owns var.domain.
    expect(main).toMatch(/ipv4_record\s+=\s+false/);
    expect(main).toMatch(/ipv6_record\s+=\s+false/);
    // Copy servers open web=true restricted to Cloudflare CIDRs.
    const web2Block = main.slice(main.indexOf('module "server_web2"'));
    expect(web2Block).toMatch(/web\s+=\s+true/);
    expect(web2Block).toMatch(/http_allowed_cidrs\s+=\s+var\.http_allowed_cidrs/);
    expect(vars).toContain('variable "cloudflare_account_id"');

    // Monitor sends Host header and uses v5 fallback_pool attribute.
    expect(lbMain).toContain("Host = [var.domain]");
    expect(lbMain).toContain("fallback_pool   = cloudflare_load_balancer_pool.app.id");
    expect(lbMain).not.toContain("fallback_pool_id");

    // 3 web servers (app + web2 + web3): 2 included ($5) + 1 extra ($5) = $10/mo.
    const cost = managedLoadBalancerCost(plan);
    expect(cost).toMatchObject({
      kind: "cloudflare",
      providerName: "Cloudflare",
      monthlyAmount: 10,
      currency: "USD",
    });
  });

  it("supports ordered reversible cutover (prepare -> active -> rollback -> edge) and retires front-server edge balancing only when active", () => {
    const cfPlan = multiCopyPlan({ provider: "hetzner", lbKind: "cloudflare" });

    // Prepare stage: LB pool/monitor are provisioned, enable_load_balancer = false, DNS still owns A/AAAA, front Caddy still balances.
    const prepareInfra = renderInfra(cfPlan, renderCtx({ loadBalancerStage: "prepare" }));
    const prepareMain = prepareInfra.find((f) => f.path.endsWith("/main.tf"))?.content ?? "";
    expect(prepareMain).toMatch(/enable_load_balancer\s+=\s+false/);
    expect(prepareMain).not.toMatch(/ipv4_record\s+=\s+false/);
    const prepareCaddy = renderCaddyfile(cfPlan, { loadBalancerStage: "prepare" }).content;
    expect(prepareCaddy).toContain("10.200.4.2");

    // Active stage: LB takes traffic, colliding A/AAAA suppressed, front Caddy retires remote copy balancing.
    const activeInfra = renderInfra(cfPlan, renderCtx({ loadBalancerStage: "active" }));
    const activeMain = activeInfra.find((f) => f.path.endsWith("/main.tf"))?.content ?? "";
    expect(activeMain).toMatch(/enable_load_balancer\s+=\s+true/);
    expect(activeMain).toMatch(/ipv4_record\s+=\s+false/);
    const activeCaddy = renderCaddyfile(cfPlan, { loadBalancerStage: "active" }).content;
    expect(activeCaddy).not.toContain("10.200.4.2");

    // Rollback stage: front Caddy restores copy upstreams and DNS takes back A/AAAA before LB teardown.
    const rollbackInfra = renderInfra(cfPlan, renderCtx({ loadBalancerStage: "rollback" }));
    const rollbackMain = rollbackInfra.find((f) => f.path.endsWith("/main.tf"))?.content ?? "";
    expect(rollbackMain).toMatch(/enable_load_balancer\s+=\s+false/);
    expect(rollbackMain).not.toMatch(/ipv4_record\s+=\s+false/);
    const rollbackCaddy = renderCaddyfile(cfPlan, { loadBalancerStage: "rollback" }).content;
    expect(rollbackCaddy).toContain("10.200.4.2");

    // Cutover plan steps exist in both directions.
    expect(loadBalancerCutoverPlan("to-managed", "provider").map((s) => s.stage)).toEqual([
      "prepare",
      "active",
    ]);
    expect(loadBalancerCutoverPlan("to-edge", "cloudflare").map((s) => s.stage)).toEqual([
      "rollback",
      "edge",
    ]);
  });
});
