/**
 * `opscrew status` and OpsCrew's agent for the dashboard (FR-4022): one line under the app's
 * components when the project has the agent's containers, and nothing otherwise.
 */
import type { CommandResult, RemoteExec } from "@opscrew/contracts";
import { DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { recordServerAddress } from "../shared";
import { createTestPhaseDeps, SERVER_IPV4, testPlan } from "../testing";
import { agentStatusLines, withoutAgent } from "./agent";
import { componentStatusReport, readComponentStatus } from "./run";

/** A deployed Hetzner app whose server's `docker ps` lists `containers` (`name|state`). */
async function server(containers: string[]) {
  const deps = await createTestPhaseDeps();
  await recordServerAddress(deps.paths, { ipv4: SERVER_IPV4 });
  const base = testPlan({ deployed: true });
  const plan = DeployPlanSchema.parse({
    ...base,
    deployment: { ...base.deployment, firstDeployAt: "2026-10-10T09:00:00.000Z" },
  });
  const remote = (host: string): RemoteExec => ({
    host,
    run: async (command): Promise<CommandResult> => ({
      exitCode: 0,
      stdout: command.startsWith("docker ps -a") ? `${containers.join("\n")}\n` : "",
      stderr: "",
    }),
  });
  return { deps, plan, services: { remote } };
}

const APP = ["shop-app-1|running", "shop-db-1|running"];

describe("withoutAgent and agentStatusLines", () => {
  it("running only while the agent and its proxy both run", () => {
    const app = { service: "app", running: true };
    const agent = { service: "opscrew-agent", running: true };
    const proxy = { service: "opscrew-agent-proxy", running: true };
    expect(withoutAgent([app])).toEqual({ containers: [app] });
    expect(withoutAgent([app, agent, proxy])).toEqual({ containers: [app], agent: "running" });
    expect(withoutAgent([app, agent, { ...proxy, running: false }]).agent).toBe("stopped");
    expect(withoutAgent([app, agent]).agent).toBe("stopped");

    expect(agentStatusLines(undefined, "opscrew provision")).toEqual([]);
    expect(agentStatusLines("running", "opscrew provision")).toEqual([
      "  OpsCrew's agent for the dashboard: running",
    ]);
    expect(agentStatusLines("stopped", "opscrew provision --env staging")).toEqual([
      "  OpsCrew's agent for the dashboard: stopped, so the dashboard can't show this app's logs and status. Run `opscrew provision --env staging`; the next deploy starts the agent again.",
    ]);
  });
});

describe("opscrew status with OpsCrew's agent", () => {
  it("says the agent runs, under the components, and never lists it as a stray service", async () => {
    const s = await server([
      ...APP,
      "shop-opscrew-agent-1|running",
      "shop-opscrew-agent-proxy-1|running",
    ]);
    const status = await readComponentStatus(s.deps, s.plan, { services: s.services });
    expect(status.others).toEqual([]);
    expect(status.agent).toBe("running");

    const report = await componentStatusReport(s.deps, s.plan, { services: s.services });
    const lines = report.lines.join("\n");
    expect(lines).toContain(
      "  PostgreSQL (db): running\n  OpsCrew's agent for the dashboard: running",
    );
    expect(lines).not.toContain("opscrew-agent");
  });

  it("says the agent stopped, with opscrew provision as the next step", async () => {
    const s = await server([
      ...APP,
      "shop-opscrew-agent-1|exited",
      "shop-opscrew-agent-proxy-1|running",
    ]);
    const report = await componentStatusReport(s.deps, s.plan, { services: s.services });
    expect(report.lines).toContain(
      "  OpsCrew's agent for the dashboard: stopped, so the dashboard can't show this app's logs and status. Run `opscrew provision`; the next deploy starts the agent again.",
    );
  });

  it("says nothing of the agent without its containers", async () => {
    const s = await server(APP);
    const status = await readComponentStatus(s.deps, s.plan, { services: s.services });
    expect(status).not.toHaveProperty("agent");
    const report = await componentStatusReport(s.deps, s.plan, { services: s.services });
    expect(report.lines.join("\n")).not.toContain("OpsCrew's agent");
  });
});
