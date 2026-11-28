/**
 * OpsCrew's agent on the server (feature 040, plan 8.): `agent.env` holds the agent's token, so
 * inspection reads only whether it is there, its owner and its mode; a teardown, with the data
 * kept or deleted and for a second app, removes it and `.deploy-progress` with the project's
 * containers, the agent's among them.
 */
import { createHash } from "node:crypto";
import { fakeSecret } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import { deployApp, FakeHost } from "./__fixtures__/fake-host";
import { provision, SHOP_PROJECT, SHOP_REPOSITORY } from "./__fixtures__/helpers";
import { BASH_AVAILABLE, ShellHarness } from "./__fixtures__/shell-harness";
import { RUNTIME_FILE_NAMES, SECRET_RUNTIME_FILES } from "./constants";
import { inspectHost, RUNTIME_FILES_SNIPPET } from "./inspect";
import { parseRuntimeFiles } from "./parse";
import { planTeardown } from "./plan";
import { stepScripts } from "./steps";
import type { HostPlan, HostStep } from "./types";

const sum = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

describe("agent.env in an inspection", () => {
  it("is a secret runtime file: never hashed, reported absent when missing", () => {
    expect(SECRET_RUNTIME_FILES).toContain("agent.env");
    expect(RUNTIME_FILE_NAMES).toContain("agent.env");
    const files = parseRuntimeFiles(`shop agent.env file deploy deploy 600 ${"b".repeat(64)}`);
    expect(files.find((file) => file.name === "agent.env")).toEqual({
      app: "shop",
      name: "agent.env",
      kind: "file",
      owner: "deploy",
      group: "deploy",
      mode: "600",
      sha256: null,
    });
    expect(
      parseRuntimeFiles("shop compose.yaml absent").find((f) => f.name === "agent.env"),
    ).toEqual({ app: "shop", name: "agent.env", kind: "absent", sha256: null });
  });

  it.skipIf(!BASH_AVAILABLE)(
    "prints its owner and mode only, no content and no checksum (real shell)",
    () => {
      const sh = new ShellHarness();
      try {
        const token = fakeSecret("generic-password", "agent-env");
        const text = `OPSCREW_AGENT_URL=wss://agent.example.com/connect\nOPSCREW_AGENT_TOKEN=${token}\n`;
        sh.write("/srv/apps/shop/compose.yaml", "services: {}\n");
        sh.write("/srv/apps/shop/agent.env", text);
        const result = sh.run(RUNTIME_FILES_SNIPPET);
        expect(result.status, result.stderr).toBe(0);
        const lines = result.stdout.split("\n").filter((line) => line.includes("agent.env"));
        // Once, by its fixed name, not again as a service's env file.
        expect(lines).toHaveLength(1);
        expect(lines[0]).toMatch(/^shop agent\.env file \S+ \S+ \d+ -$/);
        const agent = parseRuntimeFiles(result.stdout).find((file) => file.name === "agent.env");
        expect(agent).toMatchObject({ kind: "file", sha256: null });
        expect(result.stdout).not.toContain(token);
        expect(result.stdout).not.toContain(sum(text));
        expect(result.stdout).not.toContain("OPSCREW_AGENT");
      } finally {
        sh.dispose();
      }
    },
  );

  it("is reported by presence, owner and mode on the fake host, with no checksum", async () => {
    const fake = new FakeHost();
    await provision(fake);
    deployApp(fake, "shop");
    const token = fakeSecret("generic-password", "agent-env");
    fake.appFiles.get("shop")?.set("agent.env", {
      content: `OPSCREW_AGENT_TOKEN=${token}\n`,
      owner: "deploy",
      group: "deploy",
      mode: "600",
    });
    const facts = await inspectHost(fake);
    expect(facts.runtimeFiles.find((file) => file.name === "agent.env")).toEqual({
      app: "shop",
      name: "agent.env",
      kind: "file",
      owner: "deploy",
      group: "deploy",
      mode: "600",
      sha256: null,
    });
    expect(JSON.stringify(facts)).not.toContain(token);
  });
});

function appDirsStep(plan: HostPlan): HostStep {
  const step = plan.steps.find((item) => item.id === "app-dirs");
  if (step === undefined) throw new Error("no app-dirs step");
  return step;
}

async function deployed(): Promise<FakeHost> {
  const fake = new FakeHost();
  await provision(fake);
  deployApp(fake, "shop");
  return fake;
}

describe("a teardown removes agent.env and .deploy-progress", () => {
  for (const deleteData of [false, true]) {
    it(`names both files of the app's folder (data ${deleteData ? "deleted" : "kept"})`, async () => {
      const plan = planTeardown(
        await inspectHost(await deployed()),
        { deleteData, app: "shop", projectId: SHOP_PROJECT, repositoryUrl: SHOP_REPOSITORY },
        "opscrew destroy",
      );
      const { apply, verify } = stepScripts(plan, appDirsStep(plan));
      expect(apply).toContain("AGENT_ENV='/srv/apps/shop/agent.env'");
      expect(apply).toContain("PROGRESS='/srv/apps/shop/.deploy-progress'");
      // Right after the project's containers, the agent's among them, go.
      const project = apply.indexOf('remove_project "$APP" "$APP_COMPOSE"');
      expect(project).toBeGreaterThan(-1);
      expect(apply.indexOf('rm -f "$AGENT_ENV" "$PROGRESS"')).toBeGreaterThan(project);
      // The check of the end state: nothing but the snapshots may stay in the folder.
      expect(verify).toContain("app_dir_gone || return 1");
    });
  }

  it.skipIf(!BASH_AVAILABLE)(
    "removes both with the data kept, even when the folder stays for its snapshots (real shell)",
    async () => {
      const fake = await deployed();
      fake.dirs.set("/srv/apps/shop/.snapshots", {
        owner: "deploy",
        group: "deploy",
        mode: "750",
        entries: 1,
      });
      const plan = planTeardown(
        await inspectHost(fake),
        { deleteData: false, app: "shop", projectId: SHOP_PROJECT, repositoryUrl: SHOP_REPOSITORY },
        "opscrew destroy",
      );
      const { apply, verify } = stepScripts(plan, appDirsStep(plan));
      const h = new ShellHarness();
      try {
        h.stub("docker", "exit 0");
        h.stub("systemctl", "exit 0");
        h.stub("crontab", "exit 0");
        h.write("/srv/apps/shop/compose.yaml", "name: shop\n");
        h.write(
          "/srv/apps/shop/agent.env",
          `OPSCREW_AGENT_TOKEN=${fakeSecret("generic-password")}\n`,
        );
        h.write("/srv/apps/shop/.deploy-progress", "1 upload running\n");
        h.write("/srv/apps/shop/.snapshots/one.tar", "x");
        const done = h.run(apply);
        expect(done.status, done.stderr).toBe(0);
        expect(h.exists("/srv/apps/shop/agent.env")).toBe(false);
        expect(h.exists("/srv/apps/shop/.deploy-progress")).toBe(false);
        expect(h.exists("/srv/apps/shop/.snapshots/one.tar")).toBe(true);
        // The check passes, and finds a file left behind.
        const passed = h.run(verify);
        expect(passed.status, passed.stderr).toBe(0);
        h.write("/srv/apps/shop/agent.env", "x\n");
        expect(h.run(verify).status).not.toBe(0);
      } finally {
        h.dispose();
      }
    },
  );
});
