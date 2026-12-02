import { describe, expect, it } from "vitest";
import { applyAwsOverrides, designAwsTarget, renderAwsDeployWorkflow, renderAwsHcl } from "./index";

/**
 * Before the first deploy, the ECS service runs a placeholder that answers the load balancer's
 * health check on the app's port and health route (#87), so the service is healthy from the first
 * apply. The deploy registers the app's image without the placeholder's command.
 */

const requirements = {
  region: "us-east" as const,
  expectedMonthlyUsers: "1k-10k" as const,
  uptime: "standard" as const,
  dataCriticality: "important" as const,
  budgetMonthly: { amount: 200, currency: "USD" as const },
};

function target(sets: string[] = [], appKind: "fullstack" | "worker" = "fullstack") {
  const { target: t } = designAwsTarget({
    facts: { appKind, languages: ["python"], services: [], cronJobs: [] },
    requirements,
    preset: "balanced",
  });
  return applyAwsOverrides(t, sets).target;
}

function rendered(t: ReturnType<typeof target>, healthPath?: string) {
  const files = new Map(
    renderAwsHcl({
      appName: "shop",
      environment: "prod",
      infraDir: "infra",
      target: t,
      github: { owner: "acme", repo: "shop", environmentName: "prod" },
      containerPort: 3000,
      ...(healthPath === undefined ? {} : { healthPath }),
    }).map((f) => [f.path, f.content]),
  );
  return {
    variables: files.get("infra/variables.tf") ?? "",
    compute: files.get("infra/compute.tf") ?? "",
  };
}

/** The placeholder container's `command` list, as rendered. */
function command(compute: string): string[] {
  const m = /command = \[\n([\s\S]*?)\n\s+\]/.exec(compute);
  return [...(m?.[1] ?? "").matchAll(/^\s+"((?:[^"\\]|\\.)*)",?$/gm)].map((x) =>
    JSON.parse(`"${x[1] ?? ""}"`),
  );
}

describe("034 the ECS placeholder answers on the app's port and health route (#87)", () => {
  for (const [name, sets] of [
    ["ecs-fargate", []],
    ["ecs-ec2", ["compute.service=ecs-ec2"]],
  ] as const) {
    it(`${name}: busybox httpd on 3000, with a file at the health route`, () => {
      const { variables, compute } = rendered(target([...sets]), "/api/healthz");
      expect(variables).toContain('default     = "public.ecr.aws/docker/library/busybox:1.37"');
      expect(command(compute)).toEqual([
        "sh",
        "-c",
        "mkdir -p '/www/api' && echo ok > '/www/api/healthz' && exec httpd -f -p 3000 -h /www",
      ]);
    });
  }

  it("the default health route, and a route ending in / (its index.html)", () => {
    expect(command(rendered(target()).compute)[2]).toBe(
      "mkdir -p '/www' && echo ok > '/www/health' && exec httpd -f -p 3000 -h /www",
    );
    expect(command(rendered(target(), "/").compute)[2]).toBe(
      "mkdir -p '/www' && echo ok > '/www/index.html' && exec httpd -f -p 3000 -h /www",
    );
    // httpd serves the path without its query string.
    expect(command(rendered(target(), "/up?full=1").compute)[2]).toBe(
      "mkdir -p '/www' && echo ok > '/www/up' && exec httpd -f -p 3000 -h /www",
    );
  });

  it("quotes the route for the shell", () => {
    expect(command(rendered(target(), "/it's").compute)[2]).toBe(
      "mkdir -p '/www' && echo ok > '/www/it'\\''s' && exec httpd -f -p 3000 -h /www",
    );
  });

  it("a worker's placeholder serves nothing and stays up", () => {
    expect(command(rendered(target([], "worker")).compute)).toEqual([
      "sh",
      "-c",
      "exec sleep 2147483647",
    ]);
  });

  it("the deploy registers the app's image with its own command", () => {
    for (const sets of [[], ["compute.service=ecs-ec2"]]) {
      const workflow = renderAwsDeployWorkflow({
        appName: "shop",
        environment: "prod",
        workflowPath: ".github/workflows/opscrew-deploy.yml",
        branch: "main",
        target: target(sets),
        containerPort: 3000,
      }).content;
      const line = workflow.match(/^\s+TASK_DEFINITION: (.+)$/m)?.[1] ?? '""';
      const td = JSON.parse(JSON.parse(line)) as { containerDefinitions: object[] };
      expect(td.containerDefinitions[0]).not.toHaveProperty("command");
    }
  });
});
