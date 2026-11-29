import { workflowStepPaths } from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";

/** The generated workflow and the scripts it actually calls, from the same checkout or ref.
 * Older workflows carry their scripts inline. A missing workflow is distinct from one that lacks
 * the feature a caller is checking; a missing helper contributes no commands. */
export async function readWorkflowScripts(
  plan: DeployPlan,
  read: (path: string) => Promise<string | undefined>,
): Promise<string | undefined> {
  const workflow = await read(plan.cicd.workflowPath);
  if (workflow === undefined) return undefined;
  const paths = workflowStepPaths(plan, workflow).filter((path) => path.endsWith(".sh"));
  const scripts = await Promise.all(paths.map(read));
  return [workflow, ...scripts].join("\n");
}
