// biome-ignore-all lint/suspicious/noTemplateCurlyInString: bash and GitHub Actions syntax, not JavaScript templates.
// Issue #96: GitHub refused to schedule the VPS deploy workflow, "Exceeded max expression length
// 21000", for its upload (43134 characters) and start (25662) steps. GitHub limits every
// `jobs.<job_id>.steps[*].run` to 21000 characters, with or without a `${{ … }}` in it, so the
// deploy's long scripts move into repository files the step runs from the checked-out workspace.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { resolveGitBashWindows } from "@opscrew/core";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it, vi } from "vitest";
import { parse } from "yaml";
import { homePlan, testCloudflare, testContext, testPlan } from "../__fixtures__/plans";
import { ACTIONS } from "../pins";
import { renderDeployment } from "../render";
import type { RenderedFile } from "../types";
import { inEnvironment, localhostPlan, splitPlan } from "./__fixtures__/plans";
import { renderWorkflow, renderWorkflowFiles } from "./index";
import { MAX_RUN_LENGTH, moveLongRuns, workflowStepPaths } from "./long-runs";

// The bundle's stub is empty, and the renderer refuses an empty script.
vi.mock("@opscrew/server-agent", () => ({
  AGENT_SCRIPT: "// OpsCrew's agent (test bundle)\n",
  AGENT_VERSION: "1.0.0",
}));

type Step = { id?: string; name?: string; if?: string; run?: string; env?: Record<string, string> };
type Job = { steps?: Step[]; defaults?: { run?: { shell?: string } } };
type Workflow = { on?: { push?: { paths?: string[] } }; jobs: Record<string, Job> };

/** `plan` with weekly snapshots and a weekly restore drill. */
const withDrills = (plan: DeployPlan): DeployPlan =>
  DeployPlanSchema.parse({
    ...plan,
    snapshots: { ...plan.snapshots, schedule: {}, drills: { schedule: "weekly" } },
  });

const ctx = () => testContext({ serverAgent: "on", cloudflare: testCloudflare() });

/** Every step of every job of a workflow file, named `<job>/<step>`. */
function stepsOf(content: string): { where: string; step: Step }[] {
  const workflow = parse(content) as Workflow;
  return Object.entries(workflow.jobs).flatMap(([job, { steps = [] }]) =>
    steps.map((step) => ({ where: `${job}/${step.id ?? step.name ?? "?"}`, step })),
  );
}

/** Every value GitHub limits: every `run`, and every `if`/`env` value with an expression. */
function limited(step: Step): { key: string; length: number }[] {
  const values: [string, string | undefined][] = [
    ["if", step.if],
    ...Object.entries(step.env ?? {}).map(([k, v]): [string, string] => [`env.${k}`, String(v)]),
  ];
  return [
    ...(step.run === undefined ? [] : [{ key: "run", length: step.run.length }]),
    ...values
      .filter((entry): entry is [string, string] => entry[1]?.includes("${{") === true)
      .map(([key, value]) => ({ key, length: value.length })),
  ];
}

/** The helper files (not the workflow) of a rendered set. */
const helpers = (files: RenderedFile[]) => files.filter((file) => file.path.endsWith(".sh"));

/** The realistic plans: PostgreSQL, snapshots and drills, the agent on, one or several servers. */
const PLANS = [
  ["one server from GitHub's machines", withDrills(testPlan({ domain: "shop.example.com" }))],
  ["a runner machine", withDrills(homePlan({ runner: "host" }))],
  ["the server's runner", withDrills(homePlan({ runner: "server" }))],
  ["several servers", withDrills(splitPlan())],
] as const;

describe("the deploy workflow's run scripts (issue #96)", () => {
  it.each(PLANS)(
    "keeps every run, and every expression, under GitHub's limit, on %s",
    (_, plan) => {
      const [workflow] = renderWorkflowFiles(plan, ctx());
      expect(workflow?.content).toBe(renderWorkflow(plan, ctx()).content);
      for (const { where, step } of stepsOf(workflow?.content ?? "")) {
        for (const { key, length } of limited(step)) {
          expect(length, `${where} ${key}`).toBeLessThanOrEqual(MAX_RUN_LENGTH);
        }
      }
    },
  );

  it.each(PLANS)("keeps every run of every rendered workflow under the limit, on %s", (_, plan) => {
    const workflows = renderDeployment(plan, ctx()).filter((file) => file.kind === "workflow");
    expect(workflows.length).toBeGreaterThan(0);
    for (const file of workflows) {
      for (const { where, step } of stepsOf(file.content)) {
        for (const { key, length } of limited(step)) {
          expect(length, `${file.path} ${where} ${key}`).toBeLessThanOrEqual(MAX_RUN_LENGTH);
        }
      }
    }
  });

  it.each(PLANS)("moves the long upload and start scripts into helper files, on %s", (_, plan) => {
    const files = renderWorkflowFiles(plan, ctx());
    const [workflow] = files;
    const moved = helpers(files);
    // The upload and the start (with the snapshot and switch scripts in them) at least.
    expect(moved.length).toBeGreaterThanOrEqual(2);
    const parsed = parse(workflow?.content ?? "") as Workflow;
    const deploy = parsed.jobs.deploy;
    const bash =
      deploy?.defaults?.run?.shell === "bash" ? "bash --noprofile --norc -eo pipefail" : "bash -e";
    const runs = (deploy?.steps ?? []).map((step) => step.run ?? "");
    for (const file of moved) {
      // Scoped by app and environment, plain bash: no expression GitHub would never evaluate.
      expect(file.path).toMatch(/^opscrew\/(?:.+\/)?deploy-steps\/deploy-[a-z0-9-]+\.sh$/);
      expect(file.content).not.toContain("${{");
      expect(file.content.length).toBeGreaterThan(MAX_RUN_LENGTH);
      expect(runs).toContain(`exec ${bash} "$GITHUB_WORKSPACE/${file.path}"\n`);
    }
    expect(files.map((file) => file.path)).toContain(
      `${dirname(moved[0]?.path ?? "")}/.gitattributes`,
    );
    expect(workflowStepPaths(plan, workflow.content).sort()).toEqual(
      files
        .filter((f) => f.path.includes("/deploy-steps/"))
        .map((f) => f.path)
        .sort(),
    );
    // A push that changes a helper deploys.
    const paths = parsed.on?.push?.paths ?? [];
    expect(paths).toContain(`${dirname(moved[0]?.path ?? "")}/**`);
    // The checkout comes before the first moved step.
    const checkout = (deploy?.steps ?? []).findIndex((s) => JSON.stringify(s).includes("checkout"));
    const first = runs.findIndex((r) => r.includes("$GITHUB_WORKSPACE/"));
    expect(checkout).toBeGreaterThanOrEqual(0);
    expect(first).toBeGreaterThan(checkout);
  });

  it.each(PLANS)("keeps the deploy's GitHub values in env and conditions, on %s", (_, plan) => {
    const files = renderWorkflowFiles(plan, ctx());
    const steps = stepsOf(files[0]?.content ?? "");
    const start = steps.find(({ step }) => step.id === "start")?.step;
    expect(start?.env?.IMAGE).toContain("${{");
    expect(start?.env?.MODE).toContain("${{");
    expect(start?.env?.REGISTRY_TOKEN).toBe("${{ secrets.GITHUB_TOKEN }}");
    const rollback = steps.find(({ step }) => step.name === "Roll back to the previous version");
    expect(rollback?.step.if).toContain("steps.start.outcome == 'failure'");
    // The run's id reaches the app's machine from the runner's GITHUB_RUN_ID, upload first.
    const all = [files[0]?.content ?? "", ...helpers(files).map((f) => f.content)];
    const scripts = all.join("\n");
    expect(scripts).toContain(`printf '%s\\n' "$GITHUB_RUN_ID" | `);
    expect(scripts).toContain('env OPSCREW_RUN_ID="$GITHUB_RUN_ID" sh -s -- "$IMAGE" "$MODE"');
    expect(scripts).not.toContain("github.run_id");
    const runs = steps.map(({ step }) => step.run ?? "");
    const helperOf = (needle: string) =>
      helpers(files).find((f) => f.content.includes(needle))?.path ?? "(none)";
    const uploadAt = runs.findIndex((r) => r.includes(helperOf(`"$GITHUB_RUN_ID" | `)));
    const startAt = runs.findIndex((r) =>
      r.includes(helperOf('env OPSCREW_RUN_ID="$GITHUB_RUN_ID"')),
    );
    expect(uploadAt).toBeGreaterThanOrEqual(0);
    expect(startAt).toBeGreaterThan(uploadAt);
  });

  it("checks out, then starts its generated scripts from the repository on a local runner", () => {
    const plan = inEnvironment(localhostPlan(), {
      name: "dev",
      runner: "local",
      secrets: "prefixed",
    });
    const [workflow, ...files] = renderWorkflowFiles(plan, {
      ...testContext(),
      localhost: { hostname: "shop.localhost" },
    });
    const paths = workflowStepPaths(plan, workflow.content);
    expect(paths.sort()).toEqual(files.map((f) => f.path).sort());
    expect(paths.length).toBeGreaterThan(1);
    expect(paths.every((p) => p.startsWith("opscrew/environments/dev/deploy-steps/"))).toBe(true);
    const order = workflow.content.indexOf(ACTIONS.checkout);
    expect(order).toBeGreaterThan(0);
    for (const file of helpers(files))
      expect(workflow.content.indexOf(`"$GITHUB_WORKSPACE/${file.path}"`)).toBeGreaterThan(order);
  });

  it("keeps a small run inline without creating helper files", () => {
    const steps = ["- id: small", "  run: |", "    echo hello"];
    expect(
      moveLongRuns(steps, { folder: "opscrew/deploy-steps", job: "deploy", shell: undefined }),
    ).toEqual({ steps, files: [] });
  });

  it("leaves other CI providers' workflows inline", () => {
    const [, plan] = PLANS[0];
    const forgejo = DeployPlanSchema.parse({
      ...plan,
      cicd: {
        ...plan.cicd,
        provider: "forgejo-actions",
        registry: "forgejo-registry",
        workflowPath: undefined,
      },
    });
    const files = renderWorkflowFiles(forgejo, ctx());
    expect(files).toHaveLength(1);
    expect(files[0]?.content).not.toContain("deploy-steps");
  });
});

describe("moveLongRuns", () => {
  const long = (body: string[]) => [...body, `: '${"x".repeat(MAX_RUN_LENGTH)}'`];

  it("refuses a long script with a GitHub expression, or before the checkout", () => {
    const opts = { folder: "opscrew/deploy-steps", job: "deploy", shell: undefined } as const;
    expect(() =>
      moveLongRuns(
        [
          `- uses: ${ACTIONS.checkout}`,
          "- id: a",
          "  run: |",
          ...long(["echo ${{ x }}"]).map((l) => `    ${l}`),
        ],
        opts,
      ),
    ).toThrow(/expression/);
    expect(() =>
      moveLongRuns(["- id: a", "  run: |", ...long(["true"]).map((l) => `    ${l}`)], opts),
    ).toThrow(/checkout/);
  });

  const bash = process.platform === "win32" ? (resolveGitBashWindows(process.env) ?? "") : "bash";
  const available = bash !== "" && spawnSync(bash, ["-c", "exit 0"]).status === 0;
  const skipReason = available ? "" : " (requires Bash, or Git for Windows)";
  it.skipIf(!available).each([
    ["hosted", undefined],
    ["self-hosted", "bash"],
  ] as const)(
    `runs a moved script exactly as GitHub ran it inline (%s)${skipReason}`,
    (_, shell) => {
      const script = long([
        'echo "out=$INPUT" >> "$GITHUB_OUTPUT"',
        'echo "to stdout"; echo "to stderr" >&2',
        "false | true",
        'echo "pipefail survived"',
        'set +e; (exit 4); echo "status $?"; set -e',
        "exit 3",
      ]);
      const steps = [
        `- uses: ${ACTIONS.checkout}`,
        "- id: long",
        "  env:",
        "    INPUT: value",
        "  run: |",
        ...script.map((line) => `    ${line}`),
      ];
      const moved = moveLongRuns(steps, { folder: "opscrew/deploy-steps", job: "deploy", shell });
      expect(moved.steps.slice(0, 4)).toEqual(steps.slice(0, 4));
      const workspace = mkdtempSync(join(tmpdir(), "opscrew-96-"));
      try {
        for (const file of moved.files) {
          mkdirSync(join(workspace, dirname(file.path)), { recursive: true });
          writeFileSync(join(workspace, file.path), file.content);
        }
        const flags = shell === "bash" ? ["--noprofile", "--norc", "-eo", "pipefail"] : ["-e"];
        const runAs = (body: string, name: string) => {
          const path = join(workspace, name);
          writeFileSync(path, body);
          const output = join(workspace, `${name}.out`);
          writeFileSync(output, "");
          const res = spawnSync(bash, [...flags, path], {
            encoding: "utf8",
            env: {
              ...process.env,
              GITHUB_WORKSPACE: workspace,
              GITHUB_OUTPUT: output,
              INPUT: "value",
            },
          });
          return {
            status: res.status,
            stdout: res.stdout,
            stderr: res.stderr,
            out: readFileSync(output, "utf8"),
          };
        };
        const inline = runAs(`${script.join("\n")}\n`, "inline.sh");
        const wrapper = moved.steps
          .slice(moved.steps.indexOf("  run: |") + 1)
          .map((l) => l.slice(4));
        const viaFile = runAs(`${wrapper.join("\n")}\n`, "wrapper.sh");
        expect(viaFile).toEqual(inline);
        expect(inline.status).toBe(shell === "bash" ? 1 : 3);
        expect(inline.out).toBe("out=value\n");
      } finally {
        rmSync(workspace, { recursive: true, force: true });
      }
    },
  );
});
