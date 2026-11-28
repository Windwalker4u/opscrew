import type { FetchLike, WantedFirewall } from "@opscrew/contracts";
import { describe, expect, it } from "vitest";
import { VultrClient, type VultrFirewallRule } from "./client";
import { buildVultrFirewallRules, vultrFirewallApi } from "./firewalls";

const INSTANCE_ID = "11111111-2222-4333-8444-555555555555";
const GROUP_ID = "fw-group-001";

const CLOUDFLARE_V4 = Array.from({ length: 15 }, (_, i) => `173.245.${48 + i}.0/20`);
const CLOUDFLARE_V6 = Array.from({ length: 7 }, (_, i) => `2400:cb00:${i}::/32`);

function sampleWanted(cloudflare = false): WantedFirewall {
  const httpV4 = cloudflare ? CLOUDFLARE_V4 : ["0.0.0.0/0"];
  const httpV6 = cloudflare ? CLOUDFLARE_V6 : ["::/0"];
  return {
    name: "shop-firewall",
    description: "shop-firewall",
    serverIds: [INSTANCE_ID],
    rules: [
      { protocol: "tcp", ports: ["22"], ipv4: ["203.0.113.10/32"], ipv6: ["::1/128"] },
      { protocol: "tcp", ports: ["80"], ipv4: httpV4, ipv6: httpV6 },
      { protocol: "tcp", ports: ["443"], ipv4: httpV4, ipv6: httpV6 },
      { protocol: "udp", ports: ["443"], ipv4: httpV4, ipv6: httpV6 },
      { protocol: "icmp", ports: [], ipv4: ["0.0.0.0/0"], ipv6: ["::/0"] },
    ],
  };
}

describe("vultrFirewallApi", () => {
  it("collapses Cloudflare web rules to Vultr source='cloudflare' to stay under the 50-rule group limit", () => {
    const rules = buildVultrFirewallRules(sampleWanted(true));
    expect(rules.length).toBeLessThanOrEqual(50);
    // 1 SSH + 6 Cloudflare web (tcp/80, tcp/443, udp/443 x v4/v6) + 2 ICMP = 9 rules
    expect(rules).toHaveLength(9);
    const cfRules = rules.filter((r) => r.source === "cloudflare");
    expect(cfRules).toHaveLength(6);
  });

  it("syncs rules, detects zero drift when matched, reports extra rules, and removes groups cleanly", async () => {
    let nextRuleId = 1;
    let storedRules: VultrFirewallRule[] = [];
    let attachedGroupId = "";
    let groupExists = true;

    const fetchStub: FetchLike = async (input, init) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";

      if (method === "GET" && url.pathname === "/v2/firewalls") {
        return new Response(
          JSON.stringify({
            firewall_groups: groupExists
              ? [{ id: GROUP_ID, description: "shop-firewall", max_rule_count: 50 }]
              : [],
            meta: { links: { next: "" } },
          }),
        );
      }
      if (method === "GET" && url.pathname === `/v2/firewalls/${GROUP_ID}/rules`) {
        return new Response(
          JSON.stringify({ firewall_rules: storedRules, meta: { links: { next: "" } } }),
        );
      }
      if (method === "POST" && url.pathname === `/v2/firewalls/${GROUP_ID}/rules`) {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        const created: VultrFirewallRule = {
          id: nextRuleId++,
          ip_type: body.ip_type as "v4" | "v6",
          action: "accept",
          protocol: String(body.protocol),
          port: String(body.port ?? ""),
          subnet: String(body.subnet ?? ""),
          subnet_size: Number(body.subnet_size ?? 0),
          source: String(body.source ?? ""),
          notes: String(body.notes ?? ""),
        };
        storedRules.push(created);
        return new Response(JSON.stringify({ firewall_rule: created }), { status: 201 });
      }
      if (method === "DELETE" && url.pathname.startsWith(`/v2/firewalls/${GROUP_ID}/rules/`)) {
        const id = Number(url.pathname.split("/").pop());
        storedRules = storedRules.filter((r) => r.id !== id);
        return new Response(null, { status: 204 });
      }
      if (method === "DELETE" && url.pathname === `/v2/firewalls/${GROUP_ID}`) {
        groupExists = false;
        return new Response(null, { status: 204 });
      }
      if (method === "GET" && url.pathname === `/v2/instances/${INSTANCE_ID}`) {
        return new Response(
          JSON.stringify({
            instance: {
              id: INSTANCE_ID,
              label: "shop",
              status: "active",
              firewall_group_id: attachedGroupId,
            },
          }),
        );
      }
      if (method === "PATCH" && url.pathname === `/v2/instances/${INSTANCE_ID}`) {
        const body = JSON.parse(String(init?.body ?? "{}")) as { firewall_group_id?: string };
        attachedGroupId = body.firewall_group_id ?? "";
        return new Response(
          JSON.stringify({
            instance: {
              id: INSTANCE_ID,
              label: "shop",
              status: "active",
              firewall_group_id: attachedGroupId,
            },
          }),
        );
      }
      throw new Error(`Unexpected request: ${method} ${url.pathname}`);
    };

    const api = vultrFirewallApi(
      new VultrClient({
        apiKey: "SYNTHETICVULTRKEY0000000000000000005",
        fetch: fetchStub,
        sleep: async () => {},
      }),
    );

    const wanted = sampleWanted(true);
    const changes = await api.sync(wanted);
    expect(changes.length).toBeGreaterThan(0);
    expect(storedRules).toHaveLength(9);
    expect(attachedGroupId).toBe(GROUP_ID);
    expect(await api.differences(wanted)).toEqual([]);

    // Inject an unexpected open database rule and confirm drift reports it.
    storedRules.push({
      id: 999,
      ip_type: "v4",
      action: "accept",
      protocol: "tcp",
      port: "5432",
      subnet: "0.0.0.0",
      subnet_size: 0,
      source: "",
      notes: "",
    });
    const diffs = await api.differences(wanted);
    expect(diffs.some((d) => d.includes("TCP 5432"))).toBe(true);

    expect(await api.remove("shop-firewall")).toBe(true);
    expect(await api.remove("shop-firewall")).toBe(false);
  });
});
