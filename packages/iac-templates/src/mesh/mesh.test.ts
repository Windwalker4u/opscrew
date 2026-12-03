import { describe, expect, it } from "vitest";
import { testPlan, testServices } from "../__fixtures__/plans";
import {
  defaultMeshOperatorTag,
  defaultMeshServerTag,
  HEADSCALE_IMAGE,
  HEADSCALE_PINNED_VERSION,
  renderHeadscaleCompose,
  renderHeadscaleConfig,
  renderMeshAclPolicy,
  renderMeshJoinGuidance,
  TAILSCALE_PERSONAL_NOTICE,
} from "./index";

describe("Tailscale and Headscale mesh renderers (Feature 056)", () => {
  it("renders a least-privilege ACL policy with tagOwners, inter-server ports, and operator SSH/dashboards", () => {
    const base = testPlan({ domain: "example.com", portainer: {} });
    const plan = {
      ...base,
      app: { ...base.app, name: "shop" },
      services: testServices({ postgres: true, redis: true }),
      network: {
        range: "10.200.4.0/24",
        members: [],
        devices: [],
        grants: [{ device: "laptop", service: "db", access: "read-only" as const }],
        publicSsh: true,
        mesh: {
          provider: "tailscale" as const,
          tags: [defaultMeshServerTag("shop")],
          operatorTag: defaultMeshOperatorTag("shop"),
          acceptDns: false,
        },
      },
    };

    const raw = renderMeshAclPolicy(plan, { sshPort: 2222 });
    const parsed = JSON.parse(raw) as {
      tagOwners: Record<string, string[]>;
      acls: Array<{ action: string; src: string[]; dst: string[] }>;
    };

    expect(parsed.tagOwners).toEqual({
      "tag:opscrew-shop": ["autogroup:admin"],
      "tag:opscrew-shop-operator": ["autogroup:admin"],
    });
    expect(parsed.acls).toEqual([
      {
        action: "accept",
        src: ["tag:opscrew-shop"],
        dst: ["tag:opscrew-shop:5432", "tag:opscrew-shop:6379"],
      },
      {
        action: "accept",
        src: ["tag:opscrew-shop-operator"],
        // SSH (2222), granted Postgres (5432), Portainer (9443) — NOT ungranted Valkey (6379).
        dst: ["tag:opscrew-shop:2222", "tag:opscrew-shop:5432", "tag:opscrew-shop:9443"],
      },
    ]);
  });

  it("renders pinned Headscale v0.28.0 config and hardened compose with zero secrets", () => {
    const config = renderHeadscaleConfig({
      serverUrl: "https://hs.example.com/",
      baseDomain: "tail.example.internal",
    });
    expect(config).toContain("server_url: https://hs.example.com");
    expect(config).toContain("mode: file");
    expect(config).toContain("path: /etc/headscale/policy.hujson");
    expect(config).toContain("base_domain: tail.example.internal");

    const compose = renderHeadscaleCompose();
    expect(compose).toContain(`image: ${HEADSCALE_IMAGE}`);
    expect(compose).toContain(HEADSCALE_PINNED_VERSION);
    expect(compose).toContain("read_only: true");
    expect(compose).toContain("- ALL");
    expect(compose).toContain("127.0.0.1:8080:8080");
  });

  it("surfaces the Tailscale Personal non-commercial notice and Headscale mobile/desktop custom-server steps", () => {
    const tsGuidance = renderMeshJoinGuidance({
      provider: "tailscale",
      tags: ["tag:opscrew-shop"],
      acceptDns: false,
    });
    expect(tsGuidance).toContain(TAILSCALE_PERSONAL_NOTICE);
    expect(tsGuidance).toContain("non-commercial");
    expect(tsGuidance).toContain("OPSCREW_MESH_AUTHKEY");

    const hsGuidance = renderMeshJoinGuidance({
      provider: "headscale",
      controlUrl: "https://hs.example.com",
      version: HEADSCALE_PINNED_VERSION,
      tags: ["tag:opscrew-shop"],
      acceptDns: false,
    });
    expect(hsGuidance).toContain("BSD-3-Clause");
    expect(hsGuidance).toContain("https://hs.example.com");
    expect(hsGuidance).toContain("headscale preauthkeys create");
    expect(hsGuidance).toContain("Android & iOS");
  });
});
