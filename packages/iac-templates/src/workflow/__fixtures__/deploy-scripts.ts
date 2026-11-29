import type { DeployPlan } from "@opscrew/plan-schema";
import type { RuntimeContext } from "../../runtime";
import type { RenderedFile } from "../../types";
import { renderWorkflowFiles } from "../index";

/** Show the checked-in scripts inside their calling steps for tests of the commands a job runs.
 * The separate workflow-artifact tests execute the wrappers and check the actual YAML limits. */
export function workflowWithScripts(plan:DeployPlan,ctx:RuntimeContext):RenderedFile{
  const [workflow,...files]=renderWorkflowFiles(plan,ctx);
  const scripts=new Map(files.map(f=>[f.path,f.content]));
  const content=workflow.content.replace(/^( +)exec bash (?:-e|--noprofile --norc -eo pipefail) "\$GITHUB_WORKSPACE\/([^"]+\.sh)"$/gm,(_whole,indent:string,path:string)=>{
    const script=scripts.get(path);
    if(script===undefined)throw new Error("Missing generated deploy step "+path);
    return script.replace(/\n$/,"").split("\n").map(line=>indent+line).join("\n");
  });
  return {...workflow,content};
}
