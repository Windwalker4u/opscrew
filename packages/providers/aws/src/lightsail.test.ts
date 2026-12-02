import { describe, expect, it } from "vitest";
import { applyAwsOverrides, designAwsTarget, renderAwsDeployWorkflow, renderAwsHcl } from "./index";

/**
 * A Lightsail deploy serves the app (#87): each deployment opens the app's port and names it as
 * the service's public endpoint, with a health check on the app's health route. The HCL records
 * the port and route on the container service; the workflow reads them at deploy time.
 */

const requirements = {
  region: "us-east" as const,
  expectedMonthlyUsers: "1k-10k" as const,
  uptime: "standard" as const,
  dataCriticality: "important" as const,
  budgetMonthly: { amount: 200, currency: "USD" as const },
};

function lightsailTarget() {
  const designed = designAwsTarget({
    facts: { appKind: "fullstack", languages: ["typescript"], services: [], cronJobs: [] },
    requirements,
    preset: "lean",
  });
  return applyAwsOverrides(designed.target, ["compute.service=lightsail-containers"]).target;
}

function hcl(extra: { containerPort?: number; healthPath?: string } = {}): Map<string, string> {
  const files = renderAwsHcl({
    appName: "shop",
    environment: "prod",
    infraDir: "infra",
    target: lightsailTarget(),
    github: { owner: "acme", repo: "shop", environmentName: "prod" },
    ...extra,
  });
  return new Map(files.map((f) => [f.path, f.content]));
}

function deployStep(): string {
  const content = renderAwsDeployWorkflow({
    appName: "shop",
    environment: "prod",
    workflowPath: ".github/workflows/opscrew-deploy.yml",
    branch: "main",
    target: lightsailTarget(),
  }).content;
  return content.slice(content.indexOf("- name: Push image to Lightsail"));
}

describe("034 Lightsail deploys serve the app (#87)", () => {
  it("records the app's port and health route on the container service", () => {
    const compute = hcl({ containerPort: 3000 }).get("infra/compute.tf") ?? "";
    expect(compute).toMatch(
      /resource "aws_lightsail_container_service" "app" \{[\s\S]*tags = \{\n\s+"opscrew-app-port"\s+= "3000"\n\s+"opscrew-health-path" = "\/health"\n\s+\}/,
    );
  });

  it("uses the plan's health route when it reaches the provider", () => {
    const compute = hcl({ containerPort: 8080, healthPath: "/up" }).get("infra/compute.tf") ?? "";
    expect(compute).toContain('"opscrew-app-port"    = "8080"');
    expect(compute).toContain('"opscrew-health-path" = "/up"');
  });

  it("refuses a health route Lightsail can't hold as a tag, in plain words", () => {
    expect(() => hcl({ healthPath: "/health?full=1" })).toThrow(/health route/);
  });

  it("creates no deployment in HCL, so a later apply never replaces the deployed image", () => {
    const compute = hcl().get("infra/compute.tf") ?? "";
    expect(compute).not.toContain("aws_lightsail_container_service_deployment_version");
  });

  it("lets the deploy role read the deployments it waits on", () => {
    const iam = hcl().get("infra/iam-oidc.tf") ?? "";
    expect(iam).toContain('"lightsail:GetContainerServiceDeployments"');
  });

  it("deploys the image with the app's port open and a public endpoint health-checked on its route", () => {
    const step = deployStep();
    expect(step).toContain(
      `aws lightsail get-container-services --service-name "$SERVICE_NAME" --query 'containerServices[0].tags' --output json > tags.json`,
    );
    expect(step).toContain(
      `APP_PORT=$(jq -r '.[] | select(.key == "opscrew-app-port") | .value' tags.json)`,
    );
    expect(step).toContain(
      `HEALTH_PATH=$(jq -r '.[] | select(.key == "opscrew-health-path") | .value' tags.json)`,
    );
    expect(step).toContain(
      `jq -n --arg img "$LIGHTSAIL_IMG" --arg port "$APP_PORT" '{app: {image: $img, ports: {($port): "HTTP"}}}' > containers.json`,
    );
    expect(step).toContain(
      `jq -n --arg port "$APP_PORT" --arg path "$HEALTH_PATH" '{containerName: "app", containerPort: ($port | tonumber), healthCheck: {path: $path, successCodes: "200-399"}}' > public-endpoint.json`,
    );
    expect(step).toContain("--containers file://containers.json");
    expect(step).toContain("--public-endpoint file://public-endpoint.json");
  });

  it("stops before deploying when the service doesn't record the port", () => {
    const step = deployStep();
    const check = step.indexOf('if [ -z "$APP_PORT" ] || [ -z "$HEALTH_PATH" ]; then');
    expect(check).toBeGreaterThan(-1);
    expect(check).toBeLessThan(step.indexOf("create-container-service-deployment"));
  });

  it("waits for the new deployment and fails the job when its health check fails", () => {
    const step = deployStep();
    expect(step).toContain("--query 'containerService.nextDeployment.version' --output text)");
    expect(step).toContain(
      `jq -r --argjson v "$VERSION" '.deployments[] | select(.version == $v) | .state'`,
    );
    expect(step).toMatch(/ACTIVE\)[\s\S]*exit 0/);
    expect(step).toMatch(/FAILED\)[\s\S]*::error::[\s\S]*exit 1/);
  });
});
