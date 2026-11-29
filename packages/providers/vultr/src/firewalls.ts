import type { FirewallApi, WantedFirewall, WantedFirewallRule } from "@opscrew/contracts";
import { OpsCrewError, plural } from "@opscrew/core";
import type {
  VultrClient,
  VultrFirewallGroup,
  VultrFirewallRule,
  VultrFirewallRuleInput,
} from "./client";
import { assertVultrId } from "./servers";

/** Vultr's hard maximum number of rules per firewall group (`max_rule_count`). */
export const VULTR_MAX_FIREWALL_RULES = 50;

/** Sentinel loopback CIDRs emitted by module HCL when an IP family has no allowed ranges. */
const SENTINEL_CIDRS = new Set(["127.0.0.1/32", "::1/128"]);

interface CanonicalRule {
  ip_type: "v4" | "v6";
  protocol: "tcp" | "udp" | "icmp";
  port: string;
  subnet: string;
  subnet_size: number;
  source: string;
}

function parseCidr(cidr: string): { subnet: string; subnet_size: number } {
  const slash = cidr.indexOf("/");
  if (slash === -1) {
    return { subnet: cidr, subnet_size: cidr.includes(":") ? 128 : 32 };
  }
  const subnet = cidr.slice(0, slash);
  const size = Number.parseInt(cidr.slice(slash + 1), 10);
  if (!Number.isInteger(size) || size < 0 || size > (subnet.includes(":") ? 128 : 32)) {
    throw new OpsCrewError("INVALID_INPUT", `Invalid CIDR in Vultr firewall rule: ${cidr}.`);
  }
  return { subnet, subnet_size: size };
}

function normalizePort(protocol: string, port: string): string {
  if (protocol === "icmp") return "";
  return port.replace("-", ":");
}

function ruleKey(rule: CanonicalRule): string {
  if (rule.source !== "") {
    return `${rule.ip_type}|${rule.protocol}|${rule.port}|source:${rule.source}`;
  }
  return `${rule.ip_type}|${rule.protocol}|${rule.port}|${rule.subnet}/${rule.subnet_size}`;
}

function ruleText(rule: CanonicalRule): string {
  const target =
    rule.protocol === "icmp"
      ? `ICMP (${rule.ip_type})`
      : `${rule.protocol.toUpperCase()} ${rule.port}`;
  const from =
    rule.source !== "" ? `${rule.source} (${rule.ip_type})` : `${rule.subnet}/${rule.subnet_size}`;
  return `${target} from ${from}`;
}

function expandWanted(rules: readonly WantedFirewallRule[]): CanonicalRule[] {
  const out: CanonicalRule[] = [];
  const seen = new Set<string>();
  const push = (r: CanonicalRule) => {
    const key = ruleKey(r);
    if (seen.has(key)) return;
    seen.add(key);
    out.push(r);
  };

  for (const rule of rules) {
    const ports = rule.protocol === "icmp" || rule.ports.length === 0 ? [""] : rule.ports;
    const v4 = rule.ipv4.filter((c) => !SENTINEL_CIDRS.has(c));
    const v6 = rule.ipv6.filter((c) => !SENTINEL_CIDRS.has(c));

    for (const rawPort of ports) {
      const port = normalizePort(rule.protocol, rawPort);
      for (const cidr of v4) {
        const { subnet, subnet_size } = parseCidr(cidr);
        push({ ip_type: "v4", protocol: rule.protocol, port, subnet, subnet_size, source: "" });
      }
      for (const cidr of v6) {
        const { subnet, subnet_size } = parseCidr(cidr);
        push({ ip_type: "v6", protocol: rule.protocol, port, subnet, subnet_size, source: "" });
      }
    }
  }
  return out;
}

/**
 * Expands `wanted.rules` into the exact Vultr firewall rules approved in the plan. Never rewrites
 * or substitutes approved CIDRs with a dynamic provider source: if the exact rule count exceeds
 * Vultr's per-group quota (`maxRules`, default 50), throws `INVALID_INPUT` before any write occurs.
 */
export function buildVultrFirewallRules(
  wanted: WantedFirewall,
  maxRules = VULTR_MAX_FIREWALL_RULES,
): CanonicalRule[] {
  const direct = expandWanted(wanted.rules);
  if (direct.length <= maxRules) return direct;

  throw new OpsCrewError(
    "INVALID_INPUT",
    `Vultr firewall "${wanted.name}" needs ${direct.length} rules to preserve the exact sources approved in the plan, which exceeds Vultr's limit of ${maxRules} rules per firewall group.`,
    {
      hint: "Keep your origin restricted by combining CIDRs only where they cover exactly the same approved addresses and fit within the group quota, or by choosing a provider whose firewall can hold the entire original allowlist.",
    },
  );
}

function toCanonical(rule: VultrFirewallRule): CanonicalRule {
  const protocol = (
    rule.protocol === "tcp" || rule.protocol === "udp" || rule.protocol === "icmp"
      ? rule.protocol
      : "tcp"
  ) as CanonicalRule["protocol"];
  return {
    ip_type: rule.ip_type,
    protocol,
    port: normalizePort(protocol, rule.port),
    subnet: rule.subnet,
    subnet_size: rule.subnet_size,
    source: rule.source,
  };
}

function toRuleInput(rule: CanonicalRule): VultrFirewallRuleInput {
  return {
    ip_type: rule.ip_type,
    protocol: rule.protocol,
    subnet: rule.subnet,
    subnet_size: rule.subnet_size,
    ...(rule.protocol === "icmp" ? {} : { port: rule.port }),
    ...(rule.source !== "" ? { source: rule.source } : {}),
    notes: "Managed by OpsCrew",
  };
}

/**
 * Vultr Cloud Firewall adapter (ADR 0029, D8): locates the Terraform-created firewall group by its
 * exact description (`wanted.name`), validates the approved rules against the group's quota before
 * making any API writes, reconciles the exact inbound CIDR rules against Vultr API v2, verifies
 * server attachment, reports drift, and cleans up removed groups on teardown.
 */
export function vultrFirewallApi(client: VultrClient): FirewallApi {
  async function findGroup(name: string): Promise<VultrFirewallGroup | undefined> {
    const groups = (await client.listFirewallGroups()).filter((g) => g.description === name);
    if (groups.length > 1) {
      throw new OpsCrewError(
        "PROVIDER_ERROR",
        `Vultr has ${groups.length} firewall groups named "${name}".`,
        {
          hint: "Delete or rename the duplicate firewall groups in the Vultr control panel, then try again.",
        },
      );
    }
    return groups[0];
  }

  return {
    async sync(wanted: WantedFirewall): Promise<string[]> {
      for (const serverId of wanted.serverIds) assertVultrId(serverId, "instance");
      const label = `Vultr firewall ${wanted.name}`;
      const changes: string[] = [];

      // Validate exact rule count before creating a firewall group or changing any rules.
      let group = await findGroup(wanted.name);
      const maxRules = group?.max_rule_count ?? VULTR_MAX_FIREWALL_RULES;
      const wantRules = buildVultrFirewallRules(wanted, maxRules);

      if (group === undefined) {
        group = await client.createFirewallGroup(wanted.name);
        changes.push(`Created ${label}.`);
      }

      const existing = await client.listFirewallRules(group.id);

      const wantByKey = new Map(wantRules.map((r) => [ruleKey(r), r]));
      const haveByKey = new Map(existing.map((r) => [ruleKey(toCanonical(r)), r]));

      const toRemove = existing.filter((r) => !wantByKey.has(ruleKey(toCanonical(r))));
      const toAdd = wantRules.filter((r) => !haveByKey.has(ruleKey(r)));

      // Remove stale rules before adding new ones so transient rule counts stay <= maxRules.
      for (const rule of toRemove) {
        await client.deleteFirewallRule(group.id, rule.id);
        changes.push(`Removed rule ${ruleText(toCanonical(rule))} from ${label}.`);
      }
      for (const rule of toAdd) {
        await client.createFirewallRule(group.id, toRuleInput(rule));
        changes.push(`Added rule ${ruleText(rule)} to ${label}.`);
      }

      for (const serverId of wanted.serverIds) {
        const instance = await client.getInstance(serverId);
        if (instance.firewall_group_id !== group.id) {
          await client.updateInstance(serverId, { firewall_group_id: group.id });
          changes.push(`Attached instance ${serverId} to ${label}.`);
        }
      }

      return changes;
    },

    async differences(wanted: WantedFirewall): Promise<string[]> {
      const group = await findGroup(wanted.name);
      if (group === undefined) return [`Vultr has no firewall group named ${wanted.name}.`];
      const label = `Vultr firewall ${wanted.name}`;
      const maxRules = group.max_rule_count ?? VULTR_MAX_FIREWALL_RULES;
      const wantRules = buildVultrFirewallRules(wanted, maxRules);
      const existing = await client.listFirewallRules(group.id);

      const wantKeys = new Set(wantRules.map(ruleKey));
      const haveKeys = new Set(existing.map((r) => ruleKey(toCanonical(r))));

      const diffs: string[] = [];
      for (const rule of wantRules) {
        if (!haveKeys.has(ruleKey(rule))) {
          diffs.push(`${label} lacks the rule ${ruleText(rule)}.`);
        }
      }
      for (const rule of existing) {
        const canonical = toCanonical(rule);
        if (!wantKeys.has(ruleKey(canonical))) {
          diffs.push(`${label} has an unexpected rule: ${ruleText(canonical)}.`);
        }
      }
      for (const serverId of wanted.serverIds) {
        const instance = await client.getInstance(serverId);
        if (instance.firewall_group_id !== group.id) {
          diffs.push(`${label} does not protect instance ${serverId}.`);
        }
      }
      return diffs;
    },

    async remove(name: string): Promise<boolean> {
      const group = await findGroup(name);
      if (group === undefined) return false;
      const rules = await client.listFirewallRules(group.id);
      if (rules.length > 0) {
        for (const rule of rules) {
          await client.deleteFirewallRule(group.id, rule.id);
        }
      }
      await client.deleteFirewallGroup(group.id);
      return true;
    },
  };
}

/** Formats a summary of rules for tests or logs. */
export function describeVultrFirewallCount(count: number): string {
  return plural(count, "rule");
}
