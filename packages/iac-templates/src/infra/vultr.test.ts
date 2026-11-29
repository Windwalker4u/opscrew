import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { NodeCommandRunner } from "@opscrew/core";
import { detectEngines } from "@opscrew/iac-engine";
import { DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { testCloudflare, testContext, testPlan } from "../__fixtures__/plans";
import { renderInfra } from "./index";

// Current Cloudflare edge ranges (15 IPv4 + 7 IPv6 = 22 CIDRs -> 66 web rules on TCP 80/443 & UDP 443).
const FULL_CLOUDFLARE_CIDRS = [
  "173.245.48.0/20",
  "103.21.244.0/22",
  "103.22.200.0/22",
  "103.31.4.0/22",
  "141.101.64.0/18",
  "108.162.192.0/18",
  "190.93.240.0/20",
  "188.114.96.0/20",
  "197.234.240.0/22",
  "198.41.128.0/17",
  "162.158.0.0/15",
  "104.16.0.0/13",
  "104.24.0.0/14",
  "172.64.0.0/13",
  "131.0.72.0/22",
  "2400:cb00::/32",
  "2606:4700::/32",
  "2803:f800::/32",
  "2405:b500::/32",
  "2405:8100::/32",
  "2a06:98c0::/29",
  "2c0f:f248::/32",
];

const UNDER_QUOTA_CIDRS = ["198.51.100.0/24", "203.0.113.0/24", "2001:db8:1::/48"];

function vultrPlan() {
  const base = testPlan({ provider: "vultr", domain: "shop.example.com", backups: false });
  return DeployPlanSchema.parse({
    ...base,
    security: {
      ...base.security,
      sshAllowedCidrs: ["203.0.113.10/32"],
      httpAllowedFrom: "edge",
    },
  });
}

describe("vultr rendered Terraform firewall quota precondition", () => {
  it("renders a blocking 50-rule precondition preserving restricted-origin guidance", () => {
    const files = renderInfra(
      vultrPlan(),
      testContext({ cloudflare: testCloudflare(), cloudflareRanges: FULL_CLOUDFLARE_CIDRS }),
    );
    const main = files.find((f) => f.path.endsWith("/modules/vultr-instance/main.tf"))?.content;
    expect(main).toBeDefined();
    expect(main).toContain("local.firewall_rule_count <= 50");
    expect(main).toContain("approved addresses");
    expect(main).not.toContain("httpAllowedFrom: any");
  });

  it("rejects an over-quota restricted-origin plan and accepts an under-quota exact list during command = plan", async (ctx) => {
    const runner = new NodeCommandRunner();
    const engines = await detectEngines({ runner });
    const engine =
      engines.find((e) => e.name === "tofu" && e.supported) ?? engines.find((e) => e.supported);
    if (engine === undefined || process.env.OPSCREW_IT !== "1") {
      ctx.skip(
        engine === undefined
          ? "no tofu/terraform binary on PATH"
          : "set OPSCREW_IT=1 to run mocked-provider plan test (initializes vultr & cloudflare schemas)",
      );
      return;
    }

    const dir = await mkdtemp(join(tmpdir(), "opscrew-vultr-plan-"));
    try {
      const files = renderInfra(
        vultrPlan(),
        testContext({ cloudflare: testCloudflare(), cloudflareRanges: FULL_CLOUDFLARE_CIDRS }),
      );
      for (const file of files) {
        const dest = join(dir, file.path);
        await mkdir(dirname(dest), { recursive: true });
        await writeFile(dest, file.content, "utf8");
      }
      const cwd = join(dir, "opscrew/infra/prod");

      const init = await runner.run(engine.binary, ["init", "-backend=false", "-no-color"], {
        cwd,
      });
      expect(init.exitCode, init.stderr).toBe(0);

      // 1. Over-quota restricted Cloudflare origin (15 v4 + 7 v6 = 66 web + 1 SSH + 2 ICMP = 69 > 50)
      //    must fail during planning before apply can create any billable Vultr resources.
      await writeFile(
        join(cwd, "over_quota.tftest.hcl"),
        `mock_provider "vultr" {}
mock_provider "cloudflare" {}

run "plans_full_cloudflare_origin" {
  command = plan
}
`,
        "utf8",
      );
      const overRun = await runner.run(
        engine.binary,
        ["test", "-filter=over_quota.tftest.hcl", "-no-color"],
        { cwd },
      );
      const overOutput = `${overRun.stdout}\n${overRun.stderr}`;
      expect(overRun.exitCode, overOutput).not.toBe(0);
      expect(overOutput).toContain("69 inbound rules");
      expect(overOutput).toContain("exceeding Vultr's limit of 50 rules");
      expect(overOutput).toContain("approved addresses");
      expect(overOutput).not.toContain("httpAllowedFrom: any");

      // 2. Under-quota exact CIDR list (3 CIDRs * 3 web ports + 1 SSH + 2 ICMP = 12 <= 50)
      //    must plan cleanly without errors.
      await writeFile(
        join(cwd, "under_quota.tftest.hcl"),
        `mock_provider "vultr" {}
mock_provider "cloudflare" {}

run "plans_under_quota_exact_cidrs" {
  command = plan

  variables {
    http_allowed_cidrs = ${JSON.stringify(UNDER_QUOTA_CIDRS)}
  }
}
`,
        "utf8",
      );
      const underRun = await runner.run(
        engine.binary,
        ["test", "-filter=under_quota.tftest.hcl", "-no-color"],
        { cwd },
      );
      expect(underRun.exitCode, `${underRun.stdout}\n${underRun.stderr}`).toBe(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 120_000);
});
