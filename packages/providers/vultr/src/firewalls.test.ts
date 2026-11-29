import type { FetchLike, WantedFirewall } from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import { describe, expect, it } from "vitest";
import { VultrClient, type VultrFirewallRule } from "./client";
import { buildVultrFirewallRules, vultrFirewallApi } from "./firewalls";

const INSTANCE_ID = "11111111-2222-4333-8444-555555555555";
const GROUP_ID = "fw-group-001";

function wantedWithHttp(httpV4: string[], httpV6: string[]): WantedFirewall {
  return {
    name: "shop-firewall",
    description: "shop-firewall",
    serverIds: [INSTANCE_ID],
    rules: [
      { protocol: "tcp", ports: ["22"], ipv4: ["203.0.113.10/32"], ipv6: ["::1/128"] },
      { protocol: "tcp", ports: ["80"], ipv4: httpV4, ipv6: httpV6 },
      { protocol: "tcp", ports: ["443"], ipv4: httpV4, ipv6: httpV6 },
      { protocol: "icmp", ports: [], ipv4: ["0.0.0.0/0"], ipv6: ["::/0"] },
    ],
  };
}

describe("vultrFirewallApi", () => {
  it("preserves a custom edge CIDR list verbatim without substituting a provider source", () => {
    const customV4 = Array.from({ length: 8 }, (_, i) => `198.51.100.${i * 16}/28`);
    const customV6 = ["2001:db8:1::/48", "2001:db8:2::/48"];
    const rules = buildVultrFirewallRules(wantedWithHttp(customV4, customV6));

    // 1 SSH + 2 ports * (8 v4 + 2 v6) + 2 ICMP = 23 exact rules
    expect(rules).toHaveLength(23);
    expect(rules.every((r) => r.source === "")).toBe(true);
    const tcp443V4 = rules
      .filter((r) => r.protocol === "tcp" && r.port === "443" && r.ip_type === "v4")
      .map((r) => `${r.subnet}/${r.subnet_size}`);
    expect(tcp443V4).toEqual(customV4);
  });

  it("preserves a strict subset of CIDRs verbatim and reports drift on any source mismatch", async () => {
    const subsetV4 = ["198.51.100.0/24", "203.0.113.0/24"];
    const wanted = wantedWithHttp(subsetV4, ["::1/128"]);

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

    const changes = await api.sync(wanted);
    expect(changes.length).toBeGreaterThan(0);
    // 1 SSH + 2 ports * 2 v4 CIDRs + 2 ICMP = 7 exact rules, zero cloudflare substitutions
    expect(storedRules).toHaveLength(7);
    expect(storedRules.every((r) => r.source === "")).toBe(true);
    expect(attachedGroupId).toBe(GROUP_ID);
    expect(await api.differences(wanted)).toEqual([]);

    // Replacing an approved CIDR with Vultr's dynamic cloudflare source must be flagged as drift.
    storedRules.push({
      id: 999,
      ip_type: "v4",
      action: "accept",
      protocol: "tcp",
      port: "443",
      subnet: "0.0.0.0",
      subnet_size: 0,
      source: "cloudflare",
      notes: "",
    });
    const diffs = await api.differences(wanted);
    expect(diffs.some((d) => d.includes("cloudflare"))).toBe(true);

    expect(await api.remove("shop-firewall")).toBe(true);
    expect(await api.remove("shop-firewall")).toBe(false);
  });

  it("rejects a rule set exceeding the 50-rule quota before creating a group or writing any rules", async () => {
    // 26 documentation-only IPv4 CIDRs on TCP 80 and TCP 443 = 52 web rules + SSH + ICMP = 55 > 50.
    const docCidrs = Array.from({ length: 26 }, (_, i) => `198.51.100.${i}/32`);
    const oversized = wantedWithHttp(docCidrs, ["::1/128"]);

    const writes: string[] = [];
    const fetchStub: FetchLike = async (input, init) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      if (method !== "GET") {
        writes.push(`${method} ${url.pathname}`);
      }
      if (method === "GET" && url.pathname === "/v2/firewalls") {
        // Group does not exist yet — sync must NOT create it when rules exceed quota.
        return new Response(JSON.stringify({ firewall_groups: [], meta: { links: { next: "" } } }));
      }
      throw new Error(`Unexpected request: ${method} ${url.pathname}`);
    };

    const api = vultrFirewallApi(
      new VultrClient({
        apiKey: "SYNTHETICVULTRKEY0000000000000000006",
        fetch: fetchStub,
        sleep: async () => {},
      }),
    );

    const err = await api.sync(oversized).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(OpsCrewError);
    expect((err as OpsCrewError).code).toBe("INVALID_INPUT");
    expect((err as OpsCrewError).message).toContain("55 rules");
    expect((err as OpsCrewError).message).toContain("50 rules");
    expect((err as OpsCrewError).hint).toContain("approved addresses");
    expect((err as OpsCrewError).hint).not.toContain("httpAllowedFrom: any");
    expect(writes).toEqual([]);
  });
});
