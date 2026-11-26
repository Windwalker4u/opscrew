import { AGENT_PROXY_SERVICE, AGENT_SERVICE } from "@opscrew/iac-templates";
import type { ServiceContainer } from "./components";

/** Whether OpsCrew's agent and its proxy run on the app's server. */
export type AgentState = "running" | "stopped";

/** The Compose services of OpsCrew's agent and its proxy, which are no component of a plan. */
export const AGENT_SERVICES: ReadonlySet<string> = new Set([AGENT_SERVICE, AGENT_PROXY_SERVICE]);

/**
 * The state of OpsCrew's agent and its proxy among the app's containers `containers`: `running`
 * when each of them runs, `stopped` when one doesn't, undefined when the project has none.
 */
export function agentState(containers: readonly ServiceContainer[]): AgentState | undefined {
  const agent = containers.filter((container) => AGENT_SERVICES.has(container.service));
  if (agent.length === 0) return undefined;
  const running = [...AGENT_SERVICES].every((service) =>
    agent.some((container) => container.service === service && container.running),
  );
  return running ? "running" : "stopped";
}

/**
 * The status line of OpsCrew's agent (FR-4022), under the app's components: none without the
 * agent's containers; when stopped, the next step, `provision` (`opscrew provision` with the
 * environment's flags).
 */
export function agentStatusLines(agent: AgentState | undefined, provision: string): string[] {
  if (agent === undefined) return [];
  if (agent === "running") return ["  OpsCrew's agent for the dashboard: running"];
  return [
    `  OpsCrew's agent for the dashboard: stopped, so the dashboard can't show this app's logs and status. Run \`${provision}\`; the next deploy starts the agent again.`,
  ];
}
