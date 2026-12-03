import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { pushStartsRun, workflowPushPaths } from "./push-paths";

/** A deploy workflow's filter as OpsCrew renders it for an app at the repository root. */
const ROOT_APP = [
  "**",
  "!opscrew/**",
  "!.github/workflows/opscrew-deploy*.yml",
  "!.github/workflows/opscrew-preview*.yml",
  "Dockerfile",
  "opscrew/runtime/compose.yaml",
  "opscrew/runtime/services/**",
  "opscrew/runtime/servers/data/compose.yaml",
  "opscrew/deploy-steps/**",
  ".github/workflows/opscrew-deploy.yml",
  "opscrew/secrets.sops.json",
];

describe("pushStartsRun", () => {
  it("is false for a push that changes only what the run doesn't read", () => {
    expect(pushStartsRun(ROOT_APP, ["opscrew/plan.yaml"])).toBe(false);
    expect(pushStartsRun(ROOT_APP, ["opscrew/plan.yaml", "opscrew/infra/prod/main.tf"])).toBe(
      false,
    );
  });

  it("is true once one changed file counts: the last pattern it matches is not a `!` one", () => {
    expect(pushStartsRun(ROOT_APP, ["opscrew/plan.yaml", "opscrew/runtime/compose.yaml"])).toBe(
      true,
    );
    expect(pushStartsRun(ROOT_APP, ["opscrew/runtime/services/db/hba.conf"])).toBe(true);
    expect(pushStartsRun(ROOT_APP, ["app/page.tsx"])).toBe(true);
    expect(pushStartsRun(ROOT_APP, [".github/workflows/opscrew-deploy.yml"])).toBe(true);
    expect(pushStartsRun(ROOT_APP, [".github/workflows/opscrew-deploy-staging.yml"])).toBe(false);
  });

  it("is true for every push without a filter, and false for none changed", () => {
    expect(pushStartsRun(undefined, ["opscrew/plan.yaml"])).toBe(true);
    expect(pushStartsRun(ROOT_APP, [])).toBe(false);
  });
});

describe("workflowPushPaths", () => {
  it("reads the workflow's on.push.paths, and nothing for a missing file or no filter", async () => {
    const root = await mkdtemp(join(process.env.OPSCREW_TEST_TMP ?? tmpdir(), "push-paths-"));
    try {
      const path = ".github/workflows/opscrew-deploy.yml";
      await mkdir(join(root, ".github/workflows"), { recursive: true });
      await writeFile(
        join(root, path),
        'on:\n  push:\n    branches: ["main"]\n    paths:\n      - "**"\n      - "!opscrew/**"\n  workflow_dispatch: {}\n',
      );
      expect(await workflowPushPaths(root, path)).toEqual(["**", "!opscrew/**"]);
      await writeFile(join(root, path), 'on:\n  push:\n    branches: ["main"]\n');
      expect(await workflowPushPaths(root, path)).toBeUndefined();
      expect(await workflowPushPaths(root, ".github/workflows/none.yml")).toBeUndefined();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
