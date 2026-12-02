import { readFile } from "node:fs/promises";
import { testPlan } from "@opscrew/agents/testing";
import { verifyBcryptHash } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { readArtifact } from "@opscrew/plan-schema";
import { afterEach, describe, expect, it } from "vitest";
import { inEnvironment, planFile, withEnvironments } from "../ui/__fixtures__/environments";
import { projectContext, run, ScriptedPrompts, type TempProject } from "../ui/__fixtures__/harness";

describe("opscrew env set protection flags (055)", () => {
  const projects: TempProject[] = [];

  async function makeProject() {
    const prod = testPlan({ deployed: true, domain: "example.com" });
    const project = await withEnvironments({ staging: inEnvironment(prod, "staging") }, prod);
    projects.push(project);
    return project;
  }

  afterEach(async () => {
    for (const project of projects.splice(0)) {
      await project.cleanup();
    }
  });

  it("hashes HTTP Basic Auth password locally with bcrypt, never writes plaintext, and warns about callbacks", async () => {
    const project = await makeProject();
    const secretPassword = fakeSecret("generic-password", "env-basic-auth");
    const prompts = new ScriptedPrompts([secretPassword]);
    const ctx = projectContext(project, { interactive: true, services: { prompts } });

    const code = await run(
      ctx,
      "env",
      "set",
      "staging",
      "--basic-auth",
      "reviewer",
      "--realm",
      "Staging",
    );
    expect(code, ctx.errors).toBe(0);
    expect(ctx.output).toContain('HTTP Basic Auth is enabled on staging for "reviewer"');
    expect(ctx.output).toContain("webhooks, OAuth callbacks");
    expect(ctx.output).not.toContain(secretPassword);
    expect(ctx.errors).not.toContain(secretPassword);

    const file = planFile(project.root, "staging");
    const raw = await readFile(file, "utf8");
    expect(raw).not.toContain(secretPassword);

    const plan = await readArtifact("plan", file);
    expect(plan.security.basicAuth?.username).toBe("reviewer");
    expect(plan.security.basicAuth?.realm).toBe("Staging");
    expect(verifyBcryptHash(secretPassword, plan.security.basicAuth?.passwordHash ?? "")).toBe(
      true,
    );

    // Clearing Basic Auth removes security.basicAuth cleanly.
    const clearCtx = projectContext(project);
    const clearCode = await run(clearCtx, "env", "set", "staging", "--no-basic-auth");
    expect(clearCode, clearCtx.errors).toBe(0);
    const cleared = await readArtifact("plan", file);
    expect(cleared.security.basicAuth).toBeUndefined();
  });

  it("refuses --basic-auth in non-interactive mode without --basic-auth-stdin", async () => {
    const project = await makeProject();
    const ctx = projectContext(project, { interactive: false });
    const code = await run(ctx, "env", "set", "staging", "--basic-auth", "reviewer");
    expect(code).toBe(2);
    expect(ctx.errors).toContain("--basic-auth-stdin");
  });

  it("sets and clears Cloudflare Access allowedEmails via --access-email and --no-access", async () => {
    const project = await makeProject();
    const ctx = projectContext(project);
    const code = await run(
      ctx,
      "env",
      "set",
      "staging",
      "--access-email",
      "alice@example.com,bob@example.com",
    );
    expect(code, ctx.errors).toBe(0);
    expect(ctx.output).toContain("Cloudflare Access is enabled on staging");
    expect(ctx.output).toContain("webhooks, OAuth callbacks");

    const file = planFile(project.root, "staging");
    const plan = await readArtifact("plan", file);
    expect(plan.security.cloudflareAccess).toEqual({
      allowedEmails: ["alice@example.com", "bob@example.com"],
    });

    const clearCtx = projectContext(project);
    const clearCode = await run(clearCtx, "env", "set", "staging", "--no-access");
    expect(clearCode, clearCtx.errors).toBe(0);
    const cleared = await readArtifact("plan", file);
    expect(cleared.security.cloudflareAccess).toBeUndefined();
  });
});
