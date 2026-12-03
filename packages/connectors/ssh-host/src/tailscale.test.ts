import type { CommandResult, RemoteExec } from "@opscrew/contracts";
import { fakeSecret } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import { FakeHost } from "./__fixtures__/fake-host";
import { applyHostPlan } from "./apply";
import type { HostFacts } from "./facts";
import { hostPlanHash } from "./hash";
import { inspectHost } from "./inspect";
import { planPublicSsh, planTailscaleMesh } from "./plan";
import { stepScripts } from "./steps";
import {
  parseTailscaleStatus,
  readTailscaleStatus,
  TAILSCALE_MESH_INTERFACE,
  TailscaleMeshParamsSchema,
} from "./tailscale";

const BASE_FACTS = await inspectHost(new FakeHost());

function fakeFacts(): HostFacts {
  return {
    ...BASE_FACTS,
    firewall: {
      ...BASE_FACTS.firewall,
      ufw: "active",
      ufwRules: [
        {
          rule: "allow in on tailscale0 to any port 22 proto tcp",
          comment: "opscrew-network-ssh",
        },
      ],
    },
  };
}

describe("056 Tailscale and Headscale ssh-host step", () => {
  it("validates Tailscale and Headscale params and rejects plaintext HTTP or mismatched controlUrl", () => {
    expect(
      TailscaleMeshParamsSchema.safeParse({
        provider: "tailscale",
        hostname: "shop-app",
        tags: ["tag:opscrew-shop"],
        sshPort: 22,
        acceptDns: false,
      }).success,
    ).toBe(true);

    expect(
      TailscaleMeshParamsSchema.safeParse({
        provider: "headscale",
        controlUrl: "https://headscale.example.com",
        hostname: "shop-app",
        tags: ["tag:opscrew-shop"],
        sshPort: 22,
        acceptDns: false,
      }).success,
    ).toBe(true);

    expect(
      TailscaleMeshParamsSchema.safeParse({
        provider: "headscale",
        controlUrl: "http://headscale.example.com",
        hostname: "shop-app",
        tags: ["tag:opscrew-shop"],
        sshPort: 22,
        acceptDns: false,
      }).success,
    ).toBe(false);

    expect(
      TailscaleMeshParamsSchema.safeParse({
        provider: "tailscale",
        controlUrl: "https://headscale.example.com",
        hostname: "shop-app",
        tags: ["tag:opscrew-shop"],
        sshPort: 22,
        acceptDns: false,
      }).success,
    ).toBe(false);
  });

  it("plans tailscale-mesh with zero secrets and uses --auth-key=file:... with stdin delivery", async () => {
    const plan = planTailscaleMesh(
      fakeFacts(),
      {
        app: "shop",
        mesh: {
          provider: "headscale",
          controlUrl: "https://headscale.example.com",
          hostname: "shop-app",
          tags: ["tag:opscrew-shop"],
          sshPort: 22,
          acceptDns: false,
        },
      },
      "opscrew vpn mesh headscale",
    );

    expect(plan.findings).toEqual([]);
    expect(plan.steps).toHaveLength(1);
    const step = plan.steps[0];
    expect(step?.id).toBe("tailscale-mesh");
    expect(JSON.stringify(plan)).not.toContain("tskey-");

    const scripts = stepScripts(plan, step as NonNullable<typeof step>);
    expect(scripts.secrets).toEqual({ names: ["tailscaleAuthKey"], required: true });
    expect(scripts.apply).toContain('--auth-key="file:$KEY_FILE"');
    expect(scripts.apply).toContain('--login-server="$CONTROL_URL"');
    expect(scripts.apply).toContain("chmod 0600");
    expect(scripts.apply).toContain("trap cleanup_key EXIT INT TERM");

    // Verify applyHostPlan enforces hash approval and passes auth key ONLY via stdin.
    const seen: Array<{ command: string; input?: string }> = [];
    const authKey = fakeSecret("tailscale-key");
    const remote: RemoteExec = {
      host: "203.0.113.10",
      async run(command, options): Promise<CommandResult> {
        seen.push({ command, ...(options?.input !== undefined ? { input: options.input } : {}) });
        if (command.includes("privilege.probe") || command.includes("id -u")) {
          return { exitCode: 0, stdout: "root\n", stderr: "", timedOut: false };
        }
        if (command.includes("record.read")) {
          return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
        }
        if (command.includes("tailscale-mesh.check")) {
          return {
            exitCode: 0,
            stdout: "prev.installed=false\nstate=change\n",
            stderr: "",
            timedOut: false,
          };
        }
        return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
      },
    };

    const applied = await applyHostPlan(remote, plan, {
      approvedHash: hostPlanHash(plan),
      command: "opscrew vpn mesh headscale",
      secrets: { tailscaleAuthKey: authKey },
      verifyLogin: async () => true,
    });
    expect(applied.applied).toEqual(["tailscale-mesh"]);
    const applyCall = seen.find((c) => c.command.includes("tailscale-mesh.apply"));
    expect(applyCall?.input).toBe(`${authKey}\n`);
    // Key must NEVER appear in any command line sent to SSH.
    for (const call of seen) {
      expect(call.command).not.toContain(authKey);
    }
  });

  it("allows closing public SSH on tailscale0 in planPublicSsh", () => {
    const plan = planPublicSsh(
      fakeFacts(),
      {
        app: "shop",
        publicSsh: {
          open: false,
          interface: TAILSCALE_MESH_INTERFACE,
          allowedCidrs: [],
          sshPort: 22,
          cloudServer: true,
        },
      },
      "opscrew secure --close-public-ssh",
    );
    expect(plan.findings).toEqual([]);
    expect(plan.steps[0]?.params.interface).toBe("tailscale0");
    expect(plan.steps[0]?.state).toBe("in-place");
  });

  it("parses tailscale status --json and ignores Go zero-time LastHandshake", async () => {
    const json = JSON.stringify({
      BackendState: "Running",
      Self: {
        HostName: "shop-app",
        DNSName: "shop-app.tailnet.ts.net.",
        TailscaleIPs: ["100.64.0.1"],
        Online: true,
        Tags: ["tag:opscrew-shop"],
      },
      Peer: {
        "nodekey:aaa": {
          HostName: "shop-data",
          DNSName: "shop-data.tailnet.ts.net.",
          TailscaleIPs: ["100.64.0.2"],
          Online: true,
          LastHandshake: "2026-12-02T17:00:00Z",
          Tags: ["tag:opscrew-shop"],
        },
        "nodekey:bbb": {
          HostName: "laptop",
          TailscaleIPs: ["100.64.0.10"],
          Online: false,
          LastHandshake: "0001-01-01T00:00:00Z",
          Tags: ["tag:opscrew-operator"],
        },
      },
    });
    const parsed = parseTailscaleStatus(json);
    expect(parsed.backendState).toBe("Running");
    expect(parsed.self?.hostname).toBe("shop-app");
    expect(parsed.self?.dnsName).toBe("shop-app.tailnet.ts.net");
    expect(parsed.peers).toHaveLength(2);
    expect(parsed.peers[0]?.lastHandshake?.toISOString()).toBe("2026-12-02T17:00:00.000Z");
    expect(parsed.peers[1]?.lastHandshake).toBeUndefined();

    const remote: RemoteExec = {
      host: "203.0.113.10",
      async run(): Promise<CommandResult> {
        return { exitCode: 0, stdout: json, stderr: "", timedOut: false };
      },
    };
    const live = await readTailscaleStatus(remote);
    expect(live).toEqual(parsed);
  });
});
