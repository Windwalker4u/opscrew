import { DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { testContext, testPlan } from "../__fixtures__/plans";
import { renderBitbucketPipeline } from "./bitbucket-pipelines";
import { deploySecretNamesFor, renderWorkflowFiles } from "./index";

describe("Bitbucket Cloud Pipelines renderer (Feature 062)", () => {
  it("renders bitbucket-pipelines.yml with Bitbucket Packages (crg.apkg.io), deployment env, shell guards, and rollback", () => {
    const base = testPlan({ domain: "shop.example.com" });
    const plan = DeployPlanSchema.parse({
      ...base,
      cicd: {
        provider: "bitbucket-pipelines",
        registry: "bitbucket-packages",
        branch: "main",
      },
    });

    expect(plan.cicd.workflowPath).toBe("bitbucket-pipelines.yml");
    const [file] = renderWorkflowFiles(plan, testContext());
    expect(file.path).toBe("bitbucket-pipelines.yml");
    expect(file.content).toContain("crg.apkg.io/acme/shop");
    expect(file.content).toContain("BITBUCKET_PACKAGES_USERNAME");
    expect(file.content).toContain("BITBUCKET_PACKAGES_TOKEN");
    expect(file.content).toContain("deployment: production");
    expect(file.content).toContain("safe_word()");
    expect(file.content).toContain("image_digest()");
    expect(file.content).toContain("OPSCREW_ROLLBACK_TO");
    expect(file.content).toContain("trap remove_ssh_dir EXIT");
    expect(file.content).toContain("trap agent_logout EXIT");
    expect(file.content).not.toContain("OPSCREW_REGISTRY_USER");
    expect(deploySecretNamesFor(plan)).not.toContain("OPSCREW_REGISTRY_USER");
  });

  it("supports external registries (GHCR / Docker Hub / ACR) and self-hosted Linux Docker runners", () => {
    const base = testPlan({ domain: "shop.example.com" });
    const plan = DeployPlanSchema.parse({
      ...base,
      app: { ...base.app, name: `${base.app.name}-staging` },
      environment: {
        name: "staging",
        runner: "host",
        runnerHost: { name: "builder", arch: "amd64" },
      },
      cicd: {
        provider: "bitbucket-pipelines",
        registry: "ghcr",
        registryHost: "ghcr.io/acme",
        branch: "staging",
      },
    });

    const file = renderBitbucketPipeline(plan, testContext());
    expect(file.path).toBe("bitbucket-pipelines.yml");
    expect(file.content).toContain("ghcr.io/acme/shop");
    expect(file.content).toContain("OPSCREW_STAGING_REGISTRY_USER");
    expect(file.content).toContain("OPSCREW_STAGING_REGISTRY_TOKEN");
    expect(file.content).toContain("deployment: staging");
    expect(file.content).toContain("self.hosted");
    expect(file.content).toContain("linux");
    expect(deploySecretNamesFor(plan)).toContain("OPSCREW_REGISTRY_USER");
    expect(deploySecretNamesFor(plan)).toContain("OPSCREW_REGISTRY_TOKEN");
  });
});
