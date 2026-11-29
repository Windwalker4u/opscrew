import type { PlannedResourceJson } from "@opscrew/contracts";
import { describe, expect, it } from "vitest";
import { definition } from "./definition";

describe("vultr provider definition", () => {
  it("exposes contract v1 metadata, vendored module files, and SecOps rules/attachment/backup checks", () => {
    expect(definition.contractVersion).toBe(1);
    expect(definition.id).toBe("vultr");
    expect(definition.offering.currency).toBe("USD");
    expect(definition.offering.defaultImage).toBe("2284");
    expect(definition.terraform.connectorFirewall).toBe(true);
    expect(definition.terraform.firewallResourceType).toBe("terraform_data.firewall");
    expect(definition.terraform.module.files["main.tf"]).toContain('resource "vultr_instance"');
    expect(definition.terraform.module.files["cloud-init.yaml.tftpl"]).toBeUndefined();

    const firewall: PlannedResourceJson = {
      address: "module.server.terraform_data.firewall",
      type: "terraform_data",
      name: "firewall",
      values: {
        input: {
          name: "shop-firewall",
          description: "shop-firewall",
          server_ids: ["11111111-2222-4333-8444-555555555555"],
          rules: [
            { protocol: "tcp", ports: ["22"], ipv4: ["203.0.113.10/32"], ipv6: ["::1/128"] },
            { protocol: "tcp", ports: ["80", "443"], ipv4: ["0.0.0.0/0"], ipv6: ["::/0"] },
          ],
        },
      },
      unknown: {},
    };
    const server: PlannedResourceJson = {
      address: "module.server.vultr_instance.this",
      type: "vultr_instance",
      name: "this",
      values: {
        id: "11111111-2222-4333-8444-555555555555",
        backups: "enabled",
        ssh_key_ids: ["key-1"],
      },
      unknown: {},
    };

    const rules = definition.texts.secops.rules(firewall);
    expect(rules).toHaveLength(3);
    expect(rules[0]).toMatchObject({
      direction: "in",
      protocol: "tcp",
      port: "22",
      source_ips: ["203.0.113.10/32"],
    });
    expect(definition.texts.secops.attached(server, [firewall], {})).toBe(true);
    expect(definition.texts.secops.sshKeyAttribute).toBe("ssh_key_ids");
    expect(definition.texts.secops.backups?.(server, [server])).toBe(true);
    expect(
      definition.texts.secops.backups?.(
        { ...server, values: { ...server.values, backups: "disabled" } },
        [server],
      ),
    ).toBe(false);
  });
});
