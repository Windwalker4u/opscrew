/**
 * The standby's copy (feature 057, plan 17. and 18., design 4. and 7.), shared by provision's first
 * copy and the rebuild: the look at whether the deploy turned replication on for the primary, the
 * primary's readings, the copy itself (`copyStandby` on both servers) and the wait for
 * `streaming`, then what `deployment.replicas` records. Each command is a fixed text from checked
 * names, run as `deploy` through the move's shells, and audited; its output passes the redactor.
 */
import type { PhaseName, RemoteExec } from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import { HBA_FILE, REPLICATOR } from "@opscrew/iac-templates";
import {
  APP_SERVER,
  type DeployPlan,
  type PlanService,
  postgresReplica,
  type Replica,
  type ReplicaRecord,
  replicaSlot,
} from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { failureDetail } from "../move/app-env";
import { sizeText } from "../retarget/texts";
import { serverWords } from "../shared";
import {
  copyStandby,
  REBUILD_COMMAND,
  type ServerCommand,
  type StandbyCopy,
  type StandbyFolder,
  standbyFolder,
} from "./commands";
import {
  type PrimaryReading,
  parsePrimaryReading,
  parseStandbyReading,
  primaryScript,
  readingCommand,
  type StandbyReading,
  standbyScript,
} from "./readings";

/** How long the copy waits for the standby to stream once it started on its copy. */
export const STREAMING_WAIT_MS = 10 * 60_000;

/** How often the wait reads the primary. */
const POLL_MS = 5_000;

/** The copy's own limit (`pg_basebackup` of the whole database), in ms. */
const COPY_TIMEOUT_MS = 2 * 60 * 60_000;

/** A server's shell, as the move reaches it (`moveShell`). */
export interface ReplicaShell {
  /** `app` or an extra server's name. */
  name: string;
  remote: RemoteExec;
}

/** A PostgreSQL service with its standby. */
export type ReplicatedService = PlanService & { replica: Replica };

/** The plan's enabled PostgreSQL services with a standby, in the plan's order. */
export function replicatedServices(plan: Pick<DeployPlan, "services">): ReplicatedService[] {
  return plan.services.filter(
    (service): service is ReplicatedService =>
      service.enabled && postgresReplica(service) !== undefined,
  );
}

/** The server `service`'s primary runs on: `app` or an extra server's name. */
export function primaryServer(service: Pick<PlanService, "server">): string {
  return service.server ?? APP_SERVER;
}

/** The PostgreSQL major `service` runs: `17` for `17` or `17.2`. */
export function replicaMajor(service: Pick<PlanService, "version">): number {
  return Number.parseInt(service.version, 10);
}

/**
 * What {@link copyStandby} copies for `service`'s standby: the app, the database, the standby's
 * server, its slot and the primary's private address.
 * @throws Error when the plan's network has no member for the primary's server (the schema
 * refuses that plan).
 */
export function standbyCopyOf(plan: DeployPlan, service: ReplicatedService): StandbyCopy {
  const primary = primaryServer(service);
  const address = plan.network?.members.find((member) => member.name === primary)?.address;
  if (address === undefined) {
    throw new Error(`The plan's network has no member ${primary} with a private address.`);
  }
  return {
    app: plan.app.name,
    db: service.name,
    server: service.replica.server,
    slot: replicaSlot(service),
    primary: address,
  };
}

/**
 * The read-only look at the primary that tells the deploy turned replication on: it runs with
 * OpsCrew's {@link HBA_FILE}, and {@link REPLICATOR} has the replication right (psql prints `t`).
 */
export function readyCheck(target: { app: string; db: string }): ServerCommand {
  return {
    command: readingCommand(target),
    input: `SELECT current_setting('hba_file') = '${HBA_FILE}' AND EXISTS (SELECT FROM pg_roles WHERE rolname = '${REPLICATOR}' AND rolreplication);\n`,
  };
}

/**
 * True once the deploy turned replication on for `copy.db` on `shell`'s server
 * ({@link readyCheck}); false while it has not, or while the database doesn't answer there.
 * @throws OpsCrewError `COMMAND_FAILED` when the server does not answer over SSH.
 */
export async function primaryReady(shell: ReplicaShell, copy: StandbyCopy): Promise<boolean> {
  const { command, input } = readyCheck(copy);
  const result = await shell.remote.run(command, { input, timeoutMs: 60_000 });
  unreachable(shell, result);
  return result.exitCode === 0 && result.stdout.trim() === "t";
}

/** Stops when `shell`'s server did not answer over SSH. */
function unreachable(
  shell: ReplicaShell,
  result: { exitCode: number; timedOut?: boolean | undefined },
): void {
  if (result.exitCode === 255 || result.timedOut === true) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `OpsCrew could not reach ${serverWords(shell.name)} over SSH to read its database.`,
      { hint: "Check that it is on and reachable, then run the command again." },
    );
  }
}

/**
 * The primary's readings for `copy`'s standby (`parsePrimaryReading`), read-only on `shell`.
 * @throws OpsCrewError `COMMAND_FAILED` when psql fails or answers in another format.
 */
export async function readPrimary(
  shell: ReplicaShell,
  copy: Pick<StandbyCopy, "app" | "db" | "server" | "slot">,
): Promise<PrimaryReading> {
  const result = await shell.remote.run(readingCommand(copy), {
    input: primaryScript(),
    timeoutMs: 60_000,
  });
  unreachable(shell, result);
  return parsePrimaryReading(result, copy);
}

/**
 * The standby's readings on `shell` (`parseStandbyReading`), read-only; its database must answer.
 * @throws OpsCrewError `COMMAND_FAILED` when the server does not answer over SSH, or psql fails or
 * answers in another format.
 */
export async function readStandby(
  shell: ReplicaShell,
  target: { app: string; db: string },
): Promise<StandbyReading> {
  const result = await shell.remote.run(readingCommand(target), {
    input: standbyScript(),
    timeoutMs: 60_000,
  });
  if (result.exitCode === 255 || result.timedOut === true) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `OpsCrew could not reach ${serverWords(shell.name)}, where the standby of ${target.db} runs, over SSH. Nothing was changed.`,
      { hint: "Check that it is on and reachable, then run the command again." },
    );
  }
  return parseStandbyReading(result);
}

/** What {@link copyAndWait} needs. */
export interface CopyRun {
  deps: Pick<PhaseDeps, "audit" | "reporter" | "redactor">;
  copy: StandbyCopy;
  /** The primary's server. */
  primary: ReplicaShell;
  /** The standby's server. */
  standby: ReplicaShell;
  /** The database's size, which the copy moves, as the primary last read it. */
  sizeBytes?: number;
  phase: PhaseName;
  /** The command to run again after a failure. */
  again: string;
  /** True when `again` empties the standby's folder before it copies (the rebuild). */
  fromScratch: boolean;
  sleep: (ms: number) => Promise<void>;
  /** Monotonic milliseconds. */
  now: () => number;
}

/** What {@link runAudited} runs a command as, and says when it fails. */
export interface AuditedStep {
  /** The audit entry's action. */
  action: string;
  phase: PhaseName;
  /** What failed, before " on <server>": "Could not copy db to its standby". */
  failed: string;
  /** The failure's next step. */
  hint: string;
  /** The audit entry's detail when it succeeded. */
  detail?: string;
  /** The command's limit, in ms (default 5 minutes). */
  timeoutMs?: number;
}

/**
 * Runs `command` on `shell`, audited as `what.action` (approved, or refused with its exit code),
 * or stops saying what failed and `what.hint`.
 * @throws OpsCrewError `COMMAND_FAILED` when the command fails or times out.
 */
export async function runAudited(
  deps: Pick<PhaseDeps, "audit" | "redactor">,
  shell: ReplicaShell,
  command: ServerCommand,
  what: AuditedStep,
): Promise<void> {
  const result = await shell.remote.run(command.command, {
    ...(command.input !== undefined ? { input: command.input } : {}),
    timeoutMs: what.timeoutMs ?? 5 * 60_000,
  });
  const failed = result.exitCode !== 0 || result.timedOut === true;
  const detail = failed ? `failed with exit code ${result.exitCode}` : what.detail;
  await deps.audit.append({
    kind: "remote-exec",
    actor: "opscrew",
    action: what.action,
    phase: what.phase,
    target: `server ${shell.name}`,
    decision: failed ? "refused" : "approved",
    ...(detail === undefined ? {} : { detail }),
  });
  if (!failed) return;
  throw new OpsCrewError(
    "COMMAND_FAILED",
    `${what.failed} on ${serverWords(shell.name)}${failureDetail(result, deps.redactor)}.`,
    { hint: what.hint },
  );
}

/** A failed step's hint: check `server` is reachable, then run `again` again. */
export function reachableHint(server: string, again: string): string {
  return `Check that ${serverWords(server)} is on and reachable, then run \`${again}\` again.`;
}

/**
 * What the standby's data folder on `shell`'s server holds ({@link standbyFolder}), read-only.
 * @throws OpsCrewError `COMMAND_FAILED` when the server can't be read.
 */
export async function readStandbyFolder(
  deps: Pick<PhaseDeps, "redactor">,
  shell: ReplicaShell,
  target: { app: string; db: string },
): Promise<StandbyFolder> {
  const result = await shell.remote.run(standbyFolder(target).command, { timeoutMs: 5 * 60_000 });
  const answer = result.stdout.trim();
  if (result.exitCode === 0 && (answer === "copy" || answer === "empty" || answer === "other")) {
    return answer;
  }
  throw new OpsCrewError(
    "COMMAND_FAILED",
    `OpsCrew could not look into the data folder of ${target.db} on ${serverWords(shell.name)}${failureDetail(result, deps.redactor)}.`,
    {
      hint: "Check that it is on and reachable and the app is deployed there, then run the command again.",
    },
  );
}

/**
 * The standby's copy, once approved: on the primary the slot a failed copy left is dropped when no
 * standby uses it, then on the standby's server `pg_basebackup` copies the database into its empty
 * folder and starts it on the copy (`copyStandby`), each audited. Then {@link waitForStreaming}.
 * @throws OpsCrewError `COMMAND_FAILED` when a command fails or the standby does not stream in
 * time.
 */
export async function copyAndWait(run: CopyRun, major: number): Promise<ReplicaRecord> {
  const { deps, copy, primary, standby } = run;
  const commands = copyStandby(copy);
  const size = run.sizeBytes !== undefined ? ` (${sizeText(run.sizeBytes)})` : "";
  deps.reporter.step(
    `Copying ${copy.db}${size} from ${serverWords(primary.name)} to its standby on ${serverWords(standby.name)}`,
  );
  await runAudited(deps, primary, commands.onPrimary, {
    action: `drop the unused replication slot ${copy.slot} of ${copy.db}`,
    phase: run.phase,
    failed: `Could not drop the unused replication slot ${copy.slot} of ${copy.db}`,
    hint: `Check that ${serverWords(primary.name)} is reachable and ${copy.db} runs there, then run \`${run.again}\` again.`,
    detail: `only when no standby uses it, before ${copy.db}'s copy to ${copy.server}`,
    timeoutMs: 60_000,
  });
  await runAudited(deps, standby, commands.onStandby, {
    action: `copy ${copy.db} to its standby`,
    phase: run.phase,
    failed: `Could not copy ${copy.db} to its standby`,
    hint: `Check that ${serverWords(standby.name)} is reachable and ${copy.db} runs on ${serverWords(primary.name)}, then run \`${run.again}\` again: ${
      run.fromScratch
        ? "it empties the standby's data folder and copies again."
        : `it copies again while the standby's data folder is still empty; if the failed copy left files there, it says so, and \`${REBUILD_COMMAND}\` empties the folder and copies again.`
    }`,
    detail: `pg_basebackup from ${primary.name} with the slot ${copy.slot}, then ${copy.db} started on the copy`,
    timeoutMs: COPY_TIMEOUT_MS,
  });
  return waitForStreaming(run, major);
}

/**
 * Waits up to {@link STREAMING_WAIT_MS} for the primary to see `run`'s standby `streaming`
 * (read-only), and returns what `deployment.replicas` records.
 * @throws OpsCrewError `COMMAND_FAILED` when it does not stream in time, or the primary can't be
 * read.
 */
export async function waitForStreaming(run: CopyRun, major: number): Promise<ReplicaRecord> {
  const { deps, copy, primary, standby } = run;
  const size = run.sizeBytes !== undefined ? ` (${sizeText(run.sizeBytes)})` : "";
  deps.reporter.step(
    `Waiting up to 10 minutes for the standby of ${copy.db} on ${serverWords(standby.name)} to stream${size}`,
  );
  const start = run.now();
  for (;;) {
    const { standby: state } = await readPrimary(primary, copy);
    if (state.state === "streaming") break;
    if (run.now() - start >= STREAMING_WAIT_MS) {
      const log = `Check its log (\`docker compose logs ${copy.db}\` in the app's folder on ${serverWords(standby.name)})`;
      throw new OpsCrewError(
        "COMMAND_FAILED",
        `The standby of ${copy.db} on ${serverWords(standby.name)} was copied but does not stream from ${serverWords(primary.name)} after 10 minutes (${state.state === "notConnected" ? "not connected" : state.state}).`,
        {
          hint: run.fromScratch
            ? `${log}, then run \`${run.again}\` again: it empties the folder and copies again.`
            : `${log}, then run \`${run.again}\` again: it keeps the copy, and once the standby streams it records it without copying again. If it never does, run \`${REBUILD_COMMAND}\`.`,
        },
      );
    }
    await run.sleep(POLL_MS);
  }
  return { server: copy.server, major };
}

/**
 * `plan` with `record` as `deployment.replicas[db]`, or without it (`undefined`); without
 * `replicas` once none is left.
 */
export function withReplicaRecord(
  plan: DeployPlan,
  db: string,
  record: ReplicaRecord | undefined,
): DeployPlan {
  const { [db]: _old, ...others } = plan.deployment.replicas ?? {};
  const replicas = record === undefined ? others : { ...others, [db]: record };
  const { replicas: _all, ...deployment } = plan.deployment;
  return {
    ...plan,
    deployment: Object.keys(replicas).length > 0 ? { ...deployment, replicas } : deployment,
  };
}
