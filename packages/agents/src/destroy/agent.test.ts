/**
 * Destroy and OpsCrew's agent for the dashboard (FR-4019): the environment's agent token goes
 * with its other deploy secrets, where GitHub has it (a repository secret, or in a GitHub
 * environment), and the dashboard's `OPSCREW_AGENT_URL` stays; an own server's teardown with the
 * data kept leaves no agent container and no `agent.env`.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { HostFactsSchema } from "@opscrew/connector-ssh-host";
import { findExecutable, OpsCrewError, tfstateFile } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { deploySecretName } from "@opscrew/iac-templates";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { ownProject, provisionOwn } from "../drift/__fixtures__/own-project";
import { deploySecretNames } from "../provision/secrets";
import { ensureStatePassphrase } from "../shared";
import {
  createProject,
  createTestPhaseDeps,
  FakeDestroyGitHub,
  FakeServers,
  fakeCloudflare,
  firstAppLook,
  HOST_KEY,
  portainerPlan,
  previewTestPlan,
  projectRunner,
  ScriptedApprovalHandler,
  ScriptedDestroyEngine,
  SERVER_IPV4,
  testPlan,
} from "../testing";
import { removeDeploySecrets } from "./common";
import { runDestroy } from "./run";
import type { DestroyServices } from "./types";

const URL_VARIABLE = "OPSCREW_AGENT_URL";

/**
 * A deployed Hetzner app's prod, its deploy secrets stored (in `environment` when its secrets live
 * in a GitHub environment the user made, else in the repository), ready for `opscrew destroy`.
 */
async function deployed(environment?: "production") {
  const base = testPlan({ deployed: true, userSecret: false, postgres: false });
  const plan: DeployPlan = DeployPlanSchema.parse({
    ...base,
    // Without a secrets setting, the deploy job runs in `production` with repository secrets.
    ...(environment === undefined ? {} : { environment: { secrets: "environment" } }),
    deployment: { ...base.deployment, lastPlanHash: "a".repeat(64) },
  });
  const project = await createProject(plan);
  const github = new FakeDestroyGitHub();
  for (const name of deploySecretNames(plan)) {
    if (
      environment === undefined ||
      name.endsWith("_BUILD_ENV") ||
      name.endsWith("_BUILD_SECRETS")
    ) {
      github.secrets.set(name, "stored");
    } else {
      const secrets = github.environments.get(environment) ?? new Map<string, string>();
      secrets.set(name, "stored");
      github.environments.set(environment, secrets);
    }
  }
  // The dashboard's repository variable, for every app.
  github.variables.set(URL_VARIABLE, "wss://app.example.com/agent");
  const handler = new ScriptedApprovalHandler(() => true);
  const deps = await createTestPhaseDeps({
    root: project.root,
    env: {
      ...process.env,
      OPSCREW_HOME: join(project.root, ".home-opscrew"),
      HCLOUD_TOKEN: fakeSecret("hcloud-token"),
      CLOUDFLARE_API_TOKEN: undefined,
      GITHUB_TOKEN: undefined,
      GH_TOKEN: undefined,
    },
    runner: projectRunner(),
    approvalHandler: handler,
  });
  await mkdir(dirname(deps.paths.files.deploySecrets), { recursive: true });
  await writeFile(
    deps.paths.files.deploySecrets,
    `${JSON.stringify({
      host: SERVER_IPV4,
      repo: "acme/shop",
      names: deploySecretNames(plan),
      ...(environment !== undefined ? { environment } : {}),
    })}\n`,
  );
  await ensureStatePassphrase(deps.paths);
  await mkdir(dirname(tfstateFile(deps.paths)), { recursive: true });
  await writeFile(tfstateFile(deps.paths), '{"version":4,"resources":[]}\n');
  await mkdir(join(project.root, plan.infra.dir), { recursive: true });
  await mkdir(dirname(deps.paths.files.knownHosts), { recursive: true });
  await writeFile(deps.paths.files.knownHosts, `${SERVER_IPV4} ${HOST_KEY}\n`);
  const services: DestroyServices = {
    otherApps: await firstAppLook(deps.paths),
    engine: async () => new ScriptedDestroyEngine(),
    provider: { configured: true, verify: async () => ({ ok: true, message: "ok" }) },
    servers: new FakeServers(),
    cloudflare: fakeCloudflare(),
    github,
    sleep: async () => undefined,
  };
  return { deps, handler, github, services, plan };
}

/** The approval that lists the deploy secrets destroy deletes. */
function secretsApproval(s: Awaited<ReturnType<typeof deployed>>): string {
  return s.handler.requests.find((request) => request.kind === "github-secrets")?.details ?? "";
}

describe.skipIf(!findExecutable("git"))("destroy and OpsCrew's agent's token", () => {
  it("deletes the token as a repository secret with the deploy secrets, and keeps the URL", async () => {
    const s = await deployed();
    const token = fakeSecret("github-token");
    s.github.secrets.set("OPSCREW_AGENT_TOKEN", token);

    const result = await runDestroy(s.deps, { services: s.services, snapshot: false });

    expect(s.github.secrets.has("OPSCREW_AGENT_TOKEN")).toBe(false);
    expect(result.secretsRemoved).toContain("OPSCREW_AGENT_TOKEN");
    expect(secretsApproval(s)).toContain("  OPSCREW_AGENT_TOKEN");
    expect(s.github.variables.get(URL_VARIABLE)).toBe("wss://app.example.com/agent");
    const everything = `${s.deps.reporter.text()}\n${JSON.stringify(s.deps.audit.entries)}\n${JSON.stringify(s.handler.requests)}`;
    expect(everything).not.toContain(token);
  });

  it("deletes the token from the deploy job's GitHub environment, which stays the user's", async () => {
    const s = await deployed("production");
    const token = fakeSecret("github-token");
    s.github.environments.get("production")?.set("OPSCREW_AGENT_TOKEN", token);

    const result = await runDestroy(s.deps, { services: s.services, snapshot: false });

    expect(s.github.environments.get("production")?.has("OPSCREW_AGENT_TOKEN")).toBe(false);
    expect(s.github.environments.has("production")).toBe(true);
    expect(result.secretsRemoved).toContain("OPSCREW_AGENT_TOKEN");
    expect(secretsApproval(s)).toMatch(
      /Secrets to delete from the GitHub environment production, which stays as you set it up \(names only\):\n( {2}OPSCREW_\w+\n)* {2}OPSCREW_AGENT_TOKEN\n/,
    );
    expect(s.deps.audit.entries.map((entry) => entry.action)).toContain(
      "delete secret OPSCREW_AGENT_TOKEN in the environment production",
    );
    expect(s.github.variables.get(URL_VARIABLE)).toBe("wss://app.example.com/agent");
  });

  it("deletes the token from production when the deploy secrets are repository secrets", async () => {
    const s = await deployed();
    const secrets = new Map([["OPSCREW_AGENT_TOKEN", fakeSecret("github-token")]]);
    s.github.environments.set("production", secrets);

    const result = await runDestroy(s.deps, { services: s.services, snapshot: false });

    expect(secrets.has("OPSCREW_AGENT_TOKEN")).toBe(false);
    expect(result.secretsRemoved).toContain("OPSCREW_AGENT_TOKEN");
    expect(secretsApproval(s)).toContain(
      "Secrets to delete from the GitHub environment production, which stays as you set it up (names only):\n  OPSCREW_AGENT_TOKEN",
    );
  });

  it("goes on, naming the token to delete, when GitHub refuses to say whether it's there", async () => {
    const s = await deployed();
    s.github.environmentSecretExists = async () => {
      throw new OpsCrewError(
        "CREDENTIALS_INVALID",
        "GitHub refused the read (Environments: Read).",
      );
    };
    const result = await runDestroy(s.deps, { services: s.services, snapshot: false });
    expect(result.secretsRemoved).toContain("OPSCREW_APP_ENV");
    expect(s.deps.reporter.text()).toContain(
      "OpsCrew could not check whether GitHub holds the dashboard's token for OpsCrew's agent (OPSCREW_AGENT_TOKEN), so it did not delete it: GitHub refused the read (Environments: Read).",
    );
  });

  it("asks nothing more without the token", async () => {
    const s = await deployed();
    const result = await runDestroy(s.deps, { services: s.services, snapshot: false });
    expect(result.secretsRemoved).not.toContain("OPSCREW_AGENT_TOKEN");
    expect(secretsApproval(s)).not.toContain("AGENT");
  });
});

describe("the agent's token where the agent never ran", () => {
  it.each([
    ["the user's Portainer", portainerPlan()],
    ["a preview environment", previewTestPlan()],
  ])("deletes a token the dashboard stored for %s with the deploy secrets", async (_l, plan) => {
    const handler = new ScriptedApprovalHandler(() => true);
    const deps = await createTestPhaseDeps({ approvalHandler: handler });
    const github = new FakeDestroyGitHub();
    const name = deploySecretName(plan, "OPSCREW_AGENT_TOKEN");
    github.secrets.set(name, fakeSecret("github-token"));
    const removed = await removeDeploySecrets(
      deps,
      { api: github, owner: "acme", repo: "shop" },
      { plan, done: "The app is deleted.", reach: "the app" },
    );
    expect(removed).toContain(name);
    expect(github.secrets.has(name)).toBe(false);
  });
});

describe.skipIf(!findExecutable("git"))("an own server's teardown with OpsCrew's agent", () => {
  it("keeps the data and leaves no agent container and no agent.env", async () => {
    const s = await ownProject();
    await provisionOwn(s);
    const facts = structuredClone(s.host.facts);
    facts.containers = [
      { name: "shop-app-1", project: "shop", ports: "", running: true },
      { name: "shop-opscrew-agent-1", project: "shop", ports: "", running: true },
      { name: "shop-opscrew-agent-proxy-1", project: "shop", ports: "", running: true },
    ];
    facts.volumeProjects = ["shop"];
    facts.runtimeFiles = [
      ...facts.runtimeFiles,
      {
        app: "shop",
        name: "agent.env",
        kind: "file",
        owner: "deploy",
        group: "deploy",
        mode: "600",
        sha256: null,
      },
    ];
    s.host.facts = HostFactsSchema.parse(facts);
    s.github.secrets.set("OPSCREW_AGENT_TOKEN", fakeSecret("github-token"));

    const result = await runDestroy(s.deps, {
      services: {
        engine: s.services.engine,
        github: s.github,
        cloudflare: { verifyToken: async () => ({ ok: true, message: "ok" }) },
        ...(s.services.sharedCloudflare ? { sharedCloudflare: s.services.sharedCloudflare } : {}),
        ...(s.services.own !== undefined ? { own: s.services.own } : {}),
      },
    });

    const teardown = s.host.applies.at(-1)?.plan;
    expect(teardown?.purpose).toBe("teardown");
    expect(teardown?.deleteData).toBe(false);
    expect(s.host.facts.containers.filter((c) => c.name.includes("opscrew-agent"))).toEqual([]);
    expect(s.host.facts.runtimeFiles.filter((f) => f.name === "agent.env")).toEqual([]);
    // The data stays; the token goes with the deploy secrets.
    expect(s.host.facts.volumeProjects).toEqual(["shop"]);
    expect(result.secretsRemoved).toContain("OPSCREW_AGENT_TOKEN");
  });
});
