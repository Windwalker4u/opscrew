// biome-ignore-all lint/suspicious/noTemplateCurlyInString: HCL interpolations, not JS templates.
import { describe, expect, it } from "vitest";
import {
  AWS_UNIT_RATES_USD,
  applyAwsOverrides,
  designAwsTarget,
  renderAwsDeployWorkflow,
  renderAwsHcl,
} from "./index";

/**
 * ECS on EC2 runs on capacity OpsCrew creates (#87): an Auto Scaling group of the instances the
 * design priced, attached to the cluster through a capacity provider, with bridge networking so
 * an account without a NAT Gateway works.
 */

const requirements = {
  region: "us-east" as const,
  expectedMonthlyUsers: "1k-10k" as const,
  uptime: "standard" as const,
  dataCriticality: "important" as const,
  budgetMonthly: { amount: 200, currency: "USD" as const },
};

/** AWS us-east-1 on-demand hourly prices (aws.amazon.com/ec2/pricing/on-demand). */
const EC2_HOURLY: Record<string, number> = { "t4g.medium": 0.0336, "t3.medium": 0.0416 };

function ec2Target(
  sets: string[] = [],
  preset: "balanced" | "production-ha" = "balanced",
  appKind: "fullstack" | "worker" = "fullstack",
) {
  const { target } = designAwsTarget({
    facts: { appKind, languages: ["python"], services: [], cronJobs: [] },
    requirements,
    preset,
    computeOverride: "ecs-ec2",
  });
  return applyAwsOverrides(target, sets).target;
}

function compute(target: ReturnType<typeof ec2Target>): string {
  return (
    renderAwsHcl({
      appName: "shop",
      environment: "prod",
      infraDir: "infra",
      target,
      github: { owner: "acme", repo: "shop", environmentName: "prod" },
      containerPort: 3000,
    }).find((f) => f.path === "infra/compute.tf")?.content ?? ""
  );
}

/** The text of one HCL block, from its header to the next top-level block. */
function block(hcl: string, header: string): string {
  const start = hcl.indexOf(header);
  expect(start, `${header} is rendered`).toBeGreaterThanOrEqual(0);
  const next = hcl.slice(start + header.length).search(/\n(resource|data|locals|output) /);
  return next < 0 ? hcl.slice(start) : hcl.slice(start, start + header.length + next);
}

/** The `name = value` of an attribute in an HCL block (first match). */
function attr(hcl: string, name: string): string | undefined {
  return new RegExp(`^\\s*${name}\\s*=\\s*(.+)$`, "m").exec(hcl)?.[1]?.trim();
}

describe("034 ECS on EC2 has the capacity the design priced (#87)", () => {
  it("launches the ECS-optimized Amazon Linux 2023 AMI for the instance type's architecture", () => {
    expect(attr(block(compute(ec2Target()), 'data "aws_ssm_parameter" "ecs_ami"'), "name")).toBe(
      '"/aws/service/ecs/optimized-ami/amazon-linux-2023/arm64/recommended/image_id"',
    );
    const x86 = compute(ec2Target(["compute.instanceType=t3.medium"]));
    expect(attr(block(x86, 'data "aws_ssm_parameter" "ecs_ami"'), "name")).toBe(
      '"/aws/service/ecs/optimized-ami/amazon-linux-2023/recommended/image_id"',
    );
  });

  it("a launch template: the priced type, the cluster in user data, IMDSv2 and an encrypted root volume", () => {
    const lt = block(compute(ec2Target()), 'resource "aws_launch_template" "ecs"');
    expect(attr(lt, "image_id")).toBe("data.aws_ssm_parameter.ecs_ami.value");
    expect(attr(lt, "instance_type")).toBe('"t4g.medium"');
    expect(lt).toContain('echo "ECS_CLUSTER=${aws_ecs_cluster.app.name}" >> /etc/ecs/ecs.config');
    expect(attr(lt, "http_tokens")).toBe('"required"');
    expect(attr(lt, "http_put_response_hop_limit")).toBe("1");
    expect(attr(lt, "arn")).toBe("aws_iam_instance_profile.ecs_instance.arn");
    expect(attr(lt, "device_name")).toBe('"/dev/xvda"');
    expect(attr(lt, "volume_size")).toBe("30");
    expect(attr(lt, "encrypted")).toBe("true");
    expect(attr(lt, "security_groups")).toBe("[aws_security_group.app.id]");
  });

  it("the instances' role has the AWS-managed ECS-for-EC2 policy and nothing else", () => {
    const hcl = compute(ec2Target());
    const role = block(hcl, 'resource "aws_iam_role" "ecs_instance"');
    expect(role).toContain('Principal = { Service = "ec2.amazonaws.com" }');
    const attachments = [...hcl.matchAll(/role\s+= aws_iam_role\.ecs_instance\.(\w+)/g)];
    // The attachment and the instance profile; no inline policy.
    expect(attachments.map((m) => m[1]).sort()).toEqual(["name", "name"]);
    expect(hcl).not.toMatch(/role\s+= aws_iam_role\.ecs_instance\.id/);
    expect(
      attr(block(hcl, 'resource "aws_iam_role_policy_attachment" "ecs_instance"'), "policy_arn"),
    ).toBe(
      '"arn:${local.partition}:iam::aws:policy/service-role/AmazonEC2ContainerServiceforEC2Role"',
    );
  });

  it("an Auto Scaling group of exactly the priced count, managed by an ECS capacity provider", () => {
    const hcl = compute(ec2Target());
    const asg = block(hcl, 'resource "aws_autoscaling_group" "ecs"');
    expect(attr(asg, "min_size")).toBe("2");
    expect(attr(asg, "max_size")).toBe("2");
    expect(attr(asg, "protect_from_scale_in")).toBe("true");
    expect(attr(asg, "vpc_zone_identifier")).toBe("local.public_subnet_ids");
    expect(asg).toContain('key                 = "AmazonECSManaged"');
    expect(attr(asg, "version")).toBe("aws_launch_template.ecs.latest_version");

    const cp = block(hcl, 'resource "aws_ecs_capacity_provider" "ec2"');
    expect(attr(cp, "auto_scaling_group_arn")).toBe("aws_autoscaling_group.ecs.arn");
    expect(attr(cp, "managed_termination_protection")).toBe('"ENABLED"');
    expect(attr(cp, "status")).toBe('"ENABLED"');

    const ccp = block(hcl, 'resource "aws_ecs_cluster_capacity_providers" "app"');
    expect(attr(ccp, "cluster_name")).toBe("aws_ecs_cluster.app.name");
    expect(attr(ccp, "capacity_providers")).toBe("[aws_ecs_capacity_provider.ec2.name]");
  });

  it("the service places tasks through the capacity provider, in bridge mode, with no awsvpc settings", () => {
    const hcl = compute(ec2Target());
    const service = block(hcl, 'resource "aws_ecs_service" "app"');
    expect(service).toContain("capacity_provider_strategy {");
    expect(attr(service, "capacity_provider")).toBe("aws_ecs_capacity_provider.ec2.name");
    expect(service).not.toContain("launch_type");
    expect(service).not.toContain("network_configuration");
    expect(service).not.toContain("assign_public_ip");
    expect(service).toContain("aws_ecs_cluster_capacity_providers.app");
    expect(attr(service, "desired_count")).toBe("2");

    const td = block(hcl, 'resource "aws_ecs_task_definition" "app"');
    expect(attr(td, "network_mode")).toBe('"bridge"');
    expect(attr(td, "requires_compatibilities")).toBe('["EC2"]');
    expect(attr(block(hcl, 'resource "aws_lb_target_group" "app"'), "target_type")).toBe(
      '"instance"',
    );
  });

  it("the instances take only the load balancer, on the ephemeral host ports, and no SSH", () => {
    const hcl = compute(ec2Target());
    const appSg = block(hcl, 'resource "aws_security_group" "app"');
    const ingress = appSg.split("ingress {").slice(1);
    expect(ingress).toHaveLength(1);
    expect(attr(ingress[0] ?? "", "from_port")).toBe("32768");
    expect(attr(ingress[0] ?? "", "to_port")).toBe("65535");
    expect(attr(ingress[0] ?? "", "security_groups")).toBe("[aws_security_group.alb.id]");
    expect(ingress[0]?.split("egress {")[0]).not.toContain("cidr_blocks");
    const albEgress = block(hcl, 'resource "aws_security_group" "alb"').split("egress {")[1] ?? "";
    expect(attr(albEgress, "from_port")).toBe("32768");
    expect(attr(albEgress, "to_port")).toBe("65535");
  });

  it("instances have a public IP in public subnets without NAT, and none in private subnets with NAT", () => {
    const lean = compute(ec2Target());
    expect(
      attr(block(lean, 'resource "aws_launch_template" "ecs"'), "associate_public_ip_address"),
    ).toBe("true");
    const ha = compute(ec2Target([], "production-ha"));
    expect(
      attr(block(ha, 'resource "aws_launch_template" "ecs"'), "associate_public_ip_address"),
    ).toBe("false");
    expect(attr(block(ha, 'resource "aws_autoscaling_group" "ecs"'), "vpc_zone_identifier")).toBe(
      "local.private_subnet_ids",
    );
  });

  it("a worker app gets the capacity but no load balancer and no ingress", () => {
    const hcl = compute(ec2Target([], "balanced", "worker"));
    expect(hcl).toContain('resource "aws_autoscaling_group" "ecs"');
    expect(hcl).not.toContain("aws_lb");
    expect(block(hcl, 'resource "aws_security_group" "app"')).not.toContain("ingress {");
  });

  it("Fargate keeps awsvpc, IP targets and its launch type", () => {
    const { target } = designAwsTarget({
      facts: { appKind: "fullstack", languages: ["python"], services: [], cronJobs: [] },
      requirements,
      preset: "balanced",
    });
    const hcl = compute(target);
    expect(attr(block(hcl, 'resource "aws_ecs_task_definition" "app"'), "network_mode")).toBe(
      '"awsvpc"',
    );
    expect(attr(block(hcl, 'resource "aws_lb_target_group" "app"'), "target_type")).toBe('"ip"');
    expect(attr(block(hcl, 'resource "aws_ecs_service" "app"'), "launch_type")).toBe('"FARGATE"');
    expect(hcl).not.toContain("aws_autoscaling_group");
  });
});

describe("034 ECS on EC2's price is the capacity the HCL renders (#87)", () => {
  for (const sets of [[], ["compute.instanceType=t3.medium", "compute.desiredCount=3"]]) {
    it(sets.length === 0 ? "the design's own sizing" : sets.join(", "), () => {
      const target = ec2Target(sets);
      const cfg = target.components.compute?.config ?? {};
      const type = String(cfg.instanceType);
      const count = Number(cfg.desiredCount);
      const hcl = compute(target);
      expect(attr(block(hcl, 'resource "aws_launch_template" "ecs"'), "instance_type")).toBe(
        `"${type}"`,
      );
      const asg = block(hcl, 'resource "aws_autoscaling_group" "ecs"');
      expect(attr(asg, "min_size")).toBe(String(count));
      expect(attr(asg, "max_size")).toBe(String(count));
      // Each instance: its hourly price, its 30 GiB gp3 root volume and its public IPv4 address.
      const perInstance =
        (EC2_HOURLY[type] ?? Number.NaN) * 730 +
        30 * AWS_UNIT_RATES_USD.gp3GbMonthly +
        AWS_UNIT_RATES_USD.publicIpv4Monthly;
      expect(target.components.compute?.monthlyCostUsd).toBeCloseTo(
        count * perInstance + AWS_UNIT_RATES_USD.albBaseMonthly,
        1,
      );
    });
  }
});

describe("034 the ECS on EC2 deploy registers a bridge-mode EC2 task definition (#87)", () => {
  it("as the HCL's", () => {
    const workflow = renderAwsDeployWorkflow({
      appName: "shop",
      environment: "prod",
      workflowPath: ".github/workflows/opscrew-deploy.yml",
      branch: "main",
      target: ec2Target(),
      containerPort: 3000,
    }).content;
    const line = workflow.match(/^\s+TASK_DEFINITION: (.+)$/m)?.[1] ?? '""';
    const td = JSON.parse(JSON.parse(line)) as Record<string, unknown>;
    expect(td.networkMode).toBe("bridge");
    expect(td.requiresCompatibilities).toEqual(["EC2"]);
    const [container] = td.containerDefinitions as Array<Record<string, unknown>>;
    // No host port: bridge mode gives each task a free one from the ephemeral range.
    expect(container?.portMappings).toEqual([{ containerPort: 3000, protocol: "tcp" }]);
  });
});
