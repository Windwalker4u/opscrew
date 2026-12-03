import { readFile, rm } from "node:fs/promises";
import {
  type ApplyOptions,
  type ApplyResult,
  HostFactsSchema,
  type HostPlan,
  hostPlanHash,
} from "@opscrew/connector-ssh-host";
import type { RemoteExec } from "@opscrew/contracts";
import { fakeSecret } from "@opscrew/core/testing";
import { HEADSCALE_PINNED_VERSION, TAILSCALE_PERSONAL_NOTICE } from "@opscrew/iac-templates";
import { readArtifact, writeArtifact } from "@opscrew/plan-schema";
import { afterEach, describe, expect, it } from "vitest";
import { readNetwork } from "../network/read";
import { updateServerAddresses } from "../shared/server-record";
import { networkStatusLines } from "../status/network";
import {
  createTestPhaseDeps,
  DEPLOYED_AT,
  freshFacts,
  ScriptedApprovalHandler,
  testKeyMaker,
  testPlan,
} from "../testing";
import { vpnList } from "./list";
import { vpnMesh } from "./mesh";
import type { VpnServices } from "./servers";

let tempRoot: string | undefined;
afterEach(async () => {
  if (tempRoot !== undefined) {
    await rm(tempRoot, { recursive: true, force: true });
    tempRoot = undefined;
  }
});

async function setup(env: Record<string, string> = {}) {
  const deps = await createTestPhaseDeps({
    approvalHandler: new ScriptedApprovalHandler(() => true),
    env,
  });
  tempRoot = deps.paths.root;
  const base = testPlan();
  const plan = {
    ...base,
    app: { ...base.app, name: "demo" },
    deployment: { ...base.deployment, lastApplyAt: DEPLOYED_AT },
  };
  await writeArtifact("plan", deps.paths.files.plan, plan);
  await updateServerAddresses(deps.paths, (current) => ({
    ...current,
    deployment: { ipv4: "203.0.113.10" },
  }));
  const applies: Array<{ server: string; plan: HostPlan; options: ApplyOptions }> = [];
  const services: VpnServices = {
    remote: async (server): Promise<RemoteExec> => ({
      host: server,
      run: async () => ({ exitCode: 0, stdout: "docker\n", stderr: "" }),
    }),
    host: {
      inspect: async () =>
        HostFactsSchema.parse(freshFacts({ user: "deploy", privilege: "docker" })),
      async apply(remote: RemoteExec, plan: HostPlan, options: ApplyOptions): Promise<ApplyResult> {
        if (options.approvedHash !== hostPlanHash(plan)) throw new Error("hash mismatch");
        applies.push({ server: remote.host, plan, options });
        return {
          applied: plan.steps.filter((s) => s.state === "change").map((s) => s.id),
          skipped: [],
        };
      },
    },
    keys: testKeyMaker("mesh"),
    readTailscaleStatus: async () => ({
      backendState: "Running",
      self: {
        hostname: "demo-app",
        tailscaleIps: ["100.64.0.1"],
        online: true,
        tags: ["tag:opscrew-demo"],
      },
      peers: [
        {
          hostname: "laptop",
          tailscaleIps: ["100.64.0.2"],
          online: true,
          lastHandshake: new Date("2026-10-11T11:59:50.000Z"),
          tags: ["tag:opscrew-demo-ops"],
        },
      ],
    }),
  };
  return { deps, applies, services };
}

describe("056 vpnMesh (Tailscale & Headscale)", () => {
  it("configures Tailscale, prints Personal non-commercial notice, passes auth key via stdin only, and never persists it", async () => {
    const authKey = fakeSecret("tailscale-key");
    const { deps, applies, services } = await setup({ OPSCREW_MESH_AUTHKEY: authKey });

    const result = await vpnMesh(deps, { provider: "tailscale", services });
    expect(result.provider).toBe("tailscale");
    expect(result.notice).toBe(TAILSCALE_PERSONAL_NOTICE);
    expect(result.applied).toBe(true);
    expect(result.hostPlanHashes).toHaveLength(1);
    expect(result.aclPolicy).toContain("tag:opscrew-demo");
    expect(result.headscaleConfig).toBeUndefined();
    expect(applies).toHaveLength(1);
    expect(applies[0]?.options.secrets?.tailscaleAuthKey).toBe(authKey);

    // Zero secret leakage in plan.yaml or host plan JSON
    const planText = await readFile(deps.paths.files.plan, "utf8");
    expect(planText).not.toContain(authKey);
    expect(JSON.stringify(applies[0]?.plan)).not.toContain(authKey);

    const plan = await readArtifact("plan", deps.paths.files.plan);
    expect(plan.network?.mesh?.provider).toBe("tailscale");
    expect(networkStatusLines(plan, [], []).join("\n")).toContain("Mesh: Tailscale");
  });

  it("configures Headscale with pinned v0.28.0 config, compose, and mobile/desktop guidance", async () => {
    const authKey = `hs-preauth-${"FAKE".repeat(8)}`;
    const { deps, applies, services } = await setup({ TS_AUTHKEY: authKey });

    const result = await vpnMesh(deps, {
      provider: "headscale",
      controlUrl: "https://headscale.example.com",
      services,
    });
    expect(result.provider).toBe("headscale");
    expect(result.controlUrl).toBe("https://headscale.example.com");
    expect(result.headscaleConfig).toContain("server_url: https://headscale.example.com");
    expect(result.headscaleCompose).toContain(HEADSCALE_PINNED_VERSION);
    expect(result.joinGuidance.join("\n")).toContain("https://headscale.example.com");
    expect(result.joinGuidance.join("\n")).toContain("Android & iOS");
    expect(applies[0]?.options.secrets?.tailscaleAuthKey).toBe(authKey);

    const plan = await readArtifact("plan", deps.paths.files.plan);
    expect(networkStatusLines(plan, [], []).join("\n")).toContain(
      `Mesh: Headscale ${HEADSCALE_PINNED_VERSION} (https://headscale.example.com`,
    );

    // vpn list surfaces mesh guidance even before WireGuard devices exist
    const listed = await vpnList(deps, { services });
    expect(listed.devices).toEqual([]);

    // readNetwork reads Tailscale status when plan.network.mesh is set
    const withDevice = {
      ...plan,
      network: {
        ...(plan.network as NonNullable<typeof plan.network>),
        devices: [
          {
            name: "laptop",
            address: "10.200.4.100",
            publicKey: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
            addedAt: "2026-10-11T12:00:00.000Z",
          },
        ],
      },
    };
    const links = await readNetwork(deps, withDevice, services);
    expect(links).toEqual([
      expect.objectContaining({ from: "app", to: "laptop", kind: "device", up: true }),
    ]);

    // Removing the mesh clears plan.network.mesh without needing an auth key
    const removed = await vpnMesh(deps, { provider: "headscale", remove: true, services });
    expect(removed.removed).toBe(true);
    expect(removed.applied).toBe(true);
    const afterRemove = await readArtifact("plan", deps.paths.files.plan);
    expect(afterRemove.network?.mesh).toBeUndefined();
  });

  it("refuses Headscale without HTTPS controlUrl and refuses missing auth key cleanly", async () => {
    const { deps, services } = await setup();
    await expect(
      vpnMesh(deps, { provider: "headscale", controlUrl: "http://insecure.example.com", services }),
    ).rejects.toThrow(/https/i);

    await expect(vpnMesh(deps, { provider: "tailscale", services })).rejects.toMatchObject({
      message: /pre-auth key/,
      hint: /OPSCREW_MESH_AUTHKEY/,
    });
  });
});
