import { describe, expect, it } from "vitest";
import { definition } from "./index";

describe("@opscrew/edge-provider-cloudflare", () => {
  it("exposes Cloudflare's capabilities, real-IP header, credentials, Terraform metadata, and SecOps texts", () => {
    expect(definition.id).toBe("cloudflare");
    expect(definition.displayName).toBe("Cloudflare");
    expect(definition.capabilities).toEqual({
      originAuth: "cloudflare-aop",
      originIpFiltering: "compact-cidrs",
      realIpHeader: "CF-Connecting-IP",
      loadBalancing: {
        baseMonthlyUsd: 5,
        perAdditionalOriginUsd: 5,
        pricesAsOf: "2026-12-03T00:00:00.000Z",
        pricingSource: "https://developers.cloudflare.com/load-balancing/reference/billing/",
        minHealthIntervalSeconds: 60,
        module: expect.objectContaining({
          name: "cloudflare-load-balancer",
        }),
      },
    });
    expect(definition.credentials.envVars).toEqual(["CLOUDFLARE_API_TOKEN"]);
    expect(definition.terraform).toEqual({
      provider: {
        name: "cloudflare",
        source: "cloudflare/cloudflare",
        version: "~> 5.27",
      },
      credentialsComment: "Token from the CLOUDFLARE_API_TOKEN environment variable.",
      dnsRecordResourceType: "cloudflare_dns_record",
    });
    expect(definition.texts.secops.edgeLabel).toBe("Cloudflare's edge");
  });
});
