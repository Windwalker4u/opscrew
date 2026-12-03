// Feature 058 Wave A: end-to-end ordered load balancer cutover in `runProvision`
// (both `to-managed`: prepare -> health gate -> active, and `to-edge`: rollback -> edge removal).
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { FakeZone } from "@opscrew/connector-cloudflare/testing";
import { HostFactsSchema } from "@opscrew/connector-ssh-host";
import type { LoadBalancerHealth } from "@opscrew/contracts";
import { findExecutable, OpsCrewError } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { APP_SERVER, DeployPlanSchema, readArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { recordGeneratedEntries } from "../shared/app-secrets";
import {
  createProject,
  createTestPhaseDeps,
  FakeEngine,
  FakeGitHub,
  FakeHostServer,
  fakeCloudflare,
  fakeSharedCloudflare,
  freshFacts,
  projectRunner,
  readyRemote,
  ScriptedApprovalHandler,
  SERVER_IPV4,
  SERVER_IPV6,
  testPlan,
} from "../testing";
import { noOtherApps } from "../testing/other-apps";
import { runProvision } from "./run";
import type { ProvisionServices } from "./types";

const STRIPE = fakeSecret("stripe-live-key");
const HCLOUD = fakeSecret("hcloud-token");
const WG_KEY = (n: number) => `${String(n).repeat(42)}A=`;

function lbPlan(options: {
  kind: "provider" | "edge";
  deploymentLb?: {
    id: string;
    stage: "prepare" | "active" | "rollback";
    size?: string;
    policy?: "round_robin" | "least_conn" | "ip_hash";
  };
}) {
  const base = testPlan({ domain: "shop.example.com", deployed: true });
  return DeployPlanSchema.parse({
    ...base,
    dns: { ...base.dns, proxied: false },
    app: { ...base.app, servers: ["web2"] },
    servers: [
      {
        name: "web2",
        target: {
          provider: "hetzner",
          mode: "vps-compose",
          location: "nbg1",
          serverType: "cx23",
          backups: false,
        },
      },
    ],
    scaling: {
      loadBalancer:
        options.kind === "provider"
          ? { kind: "provider", policy: "least_conn", size: "lb11" }
          : { kind: "edge", policy: "least_conn" },
    },
    deployment: {
      ...base.deployment,
      ...(options.deploymentLb !== undefined ? { loadBalancer: options.deploymentLb } : {}),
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

/**
 * Fake IaC engine that snapshots `main.tf` and `shop.caddy` at each `plan()` call so the test
 * proves the exact ordered HCL and Caddy states applied at Step 1 and Step 2.
 */
function recordingEngine(
  root: string,
  planDir: string,
  runtimeDir: string,
  options: { secondPlanDestroys?: boolean } = {},
) {
  const snapshots: Array<{ mainTf: string; caddy: string; hasDestroy: boolean }> = [];
  let planNumber = 0;
  const base = new FakeEngine({
    outputs: {
      server_ipv4: SERVER_IPV4,
      server_ipv6: SERVER_IPV6,
      server_id: "101",
      server_name: "shop",
      url: "https://shop.example.com",
      load_balancer_id: "8801",
      load_balancer_ipv4: "198.51.100.88",
      load_balancer_ipv6: "2001:db8:88::1",
      extra_servers: {
        web2: { ipv4: "198.51.100.20", ipv6: "2001:db8:20::1", id: "102", name: "shop-web2" },
      },
    },
  });
  const origPlan = base.plan.bind(base);
  base.plan = async (dir, planFile, opts) => {
    planNumber += 1;
    const mainTf = await readFile(join(root, planDir, "main.tf"), "utf8");
    const caddy = await readFile(join(root, runtimeDir, "edge/sites/shop.caddy"), "utf8");
    const hasDestroy = options.secondPlanDestroys === true && planNumber === 2;
    snapshots.push({ mainTf, caddy, hasDestroy });
    const summary = await origPlan(dir, planFile, opts);
    if (hasDestroy) {
      return {
        ...summary,
        hasDestroy: true,
        changes: [
          {
            address: "module.load_balancer.hcloud_load_balancer.app",
            type: "hcloud_load_balancer",
            name: "app",
            provider: "hetzner",
            action: "delete",
          },
        ],
        counts: { create: 0, update: 0, delete: 1, replace: 0 },
      };
    }
    return {
      ...summary,
      changes: [
        ...summary.changes,
        {
          address: `module.step_${planNumber}.resource`,
          type: "hcloud_load_balancer",
          name: `step_${planNumber}`,
          provider: "hetzner",
          action: planNumber === 1 ? "create" : "update",
        },
      ],
    };
  };
  return { engine: base, snapshots };
}

async function setupLbProvision(
  plan: ReturnType<typeof lbPlan>,
  healthImpl: (id: string) => Promise<LoadBalancerHealth>,
  options: { secondPlanDestroys?: boolean } = {},
) {
  const project = await createProject(plan);
  await writeFile(join(project.root, "production.env"), `STRIPE_SECRET_KEY=${STRIPE}\n`);
  const { engine, snapshots } = recordingEngine(
    project.root,
    plan.infra.dir,
    "opscrew/runtime",
    options,
  );
  const github = new FakeGitHub();
  const handler = new ScriptedApprovalHandler(() => true);
  const zone = new FakeZone();
  const healthCalls: string[] = [];
  const deps = await createTestPhaseDeps({
    root: project.root,
    env: {
      ...process.env,
      OPSCREW_HOME: join(project.root, ".home-opscrew"),
      HCLOUD_TOKEN: HCLOUD,
      CLOUDFLARE_API_TOKEN: fakeSecret("cloudflare-token"),
      OPSCREW_APP_ENV_FILE: "production.env",
    },
    runner: projectRunner(),
    approvalHandler: handler,
  });
  await recordGeneratedEntries(deps, "network", { app: WG_KEY(3), web2: WG_KEY(4) });
  const serverHost = new FakeHostServer(HostFactsSchema.parse(freshFacts()));
  const services: ProvisionServices = {
    otherApps: { inspect: noOtherApps },
    engine: async () => engine,
    provider: { configured: true, verify: async () => ({ ok: true, message: "ok" }) },
    loadBalancers: {
      health: async (id) => {
        healthCalls.push(id);
        return healthImpl(id);
      },
    },
    cloudflare: fakeCloudflare(),
    sharedCloudflare: fakeSharedCloudflare(zone),
    github,
    tcpConnect: async () => true,
    remote: readyRemote,
    serverHost,
    sleep: async () => undefined,
  };
  return { ...project, deps, engine, snapshots, handler, services, healthCalls };
}

describe.skipIf(!findExecutable("git"))(
  "ordered managed load balancer cutover in runProvision",
  () => {
    it("runs to-managed in order: prepare (DNS on front server) -> provider health gate -> active (DNS on LB)", async () => {
      const { deps, snapshots, handler, services, healthCalls } = await setupLbProvision(
        lbPlan({ kind: "provider" }),
        async (id) => ({
          id,
          status: "running",
          allHealthy: true,
          targets: [
            { targetId: "101", healthy: true, status: "healthy" },
            { targetId: "102", healthy: true, status: "healthy" },
          ],
        }),
      );

      const result = await runProvision(deps, { services, push: false, secrets: false });
      expect(result.applied).toBe(true);

      // Two distinct hash-approved iac-apply plans were executed.
      const iacApprovals = handler.requests.filter((r) => r.kind === "iac-apply");
      expect(iacApprovals).toHaveLength(2);
      expect(iacApprovals[0]?.details).toContain("step 1 of 2 (prepare)");
      expect(iacApprovals[1]?.details).toContain("step 2 of 2 (active)");

      // Step 1 ("prepare"): created LB while DNS and edge balancing stayed on the front server.
      expect(snapshots).toHaveLength(2);
      expect(snapshots[0]?.mainTf).toContain('module "load_balancer"');
      expect(snapshots[0]?.mainTf).toMatch(/ipv4\s+=\s+module\.server\.ipv4_address/);
      expect(snapshots[0]?.mainTf).not.toContain("module.load_balancer.load_balancer_ipv4");
      expect(snapshots[0]?.caddy).toContain("10.200.4.2:18090");

      // Provider health gate was called with the created LB id between Step 1 and Step 2.
      expect(healthCalls).toEqual(["8801"]);

      // Step 2 ("active"): moved DNS to LB and retired front-server edge balancing.
      expect(snapshots[1]?.mainTf).toContain('module "load_balancer"');
      expect(snapshots[1]?.mainTf).toMatch(/ipv4\s+=\s+module\.load_balancer\.load_balancer_ipv4/);
      expect(snapshots[1]?.caddy).not.toContain("10.200.4.2:18090");

      // plan.yaml recorded deployment.loadBalancer at stage "active".
      const saved = await readArtifact("plan", deps.paths.files.plan);
      expect(saved.deployment.loadBalancer).toEqual({
        id: "8801",
        stage: "active",
        size: "lb11",
        policy: "least_conn",
      });
    });

    it("stops before DNS cutover when the provider health gate reports an unhealthy target and persists prepare stage", async () => {
      const { deps, snapshots, handler, services, healthCalls } = await setupLbProvision(
        lbPlan({ kind: "provider" }),
        async (id) => ({
          id,
          status: "running",
          allHealthy: false,
          targets: [
            { targetId: "101", healthy: true, status: "healthy" },
            { targetId: "102", healthy: false, status: "unhealthy" },
          ],
        }),
      );

      const error = await runProvision(deps, { services, push: false, secrets: false }).catch(
        (e: unknown) => e,
      );
      expect(error).toBeInstanceOf(OpsCrewError);
      expect((error as OpsCrewError).code).toBe("PHASE_PRECONDITION");
      expect((error as OpsCrewError).message).toContain("102 (unhealthy)");
      expect((error as OpsCrewError).message).toContain("DNS remains on the front server");

      // Only Step 1 ("prepare") ran; Step 2 never ran so DNS never moved.
      expect(snapshots).toHaveLength(1);
      expect(snapshots[0]?.mainTf).toMatch(/ipv4\s+=\s+module\.server\.ipv4_address/);
      expect(handler.requests.filter((r) => r.kind === "iac-apply")).toHaveLength(1);
      expect(healthCalls).toEqual(["8801"]);

      // plan.yaml recorded stage "prepare" so the next run can resume right at the health gate.
      const saved = await readArtifact("plan", deps.paths.files.plan);
      expect(saved.deployment.loadBalancer).toEqual({
        id: "8801",
        stage: "prepare",
        size: "lb11",
        policy: "least_conn",
      });
    });

    it("runs to-edge removal in order: rollback (DNS back to front server, LB kept) -> edge (LB destroyed)", async () => {
      const { deps, snapshots, handler, services } = await setupLbProvision(
        lbPlan({
          kind: "edge",
          deploymentLb: { id: "8801", stage: "active", size: "lb11", policy: "least_conn" },
        }),
        async () => {
          throw new Error("health gate must not run during to-edge removal");
        },
        { secondPlanDestroys: true },
      );

      const result = await runProvision(deps, { services, push: false, secrets: false });
      expect(result.applied).toBe(true);

      const iacApprovals = handler.requests.filter((r) => r.kind === "iac-apply");
      expect(iacApprovals).toHaveLength(2);
      expect(iacApprovals[0]?.details).toContain("step 1 of 2 (rollback)");
      expect(iacApprovals[0]?.allowDestroy).toBeFalsy();
      expect(iacApprovals[1]?.allowDestroy).toBe(true);

      // Step 1 ("rollback"): kept module.load_balancer alive while restoring DNS & edge balancing to front server.
      expect(snapshots).toHaveLength(2);
      expect(snapshots[0]?.mainTf).toContain('module "load_balancer"');
      expect(snapshots[0]?.mainTf).toMatch(/ipv4\s+=\s+module\.server\.ipv4_address/);
      expect(snapshots[0]?.caddy).toContain("10.200.4.2:18090");

      // Step 2 ("edge"): removed module.load_balancer in a separate destroy-confirmed plan.
      expect(snapshots[1]?.mainTf).not.toContain('module "load_balancer"');
      expect(snapshots[1]?.mainTf).toMatch(/ipv4\s+=\s+module\.server\.ipv4_address/);
      expect(snapshots[1]?.hasDestroy).toBe(true);

      // plan.yaml cleared deployment.loadBalancer after removal.
      const saved = await readArtifact("plan", deps.paths.files.plan);
      expect(saved.deployment.loadBalancer).toBeUndefined();
    });
  },
);
