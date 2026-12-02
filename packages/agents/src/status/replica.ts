/**
 * Status's replica lines (feature 057, plan.md design 6.): under a PostgreSQL service's line, its
 * standby as the primary reports it (state, lag in bytes, replay lag, the slot's `wal_status`),
 * read once with the fixed `SELECT`s of `replica/readings`. A fenced old primary and a standby not
 * copied yet are said from the plan, without a read; a reading that fails is `unknown` with why.
 */
import { errorText, isUserFacingError } from "@opscrew/core";
import {
  APP_SERVER,
  type DeployPlan,
  type PlanService,
  postgresReplica,
  replicaSlot,
} from "@opscrew/plan-schema";
import { DATABASE_CHECK_CAP_MS } from "../advise/database";
import type { PhaseDeps } from "../context";
import { commandFlags } from "../environments/choice";
import type { ProvisionServices } from "../provision/types";
import {
  type PrimaryReading,
  parsePrimaryReading,
  primaryScript,
  readingCommand,
} from "../replica/readings";
import { sizeText } from "../retarget/texts";
import { targetOf } from "../shared/servers";
import { serverShell } from "./servers";

/** The enabled PostgreSQL services with a standby, in plan order. */
export function replicatedServices(plan: DeployPlan): PlanService[] {
  return plan.services.filter((s) => s.enabled && postgresReplica(s) !== undefined);
}

/** True when `service`'s standby was copied and streams (recorded, not fenced): it can be read. */
export function streamingRecorded(plan: DeployPlan, service: PlanService): boolean {
  const record = plan.deployment.replicas?.[service.name];
  return record !== undefined && record.fencedAt === undefined;
}

/**
 * The primary's replication state for `service`'s standby, read once over the shell that reaches
 * Docker on the primary's server (the fixed `SELECT`s on standard input), audited without the
 * address.
 * @throws OpsCrewError `COMMAND_FAILED` when psql fails or answers in another shape, and the
 * shell's errors when the server can't be reached.
 */
export async function readReplica(
  deps: PhaseDeps,
  plan: DeployPlan,
  service: PlanService,
  services: Pick<ProvisionServices, "remote"> = {},
): Promise<PrimaryReading> {
  const replica = postgresReplica(service);
  if (replica === undefined) throw new Error(`The service ${service.name} has no replica.`);
  const server = service.server ?? APP_SERVER;
  const { docker } = await serverShell(deps, plan, server, services);
  deps.reporter.step(
    `Reading the replication state of PostgreSQL ${service.name} on server ${server} (read-only)`,
  );
  const result = await docker.run(readingCommand({ app: plan.app.name, db: service.name }), {
    input: primaryScript(),
    timeoutMs: DATABASE_CHECK_CAP_MS,
  });
  await deps.audit.append({
    kind: "remote-exec",
    actor: "opscrew",
    action: `read the replication state of PostgreSQL ${service.name} (read-only)`,
    target: `server ${server}`,
    decision: "allow",
  });
  return parsePrimaryReading(result, { server: replica.server, slot: replicaSlot(service) });
}

/** `0.3 s`. */
function secondsText(seconds: number): string {
  return `${seconds.toFixed(1)} s`;
}

/** What the reading says of the standby, after `replica on <server> (<provider>): `. */
function readingText(reading: PrimaryReading, flags: string): string {
  const { standby, slot } = reading;
  const state =
    standby.state === "notConnected"
      ? "not connected"
      : `${standby.state}, ${sizeText(standby.lagBytes)} behind, replay ${secondsText(standby.replayLagSec)}`;
  if (slot === undefined || slot.walStatus === "lost") {
    const why = slot === undefined ? "no slot on the primary" : "slot lost";
    return `${state}, ${why}: the standby can no longer catch up; copy it again with \`npx opscrew db replica rebuild${flags}\``;
  }
  const kept =
    standby.state === "notConnected" && slot.retainedBytes !== undefined
      ? `, ${sizeText(slot.retainedBytes)} kept`
      : "";
  return `${state}, slot ${slot.walStatus}${kept}`;
}

/**
 * The replica line of each PostgreSQL service with a standby, by its Compose name, redacted:
 * - a fenced old primary: that it is stopped, and the rebuild;
 * - a standby not recorded yet: that provision copies it;
 * - else the primary's reading ({@link readReplica}), or `unknown` with why it couldn't be read.
 * A primary on the app's server is read only once `check` passed (the MCP server's host-key
 * check, as for the app's server's own read). Empty without a replica, with nothing read.
 */
export async function replicaStatusLines(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: { services?: Pick<ProvisionServices, "remote">; check?: () => Promise<void> } = {},
): Promise<Map<string, string[]>> {
  const lines = new Map<string, string[]>();
  const replicated = replicatedServices(plan);
  if (replicated.length === 0) return lines;
  const flags = await commandFlags(deps.paths.root, deps.paths.environment, deps.paths.app);
  for (const service of replicated) {
    const server = postgresReplica(service)?.server ?? APP_SERVER;
    const label = `replica on ${server} (${targetOf(plan, server)?.provider})`;
    const record = plan.deployment.replicas?.[service.name];
    let line: string;
    if (record?.fencedAt !== undefined) {
      line = `${server} is the old primary, stopped; run \`npx opscrew db replica rebuild${flags}\``;
    } else if (record === undefined) {
      line = `${label}: not copied yet; \`npx opscrew provision${flags}\` copies it`;
    } else {
      try {
        if ((service.server ?? APP_SERVER) === APP_SERVER) await options.check?.();
        const reading = await readReplica(deps, plan, service, options.services);
        line = `${label}: ${readingText(reading, flags)}`;
      } catch (error) {
        if (!isUserFacingError(error)) throw error;
        line = `${label}: unknown. ${errorText(error)}`;
      }
    }
    lines.set(service.name, [`    ${deps.redactor.redact(line)}`]);
  }
  return lines;
}
