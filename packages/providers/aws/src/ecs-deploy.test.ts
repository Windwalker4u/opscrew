import { describe, expect, it } from "vitest";
import { applyAwsOverrides, designAwsTarget, renderAwsDeployWorkflow, renderAwsHcl } from "./index";

/**
 * The ECS deploy registers each release's task definition from one OpsCrew renders into the
 * workflow, the same as the HCL's: it can't read the HCL's back, since
 * `ecs:DescribeTaskDefinition` has no resource type and so can't be scoped to one app (#87).
 */

const requirements = {
  region: "us-east" as const,
  expectedMonthlyUsers: "1k-10k" as const,
  uptime: "standard" as const,
  dataCriticality: "important" as const,
  budgetMonthly: { amount: 200, currency: "USD" as const },
};

function target(
  preset: "balanced" | "production-ha",
  sets: string[] = [],
  appKind: "fullstack" | "worker" = "fullstack",
) {
  const designed = designAwsTarget({
    facts: { appKind, languages: ["python"], services: [], cronJobs: [] },
    requirements,
    preset,
  });
  return applyAwsOverrides(designed.target, sets).target;
}

function rendered(t: ReturnType<typeof target>) {
  const files = renderAwsHcl({
    appName: "shop",
    environment: "prod",
    infraDir: "infra",
    target: t,
    github: { owner: "acme", repo: "shop", environmentName: "prod" },
    containerPort: 3000,
  });
  const workflow = renderAwsDeployWorkflow({
    appName: "shop",
    environment: "prod",
    workflowPath: ".github/workflows/opscrew-deploy.yml",
    branch: "main",
    target: t,
    containerPort: 3000,
  }).content;
  const byPath = new Map(files.map((f) => [f.path, f.content]));
  return {
    compute: byPath.get("infra/compute.tf") ?? "",
    iam: byPath.get("infra/iam-oidc.tf") ?? "",
    workflow,
  };
}

/** The task definition JSON the workflow carries in its `TASK_DEFINITION` env value. */
function taskDefinition(workflow: string): Record<string, unknown> {
  const line = workflow.match(/^\s+TASK_DEFINITION: (.+)$/m)?.[1];
  expect(line).toBeDefined();
  return JSON.parse(JSON.parse(line ?? '""')) as Record<string, unknown>;
}

describe("034 ECS deploys register the rendered task definition (#87)", () => {
  it("never calls describe-task-definition, and the role isn't granted it", () => {
    for (const t of [target("balanced"), target("balanced", ["compute.service=ecs-ec2"])]) {
      const { workflow, iam } = rendered(t);
      expect(workflow).not.toContain("describe-task-definition");
      expect(iam).not.toContain("ecs:DescribeTaskDefinition");
      expect(iam).toMatch(
        /Action = \[\n\s+"ecs:DescribeServices",\n\s+"ecs:RegisterTaskDefinition",\n\s+"ecs:UpdateService"\n\s+\]/,
      );
    }
  });

  it("carries the HCL's task definition: family, size, CPU, port and logs", () => {
    const { workflow, compute } = rendered(target("balanced"));
    const td = taskDefinition(workflow);
    expect(td).toEqual({
      family: "opscrew-shop-prod",
      networkMode: "awsvpc",
      requiresCompatibilities: ["FARGATE"],
      cpu: "256",
      memory: "512",
      runtimePlatform: { cpuArchitecture: "ARM64", operatingSystemFamily: "LINUX" },
      containerDefinitions: [
        {
          name: "app",
          image: "",
          essential: true,
          portMappings: [{ containerPort: 3000, protocol: "tcp" }],
          logConfiguration: {
            logDriver: "awslogs",
            options: {
              "awslogs-group": "/opscrew/shop/prod/app",
              "awslogs-region": "us-east-1",
              "awslogs-stream-prefix": "app",
            },
          },
        },
      ],
    });
    // The same values the HCL's task definition holds.
    expect(compute).toContain('cpu                      = "256"');
    expect(compute).toContain('memory                   = "512"');
    expect(compute).toContain('requires_compatibilities = ["FARGATE"]');
    expect(compute).toContain('cpu_architecture        = "ARM64"');
    expect(compute).toContain("containerPort = 3000");
    expect(compute).toContain('"awslogs-stream-prefix" = "app"');
  });

  it("follows the design: production-ha's size, x86_64, ECS on EC2, and a worker with no port", () => {
    const ha = taskDefinition(rendered(target("production-ha")).workflow);
    expect([ha.cpu, ha.memory]).toEqual(["512", "1024"]);

    const x86 = taskDefinition(
      rendered(target("balanced", ["compute.architecture=x86_64"])).workflow,
    );
    expect(x86.runtimePlatform).toEqual({
      cpuArchitecture: "X86_64",
      operatingSystemFamily: "LINUX",
    });

    const ec2 = taskDefinition(rendered(target("balanced", ["compute.service=ecs-ec2"])).workflow);
    expect(ec2.requiresCompatibilities).toEqual(["EC2"]);

    const worker = taskDefinition(rendered(target("balanced", [], "worker")).workflow);
    const [container] = worker.containerDefinitions as Array<Record<string, unknown>>;
    expect(container).not.toHaveProperty("portMappings");
  });

  it("fills in the image and the execution role's ARN from the account it runs in", () => {
    const { workflow } = rendered(target("balanced"));
    expect(workflow).toContain(
      "IDENTITY=$(aws sts get-caller-identity --query '[Account,Arn]' --output text)",
    );
    expect(workflow).toContain('read -r ACCOUNT_ID CALLER_ARN <<< "$IDENTITY"');
    // A failed or empty lookup stops the job with a plain error, not later at register.
    expect(workflow).toContain('if [ -z "$ACCOUNT_ID" ] || [ -z "$CALLER_ARN" ]; then');
    expect(workflow).toContain('PARTITION=$(echo "$CALLER_ARN" | cut -d: -f2)');
    expect(workflow).toContain(
      `--arg exec "arn:$PARTITION:iam::$ACCOUNT_ID:role/$SERVICE_NAME-ecs-exec"`,
    );
    expect(workflow).toContain(
      `'.executionRoleArn = $exec | .containerDefinitions[0].image = $img' > task-definition.json`,
    );
    expect(workflow).toContain("--cli-input-json file://task-definition.json");
  });
});
