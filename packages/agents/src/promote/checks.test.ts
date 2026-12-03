import type { CheckRun } from "@opscrew/connector-github";
import type { ApprovalRequest } from "@opscrew/contracts";
import { canonicalJson, OpsCrewError, sha256Hex } from "@opscrew/core";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { withDeploySource } from "../environments/source";
import {
  DEPLOY_RUN_URL,
  PREVIOUS_IMAGE,
  promoteWorld,
  STAGING_COMMIT,
  STAGING_IMAGE,
} from "./__fixtures__/world";
import { promote, promotionHash } from "./index";

async function failure(promise: Promise<unknown>): Promise<OpsCrewError> {
  const error = await promise.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  expect(error).toBeInstanceOf(OpsCrewError);
  return error as OpsCrewError;
}

const planHash = (plan: unknown) => sha256Hex(canonicalJson(plan));

const ghaRun = (
  overrides: Partial<CheckRun> & Pick<CheckRun, "id" | "name" | "status" | "conclusion">,
): CheckRun => ({
  appSlug: "github-actions",
  checkSuiteId: 100,
  ...overrides,
});

describe("promote check-run gate (feature 054)", () => {
  it("passes when every requiredCheck in plan.yaml succeeded on the promoted commit (latest run per suite wins)", async () => {
    const world = await promoteWorld({
      prod: (plan) =>
        DeployPlanSchema.parse({
          ...plan,
          environment: {
            deploySource: { from: "promote", source: "staging", requiredChecks: ["e2e", "smoke"] },
          },
        }),
    });
    world.github.checkRuns.set(STAGING_COMMIT, [
      // Earlier failed attempt in suite 100 superseded by newer passing run in suite 100.
      ghaRun({
        id: 10,
        name: "e2e",
        status: "completed",
        conclusion: "failure",
        checkSuiteId: 100,
      }),
      ghaRun({
        id: 20,
        name: "e2e",
        status: "completed",
        conclusion: "success",
        checkSuiteId: 100,
        htmlUrl: "https://github.com/acme/shop/runs/20",
      }),
      ghaRun({
        id: 21,
        name: "smoke",
        status: "completed",
        conclusion: "success",
        checkSuiteId: 100,
      }),
    ]);

    const result = await promote(world.deps, { target: "prod", services: world.services });

    expect(result).toEqual({ status: "deployed", digest: STAGING_IMAGE, runUrl: DEPLOY_RUN_URL });
    expect(world.github.checkRunReads).toEqual([
      { ref: STAGING_COMMIT, checkName: "e2e" },
      { ref: STAGING_COMMIT, checkName: "smoke" },
    ]);
    const request = world.handler.requests[0] as ApprovalRequest;
    expect(request.details).toContain(
      `Checks: passed on ${STAGING_COMMIT.slice(0, 12)} (e2e and smoke)`,
    );
    expect(
      world.deps.audit.entries.some((entry) => entry.action === "promote check-gate override"),
    ).toBe(false);
  });

  it("counts only github-actions runs and requires the latest run in EVERY matching check suite to pass", async () => {
    const baseOptions = {
      prod: (plan: DeployPlan) =>
        DeployPlanSchema.parse({
          ...plan,
          environment: {
            deploySource: { from: "promote", source: "staging", requiredChecks: ["e2e"] },
          },
        }),
    };

    // 1. Third-party GitHub App with checks:write cannot satisfy the gate.
    const spoofedWorld = await promoteWorld(baseOptions);
    spoofedWorld.github.checkRuns.set(STAGING_COMMIT, [
      {
        id: 999,
        name: "e2e",
        status: "completed",
        conclusion: "success",
        appSlug: "some-third-party-app",
        checkSuiteId: 500,
      },
    ]);
    const spoofedErr = await failure(
      promote(spoofedWorld.deps, { target: "prod", services: spoofedWorld.services }),
    );
    expect(spoofedErr.code).toBe("PHASE_PRECONDITION");
    expect(spoofedErr.message).toContain('"e2e" (missing');

    // 2. Two check suites report the same name: suite 200 passes (higher id), suite 100 failed -> refuse.
    const multiSuiteWorld = await promoteWorld(baseOptions);
    multiSuiteWorld.github.checkRuns.set(STAGING_COMMIT, [
      ghaRun({
        id: 50,
        name: "e2e",
        status: "completed",
        conclusion: "failure",
        checkSuiteId: 100,
      }),
      ghaRun({
        id: 90,
        name: "e2e",
        status: "completed",
        conclusion: "success",
        checkSuiteId: 200,
      }),
    ]);
    const multiSuiteErr = await failure(
      promote(multiSuiteWorld.deps, { target: "prod", services: multiSuiteWorld.services }),
    );
    expect(multiSuiteErr.code).toBe("PHASE_PRECONDITION");
    expect(multiSuiteErr.message).toContain('"e2e" (failure)');
  });

  it("refuses before approval on missing, queued, in_progress, failure, neutral, skipped, stale, and API errors", async () => {
    const baseOptions = {
      prod: (plan: DeployPlan) =>
        DeployPlanSchema.parse({
          ...plan,
          environment: {
            deploySource: { from: "promote", source: "staging", requiredChecks: ["e2e"] },
          },
        }),
    };

    // Missing
    const missingWorld = await promoteWorld(baseOptions);
    const missingErr = await failure(
      promote(missingWorld.deps, { target: "prod", services: missingWorld.services }),
    );
    expect(missingErr.code).toBe("PHASE_PRECONDITION");
    expect(missingErr.message).toContain('"e2e" (missing');
    expect(missingErr.message).toContain("Nothing was deployed.");
    expect(missingWorld.handler.requests).toEqual([]);
    expect(missingWorld.github.dispatches).toEqual([]);

    // Queued & in_progress
    for (const status of ["queued", "in_progress"] as const) {
      const w = await promoteWorld(baseOptions);
      w.github.checkRuns.set(STAGING_COMMIT, [
        ghaRun({
          id: 30,
          name: "e2e",
          status,
          conclusion: null,
          htmlUrl: "https://github.com/acme/shop/runs/30",
        }),
      ]);
      const err = await failure(promote(w.deps, { target: "prod", services: w.services }));
      expect(err.code).toBe("PHASE_PRECONDITION");
      expect(err.message).toContain(`"e2e" (pending: ${status}`);
      expect(w.handler.requests).toEqual([]);
    }

    // Non-success conclusions: failure, neutral, skipped, stale
    for (const conclusion of ["failure", "neutral", "skipped", "stale"] as const) {
      const w = await promoteWorld(baseOptions);
      w.github.checkRuns.set(STAGING_COMMIT, [
        ghaRun({
          id: 31,
          name: "e2e",
          status: "completed",
          conclusion,
          htmlUrl: "https://github.com/acme/shop/runs/31",
        }),
      ]);
      const err = await failure(promote(w.deps, { target: "prod", services: w.services }));
      expect(err.code).toBe("PHASE_PRECONDITION");
      expect(err.message).toContain(`"e2e" (${conclusion}`);
      expect(w.handler.requests).toEqual([]);
      expect(w.github.dispatches).toEqual([]);
    }

    // GitHub API error fails closed before approval
    const apiErrWorld = await promoteWorld(baseOptions);
    apiErrWorld.github.checkRunError = new OpsCrewError(
      "CREDENTIALS_INVALID",
      "GitHub refused list check runs (403).",
      { hint: "Grant Checks: Read." },
    );
    const apiErr = await failure(
      promote(apiErrWorld.deps, { target: "prod", services: apiErrWorld.services }),
    );
    expect(apiErr.code).toBe("CREDENTIALS_INVALID");
    expect(apiErrWorld.handler.requests).toEqual([]);
    expect(apiErrWorld.github.dispatches).toEqual([]);
  });

  it("merges per-invocation requireChecks with plan.yaml requiredChecks, shell-quotes hints, and rejects empty names", async () => {
    const world = await promoteWorld();
    const emptyErr = await failure(
      promote(world.deps, {
        target: "prod",
        requireChecks: ["   "],
        services: world.services,
      }),
    );
    expect(emptyErr.code).toBe("INVALID_INPUT");

    world.github.checkRuns.set(STAGING_COMMIT, [
      ghaRun({ id: 40, name: "e2e $USER", status: "completed", conclusion: "cancelled" }),
    ]);
    const err = await failure(
      promote(world.deps, {
        target: "prod",
        requireChecks: ["e2e $USER"],
        services: world.services,
      }),
    );
    expect(err.code).toBe("PHASE_PRECONDITION");
    expect(err.message).toContain('"e2e $USER" (cancelled)');
    // Single-quoted so `$USER` is never expanded by a POSIX shell.
    expect(err.hint).toContain("--require-check 'e2e $USER'");
  });

  it("notes when --override-check had no effect (no checks configured or all checks already passed)", async () => {
    const notes: string[] = [];
    const noChecksWorld = await promoteWorld();
    noChecksWorld.deps.reporter.info = (msg) => notes.push(msg);
    await promote(noChecksWorld.deps, {
      target: "prod",
      overrideCheck: true,
      services: noChecksWorld.services,
    });
    expect(notes.join("\n")).toContain("--override-check had no effect");
  });

  it("does not block rollbacks (--digest <previous>) when requiredChecks are configured", async () => {
    const world = await promoteWorld({
      prod: (plan) =>
        DeployPlanSchema.parse({
          ...plan,
          environment: {
            deploySource: { from: "promote", source: "staging", requiredChecks: ["e2e"] },
          },
        }),
    });
    // No check runs exist at all, yet emergency rollback still succeeds.
    const result = await promote(world.deps, {
      target: "prod",
      digest: PREVIOUS_IMAGE,
      services: world.services,
    });
    expect(result).toEqual({ status: "deployed", digest: PREVIOUS_IMAGE, runUrl: DEPLOY_RUN_URL });
    expect(world.github.checkRunReads).toEqual([]);
  });

  it("preserves requiredChecks in withDeploySource when changing a promoted environment's source", async () => {
    const world = await promoteWorld({
      prod: (plan) =>
        DeployPlanSchema.parse({
          ...plan,
          environment: {
            deploySource: { from: "promote", source: "staging", requiredChecks: ["e2e", "smoke"] },
          },
        }),
    });
    const updated = await withDeploySource(world.deps.paths, world.prodPlan, "staging");
    expect(updated.environment?.deploySource).toEqual({
      from: "promote",
      source: "staging",
      requiredChecks: ["e2e", "smoke"],
    });
  });

  it("supports audited overrideCheck bound into promotionHash and approval prompt", async () => {
    const world = await promoteWorld({
      prod: (plan) =>
        DeployPlanSchema.parse({
          ...plan,
          environment: {
            deploySource: { from: "promote", source: "staging", requiredChecks: ["e2e"] },
          },
        }),
    });
    world.github.checkRuns.set(STAGING_COMMIT, [
      ghaRun({
        id: 55,
        name: "e2e",
        status: "completed",
        conclusion: "failure",
        htmlUrl: "https://github.com/acme/shop/runs/55",
      }),
    ]);

    const normalHash = promotionHash({
      target: "prod",
      source: "staging",
      digest: STAGING_IMAGE,
      targetPlanHash: planHash(world.prodPlan),
    });
    const overrideHash = promotionHash({
      target: "prod",
      source: "staging",
      digest: STAGING_IMAGE,
      targetPlanHash: planHash(world.prodPlan),
      overriddenChecks: ["e2e"],
    });
    expect(overrideHash).not.toBe(normalHash);

    const mismatch = await failure(
      promote(world.deps, {
        target: "prod",
        overrideCheck: true,
        approveHash: normalHash,
        services: world.services,
      }),
    );
    expect(mismatch.code).toBe("PLAN_NOT_APPROVED");
    expect(world.github.dispatches).toEqual([]);

    const result = await promote(world.deps, {
      target: "prod",
      overrideCheck: true,
      approveHash: overrideHash,
      services: world.services,
    });
    expect(result).toEqual({ status: "deployed", digest: STAGING_IMAGE, runUrl: DEPLOY_RUN_URL });
    const request = world.handler.requests[0] as ApprovalRequest;
    expect(request.planHash).toBe(overrideHash);
    expect(request.details).toContain("Checks (--override-check): OVERRIDDEN");
    expect(request.details).toContain('"e2e" (failure');
    expect(world.deps.audit.entries).toContainEqual(
      expect.objectContaining({
        kind: "approval",
        actor: "user",
        action: "promote check-gate override",
        target: `prod (${STAGING_COMMIT})`,
        decision: "approved",
        detail: expect.stringContaining(`promotion ${overrideHash}`),
      }),
    );
  });
});
