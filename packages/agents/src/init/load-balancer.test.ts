import { FAKE_ZONE_ID, FakeZone } from "@opscrew/connector-cloudflare/testing";
import type { CommandResult, FetchLike } from "@opscrew/contracts";
import { fakeSecret } from "@opscrew/core/testing";
import { DeployPlanSchema, writeArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { createTestPhaseDeps, ScriptedRunner } from "../testing";
import { testPlan } from "../verify/__fixtures__/plan";
import { runInitChecks } from "./index";

const HCLOUD = fakeSecret("aws-secret-access-key", "hcloud-lb");
const CLOUDFLARE = fakeSecret("aws-secret-access-key", "cf-lb");
const GITHUB = fakeSecret("github-token", "init-lb");

const ALL_TOOLS = ["git", "tofu", "ssh", "ssh-keyscan", "gitleaks", "osv-scanner", "trivy"];
const ok = (stdout = ""): CommandResult => ({ exitCode: 0, stdout, stderr: "" });
const failed = (stderr = ""): CommandResult => ({ exitCode: 1, stdout: "", stderr });

function runner(): ScriptedRunner {
  return new ScriptedRunner((command, args) => {
    if (command.endsWith("git")) {
      const sub = args.slice(2);
      if (sub[0] === "rev-parse") return ok("true\n");
      if (sub[0] === "remote") return ok("git@github.com:acme/shop.git\n");
    }
    if (command.endsWith("tofu") && args[0] === "version") {
      return ok(JSON.stringify({ terraform_version: "1.10.6" }));
    }
    return failed(`unexpected ${command}`);
  });
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function cloudflareLbFetch(opts: { zoneLbStatus?: number; accountPoolsStatus?: number } = {}): {
  fetch: FetchLike;
  calls: string[];
} {
  const calls: string[] = [];
  const rules = new FakeZone();
  const fetch: FetchLike = async (input, init) => {
    const url = new URL(String(input));
    calls.push(url.pathname);
    if (url.hostname === "api.hetzner.cloud") {
      return json(200, { locations: [{ id: 1, name: "nbg1", country: "DE" }] });
    }
    if (url.hostname === "api.github.com") {
      return json(200, { default_branch: "main", private: true, permissions: { push: true } });
    }
    if (url.hostname === "api.cloudflare.com") {
      if (url.pathname.endsWith("/user/tokens/verify")) {
        return json(200, { success: true, errors: [], result: { status: "active" } });
      }
      if (url.pathname.endsWith("/zones")) {
        return json(200, {
          success: true,
          errors: [],
          result: [
            {
              id: FAKE_ZONE_ID,
              name: "example.com",
              status: "active",
              name_servers: [],
              account: { id: "acct-lb-1", name: "Shop" },
            },
          ],
        });
      }
      if (url.pathname === `/client/v4/zones/${FAKE_ZONE_ID}/load_balancers`) {
        const status = opts.zoneLbStatus ?? 200;
        return status === 200
          ? json(200, { success: true, errors: [], result: [] })
          : json(status, {
              success: false,
              errors: [{ code: 10000, message: "Authentication error" }],
            });
      }
      if (url.pathname === "/client/v4/accounts/acct-lb-1/load_balancers/pools") {
        const status = opts.accountPoolsStatus ?? 200;
        return status === 200
          ? json(200, { success: true, errors: [], result: [] })
          : json(status, {
              success: false,
              errors: [{ code: 10000, message: "Authentication error" }],
            });
      }
      if (url.pathname.startsWith(`/client/v4/zones/${FAKE_ZONE_ID}`)) {
        return rules.fetch(input, init);
      }
    }
    return json(500, { message: `unexpected ${url}` });
  };
  return { fetch, calls };
}

function lbPlan(kind: "cloudflare" | "edge") {
  const base = testPlan({ domain: "example.com" });
  return DeployPlanSchema.parse({
    ...base,
    dns: { provider: "cloudflare", domain: "example.com", proxied: true, www: false },
    app: { ...base.app, servers: ["web2"] },
    servers: [
      {
        name: "web2",
        target: {
          provider: "hetzner",
          mode: "vps-compose",
          location: "nbg1",
          serverType: "cpx22",
          backups: false,
        },
      },
    ],
    network: {
      range: "10.200.4.0/24",
      members: [
        {
          name: "app",
          address: "10.200.4.1",
          port: 51820,
          publicKey: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
        },
        {
          name: "web2",
          address: "10.200.4.2",
          port: 51820,
          publicKey: "BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBA=",
        },
      ],
    },
    scaling: { loadBalancer: { kind, policy: "round_robin" } },
  });
}

describe("opscrew init Cloudflare Load Balancing permissions (058 Wave A)", () => {
  it("verifies Zone Load Balancers and Account Monitors/Pools permissions when kind is cloudflare", async () => {
    const net = cloudflareLbFetch();
    const deps = await createTestPhaseDeps({
      env: { HCLOUD_TOKEN: HCLOUD, CLOUDFLARE_API_TOKEN: CLOUDFLARE, GITHUB_TOKEN: GITHUB },
      fetch: net.fetch,
      runner: runner(),
    });
    await writeArtifact("plan", deps.paths.files.plan, lbPlan("cloudflare"));

    const checks = await runInitChecks(deps, {
      services: { which: (n) => (ALL_TOOLS.includes(n) ? `/usr/bin/${n}` : undefined) },
    });
    const cf = checks.find((c) => c.id === "cloudflare");
    expect(cf?.status).toBe("pass");
    expect(net.calls).toContain(`/client/v4/zones/${FAKE_ZONE_ID}/load_balancers`);
    expect(net.calls).toContain("/client/v4/accounts/acct-lb-1/load_balancers/pools");
  });

  it("fails cloudflare check with plain-English scope hint when token lacks Load Balancing permissions", async () => {
    const net = cloudflareLbFetch({ zoneLbStatus: 403, accountPoolsStatus: 403 });
    const deps = await createTestPhaseDeps({
      env: { HCLOUD_TOKEN: HCLOUD, CLOUDFLARE_API_TOKEN: CLOUDFLARE, GITHUB_TOKEN: GITHUB },
      fetch: net.fetch,
      runner: runner(),
    });
    await writeArtifact("plan", deps.paths.files.plan, lbPlan("cloudflare"));

    const checks = await runInitChecks(deps, {
      services: { which: (n) => (ALL_TOOLS.includes(n) ? `/usr/bin/${n}` : undefined) },
    });
    const cf = checks.find((c) => c.id === "cloudflare");
    expect(cf?.status).toBe("fail");
    expect(cf?.message).toContain("Zone → Load Balancers → Edit");
    expect(cf?.message).toContain("Account → Load Balancing: Monitors and Pools → Edit");
    expect(cf?.fix).toContain("Zone → Load Balancers → Edit");
    expect(cf?.fix).toContain("Account → Load Balancing: Monitors and Pools → Edit");
  });

  it("does NOT require Load Balancing permissions when loadBalancer.kind is edge", async () => {
    const net = cloudflareLbFetch({ zoneLbStatus: 403, accountPoolsStatus: 403 });
    const deps = await createTestPhaseDeps({
      env: { HCLOUD_TOKEN: HCLOUD, CLOUDFLARE_API_TOKEN: CLOUDFLARE, GITHUB_TOKEN: GITHUB },
      fetch: net.fetch,
      runner: runner(),
    });
    await writeArtifact("plan", deps.paths.files.plan, lbPlan("edge"));

    const checks = await runInitChecks(deps, {
      services: { which: (n) => (ALL_TOOLS.includes(n) ? `/usr/bin/${n}` : undefined) },
    });
    const cf = checks.find((c) => c.id === "cloudflare");
    expect(cf?.status).toBe("pass");
    expect(net.calls).not.toContain(`/client/v4/zones/${FAKE_ZONE_ID}/load_balancers`);
  });
});
