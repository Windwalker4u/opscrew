import { describe, expect, it } from "vitest";
import { DeployPlanSchema } from "./plan";

const VALID_BCRYPT_HASH = "$2b$10$.TtQJ4Jr6isd4Hp.mVfZeuh6Gws4rOQ/vdBczhDx.19NFK0Y84Dle";

function basePlan(overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: 1,
    createdAt: "2026-10-11T12:00:00.000Z",
    updatedAt: "2026-10-11T12:00:00.000Z",
    app: { name: "shop", port: 3000, healthPath: "/health", env: [] },
    target: {
      provider: "hetzner",
      mode: "vps-compose",
      location: "nbg1",
      serverType: "cx23",
      backups: true,
    },
    services: [],
    externalServices: [],
    cost: {
      monthly: { amount: 7.09, currency: "EUR" },
      breakdown: [{ item: "server", monthly: { amount: 7.09, currency: "EUR" } }],
      pricesIncludeVat: false,
      source: "static",
      asOf: "2026-06-15T00:00:00.000Z",
    },
    codeChanges: [],
    infra: {},
    dns: {
      provider: "cloudflare",
      domain: "shop.example.com",
      zone: "example.com",
      proxied: true,
    },
    cicd: { provider: "github-actions", registry: "ghcr", branch: "main" },
    security: {},
    ...overrides,
  };
}

describe("environment protection schema (055)", () => {
  it("accepts security.basicAuth with a bcrypt hash on server targets and fills default realm", () => {
    const plan = DeployPlanSchema.parse(
      basePlan({
        security: {
          basicAuth: { username: "preview", passwordHash: VALID_BCRYPT_HASH },
        },
      }),
    );
    expect(plan.security.basicAuth).toEqual({
      username: "preview",
      passwordHash: VALID_BCRYPT_HASH,
      realm: "Restricted",
    });
  });

  it("refuses plaintext passwords and weak bcrypt costs (< 10) in security.basicAuth", () => {
    const plain = DeployPlanSchema.safeParse(
      basePlan({
        security: { basicAuth: { username: "preview", passwordHash: "my-secret-password" } },
      }),
    );
    expect(plain.success).toBe(false);

    const weak = DeployPlanSchema.safeParse(
      basePlan({
        security: {
          basicAuth: {
            username: "preview",
            passwordHash: "$2a$06$DCq7YPn5Rq63x1Lad4cll.TV4S6ytwfsfvkgY8jIucDrjc8deX1s.",
          },
        },
      }),
    );
    expect(weak.success).toBe(false);
  });

  it("refuses security.basicAuth on Cloudflare Workers and points to security.cloudflareAccess", () => {
    const result = DeployPlanSchema.safeParse(
      basePlan({
        target: {
          provider: "cloudflare-workers",
          mode: "workers-assets",
          worker: "shop",
          render: "static",
          notFound: "single-page-application",
          site: { tool: "none", outputDir: "public" },
        },
        security: { basicAuth: { username: "preview", passwordHash: VALID_BCRYPT_HASH } },
      }),
    );
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues[0]?.message).toContain("security.cloudflareAccess");
    }
  });

  it("accepts security.cloudflareAccess on Cloudflare Workers and Cloudflare-proxied servers", () => {
    const workersPlan = DeployPlanSchema.parse(
      basePlan({
        target: {
          provider: "cloudflare-workers",
          mode: "workers-assets",
          worker: "shop",
          render: "static",
          notFound: "single-page-application",
          site: { tool: "none", outputDir: "public" },
        },
        security: { cloudflareAccess: { allowedEmails: ["alice@example.com"] } },
      }),
    );
    expect(workersPlan.security.cloudflareAccess).toEqual({
      allowedEmails: ["alice@example.com"],
    });

    const serverPlan = DeployPlanSchema.parse(
      basePlan({
        security: { cloudflareAccess: { allowedEmails: ["alice@example.com", "bob@example.com"] } },
      }),
    );
    expect(serverPlan.security.cloudflareAccess?.allowedEmails).toEqual([
      "alice@example.com",
      "bob@example.com",
    ]);
  });

  it("refuses security.cloudflareAccess on GitHub Pages, DNS-only servers, or empty emails", () => {
    const pages = DeployPlanSchema.safeParse(
      basePlan({
        target: {
          provider: "github-pages",
          mode: "pages-workflow",
          site: { tool: "none", outputDir: "public" },
        },
        dns: {
          provider: "cloudflare",
          domain: "shop.example.com",
          zone: "example.com",
          proxied: false,
        },
        security: { wafCustomRules: false, cloudflareAccess: { allowedEmails: ["a@example.com"] } },
      }),
    );
    expect(pages.success).toBe(false);

    const dnsOnly = DeployPlanSchema.safeParse(
      basePlan({
        dns: {
          provider: "cloudflare",
          domain: "shop.example.com",
          zone: "example.com",
          proxied: false,
        },
        security: { cloudflareAccess: { allowedEmails: ["a@example.com"] } },
      }),
    );
    expect(dnsOnly.success).toBe(false);

    const empty = DeployPlanSchema.safeParse(
      basePlan({
        security: { cloudflareAccess: { allowedEmails: [] } },
      }),
    );
    expect(empty.success).toBe(false);
  });
});
