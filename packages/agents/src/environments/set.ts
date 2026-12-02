import { canonicalJson, OpsCrewError } from "@opscrew/core";
import {
  type BasicAuthSettings,
  type CloudflareAccessSettings,
  type DeployPlan,
  DeployPlanSchema,
  readArtifact,
} from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { writePlan } from "../shared";
import { gitClient } from "../shared/github";
import { requireBranch } from "./branches";
import { type RunnerAnswer, withRunner } from "./runner";
import { withDeploySource } from "./source";

/** What `opscrew env set <name>` changes: any of these. */
export interface EnvironmentSettings {
  /** `main`, or the environment it is promoted from ({@link withDeploySource}). */
  from?: string;
  /**
   * The branch whose pushes build and deploy it (its `cicd.branch`, {@link requireBranch}); a
   * promoted environment keeps it for when it is deployed from main again.
   */
  branch?: string;
  /** Where its deploy job runs, and its build ({@link withRunner}). */
  runner?: RunnerAnswer;
  /**
   * Opt-in HTTP Basic Auth (`security.basicAuth`, feature 055): bcrypt hash generated locally, or
   * `null` to turn it off.
   */
  basicAuth?: (Omit<BasicAuthSettings, "realm"> & { realm?: string }) | null;
  /**
   * Opt-in Cloudflare Access (`security.cloudflareAccess`, feature 055): allowed email addresses
   * for one-time PIN login, or `null` to turn it off.
   */
  cloudflareAccess?: CloudflareAccessSettings | null;
}

/**
 * `opscrew env set <name>`: the settings given for the environment `deps.paths` belong to, each
 * checked (the branch with the project's git, then the source with that branch, then the runner
 * for that source, then environment protection against the plan schema) before the plan is
 * written, once and only when it changes, so a refused setting saves nothing. Its next provision
 * shows and applies the change. Returns the plan.
 */
export async function setEnvironment(
  deps: Pick<PhaseDeps, "paths" | "runner" | "env" | "redactor" | "clock">,
  settings: EnvironmentSettings,
): Promise<DeployPlan> {
  const { paths } = deps;
  const before = await readArtifact("plan", paths.files.plan);
  let plan = before;
  if (settings.branch !== undefined) {
    const branch = await requireBranch(paths, gitClient(deps), settings.branch);
    plan = { ...plan, cicd: { ...plan.cicd, branch } };
  }
  if (settings.from !== undefined) {
    plan = await withDeploySource(paths, plan, settings.from);
  }
  if (settings.runner !== undefined) plan = await withRunner(paths, plan, settings.runner);
  if (settings.basicAuth !== undefined || settings.cloudflareAccess !== undefined) {
    const { basicAuth: prevBasic, cloudflareAccess: prevAccess, ...restSecurity } = plan.security;
    const nextBasic = settings.basicAuth === undefined ? prevBasic : settings.basicAuth;
    const nextAccess =
      settings.cloudflareAccess === undefined ? prevAccess : settings.cloudflareAccess;
    const nextSecurity = {
      ...restSecurity,
      ...(nextBasic === null || nextBasic === undefined ? {} : { basicAuth: nextBasic }),
      ...(nextAccess === null || nextAccess === undefined ? {} : { cloudflareAccess: nextAccess }),
    };
    const parsed = DeployPlanSchema.safeParse({ ...plan, security: nextSecurity });
    if (!parsed.success) {
      const first = parsed.error.issues[0];
      const field = first && first.path.length > 0 ? `${first.path.join(".")} ` : "";
      throw new OpsCrewError(
        "INVALID_INPUT",
        `${field}${first?.message ?? "Invalid environment protection setting."} Nothing was changed.`,
      );
    }
    plan = parsed.data;
  }
  if (canonicalJson(plan) === canonicalJson(before)) return before;
  await writePlan(deps, paths.files.plan, plan);
  return plan;
}
