import { DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { testCloudflareAccount, testContext, testPlan } from "../__fixtures__/plans";
import { renderInfra } from "./index";

function workersPlan(options: { www?: boolean; emails?: string[] } = {}) {
  const base = testPlan({
    domain: options.www ? "example.com" : "staging.example.com",
    www: options.www ?? false,
  });
  return DeployPlanSchema.parse({
    ...base,
    target: {
      provider: "cloudflare-workers",
      mode: "workers-assets",
      worker: "shop-staging",
      render: "static",
      notFound: "single-page-application",
      site: { tool: "none", outputDir: "public" },
    },
    services: [],
    security: {
      ...base.security,
      ...(options.emails === undefined
        ? {}
        : { cloudflareAccess: { allowedEmails: options.emails } }),
    },
  });
}

describe("Cloudflare Access environment protection (055)", () => {
  const ctx = testContext({ cloudflare: testCloudflareAccount() });

  it("adds module.access with depends_on on Cloudflare Workers when security.cloudflareAccess is set", () => {
    const plan = workersPlan({ www: true, emails: ["alice@example.com", "bob@example.com"] });
    const files = renderInfra(plan, ctx);
    const main = files.find((f) => f.path.endsWith("/main.tf"))?.content ?? "";
    const tfvars = JSON.parse(
      files.find((f) => f.path.endsWith("/terraform.tfvars.json"))?.content ?? "{}",
    );
    expect(main).toContain('module "access"');
    expect(main).toContain('source = "./modules/cloudflare-access"');
    expect(main).toContain(
      'app_hostnames                     = var.www ? [var.domain, "www.${var.domain}"] : [var.domain]',
    );
    expect(main).toContain("depends_on = [module.access]");
    expect(tfvars.app_allowed_emails).toEqual(["alice@example.com", "bob@example.com"]);
    expect(tfvars.one_time_pin_identity_provider_id).toBe(
      testCloudflareAccount().oneTimePinIdentityProviderId,
    );
    expect(files.some((f) => f.path.endsWith("/modules/cloudflare-access/main.tf"))).toBe(true);
  });

  it("throws PHASE_PRECONDITION when one-time PIN identity provider id is missing for Workers Access", () => {
    const plan = workersPlan({ emails: ["alice@example.com"] });
    const noPinCtx = testContext({
      cloudflare: testCloudflareAccount({ oneTimePinIdentityProviderId: undefined }),
    });
    expect(() => renderInfra(plan, noPinCtx)).toThrow(/one-time PIN login method/);
  });

  it("renders standalone module.access on a Cloudflare-proxied cloud server", () => {
    const base = testPlan({ domain: "staging.example.com" });
    const plan = DeployPlanSchema.parse({
      ...base,
      security: {
        ...base.security,
        cloudflareAccess: { allowedEmails: ["ops@example.com"] },
      },
    });
    const files = renderInfra(plan, ctx);
    const main = files.find((f) => f.path.endsWith("/main.tf"))?.content ?? "";
    const tfvars = JSON.parse(
      files.find((f) => f.path.endsWith("/terraform.tfvars.json"))?.content ?? "{}",
    );
    expect(main).toContain('module "access"');
    expect(main).toContain("app_hostnames                     = [var.domain]");
    expect(tfvars.app_allowed_emails).toEqual(["ops@example.com"]);
    expect(files.some((f) => f.path.endsWith("/modules/cloudflare-access/main.tf"))).toBe(true);
  });

  it("renders wildcard app_hostnames for a preview environment with security.cloudflareAccess", () => {
    const base = testPlan({ domain: "example.com" });
    const plan = DeployPlanSchema.parse({
      ...base,
      environment: {
        name: "preview",
        previews: { domain: "previews.example.net", cap: 3, lifetimeDays: 7 },
      },
      app: { ...base.app, name: "shop-preview" },
      dns: { provider: "cloudflare", zone: "previews.example.net", proxied: true, www: false },
      security: {
        ...base.security,
        httpAllowedFrom: "edge",
        cloudflareAccess: { allowedEmails: ["team@example.com"] },
      },
    });
    const files = renderInfra(plan, ctx);
    const main = files.find((f) => f.path.endsWith("/main.tf"))?.content ?? "";
    expect(main).toContain('module "access"');
    expect(main).toContain('app_hostnames                     = ["*.${var.preview_domain}"]');
  });
});
