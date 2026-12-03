import { randomBytes } from "node:crypto";
import { CLOUD_PROVIDER_DECLARATIONS } from "@opscrew/contracts";
import { DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { testPlan } from "../__fixtures__/plans";
import { managedLoadBalancerCost, renderManagedLoadBalancerFiles } from "./index";

const key = () => randomBytes(32).toString("base64");

function multiCopyPlan(
  overrides: {
    provider?: "hetzner" | "digitalocean" | "ovhcloud" | "contabo";
    location?: string;
    serverType?: string;
    lbKind?: "edge" | "provider" | "cloudflare";
    size?: string;
  } = {},
) {
  const provider = overrides.provider ?? "hetzner";
  const location =
    overrides.location ??
    (provider === "digitalocean" ? "fra1" : provider === "ovhcloud" ? "GRA11" : "nbg1");
  const serverType =
    overrides.serverType ??
    (provider === "digitalocean" ? "s-2vcpu-2gb" : provider === "ovhcloud" ? "b3-8" : "cpx22");
  const base = testPlan({ domain: "shop.example.com" });
  return DeployPlanSchema.parse({
    ...base,
    app: {
      ...base.app,
      servers: ["web-2"],
    },
    target: {
      provider,
      mode: "vps-compose",
      location,
      serverType,
      backups: false,
      edge: "caddy",
    },
    servers: [
      {
        name: "web-2",
        target: { provider, mode: "vps-compose", location, serverType, backups: false },
      },
    ],
    network: {
      range: "10.200.4.0/24",
      members: [
        { name: "app", address: "10.200.4.1", port: 51820, publicKey: key() },
        { name: "web-2", address: "10.200.4.2", port: 51820, publicKey: key() },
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
  });

  it("renders every provider's own vendored load balancer module from the registry with zero provider-id branching", () => {
    const lbProviders = CLOUD_PROVIDER_DECLARATIONS.filter((d) => d.loadBalancer !== undefined);
    expect(lbProviders.map((d) => d.id)).toEqual(["hetzner", "digitalocean", "ovhcloud"]);

    for (const decl of lbProviders) {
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

      const cost = managedLoadBalancerCost(plan);
      expect(cost).toMatchObject({
        kind: "provider",
        priceKey: decl.loadBalancer?.priceKey,
        monthlyAmount: decl.loadBalancer?.monthlyPrice,
        currency: decl.loadBalancer?.currency,
      });
    }
  });

  it("renders Cloudflare Load Balancing v5 module through @opscrew/edge-providers and computes multi-origin cost", () => {
    const plan = multiCopyPlan({
      provider: "contabo",
      location: "EU",
      serverType: "V45",
      lbKind: "cloudflare",
    });
    const files = renderManagedLoadBalancerFiles(plan);
    expect(files.map((f) => f.path)).toEqual([
      "opscrew/infra/modules/cloudflare-load-balancer/main.tf",
      "opscrew/infra/modules/cloudflare-load-balancer/outputs.tf",
      "opscrew/infra/modules/cloudflare-load-balancer/variables.tf",
      "opscrew/infra/modules/cloudflare-load-balancer/versions.tf",
    ]);
    const main = files.find((f) => f.path.endsWith("main.tf"))?.content ?? "";
    expect(main).toContain('resource "cloudflare_load_balancer_monitor" "app"');
    expect(main).toContain('resource "cloudflare_load_balancer_pool" "app"');
    expect(main).toContain('resource "cloudflare_load_balancer" "app"');
    expect(main).toContain("fallback_pool   = cloudflare_load_balancer_pool.app.id");
    expect(main).not.toContain("fallback_pool_id");

    const cost = managedLoadBalancerCost(plan);
    expect(cost).toMatchObject({
      kind: "cloudflare",
      providerName: "Cloudflare",
      monthlyAmount: 5,
      currency: "USD",
    });
  });
});
