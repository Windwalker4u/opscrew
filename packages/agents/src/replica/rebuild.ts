/**
 * `opscrew db replica rebuild [<db>]` (feature 057, plan 21., design 7.): a standby copied again
 * from scratch, after its slot was `lost`, after a promotion (the old primary becomes the standby)
 * or after a whole-server restore of either server. One `remote-exec` approval with
 * `allowDestroy` and the standby's server typed; then `fence` (an old primary), `clearStandby`,
 * `copyStandby` and the wait for `streaming`, each audited, and the record written without
 * `fencedAt`. `clearStandby` can't tell a standby from a primary, so it runs only on the server
 * `deployment.replicas` records as the standby or as the fenced old primary
 * ({@link requireClearable}).
 */
import { canonicalJson, OpsCrewError, realSleep, sha256Hex } from "@opscrew/core";
import { checkEnvironmentKey } from "@opscrew/iac-templates";
import {
  type DeployPlan,
  postgresPooler,
  postgresReplica,
  type ReplicaRecord,
  readArtifact,
} from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { commandFlags } from "../environments/choice";
import { failureDetail } from "../move/app-env";
import { type MoveShell, moveShell } from "../move/shells";
import { REBUILD_COMMAND } from "../provision/replica";
import type { ProvisionServices } from "../provision/types";
import { sizeText } from "../retarget/texts";
import { hasDeployment, serverWords, writePlanIfChanged } from "../shared";
import { typedApprovalRefused } from "../snapshot/restore-checks";
import {
  copyAndWait,
  primaryServer,
  type ReplicatedService,
  readPrimary,
  replicaMajor,
  STREAMING_WAIT_MS,
  standbyCopyOf,
  withReplicaRecord,
} from "./bootstrap";
import { clearStandby, copyStandby, fence, type ServerCommand, type StandbyCopy } from "./commands";

/** What `opscrew db promote` and `opscrew db replica rebuild` take. */
export interface ReplicaCommandOptions {
  /** The database (`opscrew db promote <db>`); needed only when several have a replica. */
  db?: string;
  /** The servers' shells, GitHub and the clock of the waits (each defaults to the real one). */
  services?: ProvisionServices;
}

/**
 * The PostgreSQL service with a standby that `db` names, or the only one when `db` is not given.
 * @throws OpsCrewError `PHASE_PRECONDITION`, changing nothing, when no database has a replica,
 * `db` names none of them, or several have one and `db` is not given.
 */
export function chooseReplica(plan: DeployPlan, db: string | undefined): ReplicatedService {
  const replicated = plan.services.filter(
    (service): service is ReplicatedService =>
      service.enabled && postgresReplica(service) !== undefined,
  );
  const names = replicated.map((service) => service.name);
  if (db !== undefined) {
    const found = replicated.find((service) => service.name === db);
    if (found !== undefined) return found;
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `${db} is no PostgreSQL with a replica in opscrew/plan.yaml. Nothing was changed.`,
      {
        hint:
          names.length > 0
            ? `Name one of ${names.join(", ")}.`
            : "Add `replica` to the database first: see the guide's Read replicas and a standby.",
      },
    );
  }
  const [only, ...more] = replicated;
  if (only !== undefined && more.length === 0) return only;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    only === undefined
      ? "No database in opscrew/plan.yaml has a replica. Nothing was changed."
      : `More than one database has a replica (${names.join(", ")}). Nothing was changed.`,
    {
      hint:
        only === undefined
          ? "Add `replica` to the database first: see the guide's Read replicas and a standby."
          : `Name the database, for example \`npx opscrew db promote ${only.name}\`.`,
    },
  );
}

/**
 * `command` as the user runs it again: the database when they named it, then the app's and the
 * environment's flags.
 */
export async function againCommand(
  deps: Pick<PhaseDeps, "paths">,
  command: string,
  db: string | undefined,
): Promise<string> {
  const flags = await commandFlags(deps.paths.root, deps.paths.environment, deps.paths.app);
  return `${command}${db === undefined ? "" : ` ${db}`}${flags}`;
}

/** A command as an approval shows it: its text, and the SQL on its standard input. */
export function shownCommand(command: ServerCommand): string[] {
  return [
    `  ${command.command}`,
    ...(command.input === undefined
      ? []
      : [
          "  with this SQL on its standard input:",
          ...command.input
            .trimEnd()
            .split("\n")
            .map((line) => `    ${line}`),
        ]),
  ];
}

/**
 * The guard before any data is deleted: `service`'s standby is rebuilt only on the server
 * `deployment.replicas.<db>` records, as the standby or as the fenced old primary, when that is
 * `replica.server` and not the primary's own server. Returns the record.
 * @throws OpsCrewError `PHASE_PRECONDITION` for any other server, before anything is read or
 * deleted.
 */
export function requireClearable(
  plan: DeployPlan,
  service: ReplicatedService,
  again: string,
): ReplicaRecord {
  const { name: db, replica } = service;
  const record = plan.deployment.replicas?.[db];
  if (record === undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `The standby of ${db} on ${serverWords(replica.server)} was never copied, so there is nothing to copy again. Nothing was changed.`,
      { hint: "Run `npx opscrew provision`: it copies the standby the first time." },
    );
  }
  if (record.server !== replica.server || replica.server === primaryServer(service)) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `OpsCrew deletes ${db}'s data only on the server deployment.replicas.${db} records as its standby or its stopped old primary (${serverWords(record.server)}), and ${serverWords(replica.server)} is not that one, or holds the primary. Nothing was changed.`,
      {
        hint: `Set ${db}'s replica.server in opscrew/plan.yaml back to ${record.server}, then run \`${again}\` again.`,
      },
    );
  }
  return record;
}

/** A rebuild, planned: what it runs where, and the lines its approval shows. */
export interface RebuildPlan {
  service: ReplicatedService;
  record: ReplicaRecord;
  copy: StandbyCopy;
  /** The standby's server, and the primary's. */
  standby: string;
  primary: string;
  /** `fence` on the standby's server: set when the record is the fenced old primary. */
  fence?: ServerCommand;
  clear: ServerCommand;
  /** The database's size as the primary was read, when it was. */
  sizeBytes?: number;
  /** The command that runs it again. */
  again: string;
  /** What the approval shows (without the typed name), and what its hash covers. */
  lines: string[];
  /** The commands and servers the hash binds. */
  binding: unknown;
}

/**
 * The rebuild of `service`'s standby, after {@link requireClearable}: its commands and lines;
 * `sizeBytes` is the primary's database size when it was read.
 */
export function planRebuild(
  plan: DeployPlan,
  service: ReplicatedService,
  again: string,
  sizeBytes?: number,
): RebuildPlan {
  const record = requireClearable(plan, service, again);
  const { name: db, replica } = service;
  const target = { app: plan.app.name, db };
  const copy = standbyCopyOf(plan, service);
  const standby = replica.server;
  const primary = primaryServer(service);
  const fenced =
    record.fencedAt === undefined
      ? undefined
      : fence({ ...target, pooler: postgresPooler(service) });
  const clear = clearStandby(target);
  const { onPrimary, onStandby } = copyStandby(copy);
  const [s, p] = [serverWords(standby), serverWords(primary)];
  const lines = [
    `The standby of ${db} on ${s} is copied again from ${db} on ${p}${sizeBytes === undefined ? "" : ` (${sizeText(sizeBytes)})`}, over the private network. ${db} on ${p} keeps running.`,
    ...(record.fencedAt === undefined
      ? [`Everything in ${db}'s data folder on ${s} is deleted first.`]
      : [
          `${s} holds ${db}'s old primary, stopped since a promotion (${record.fencedAt}). Its data is deleted first, with the writes the standby never got before the promotion: to keep them, copy its folder first, as the guide shows.`,
          `On ${s}, as deploy (stops ${db} again, with its restart off):`,
          ...shownCommand(fenced as ServerCommand),
        ]),
    `On ${s}, as deploy (stops ${db} and deletes everything in its data folder /srv/data/${plan.app.name}/${db}):`,
    ...shownCommand(clear),
    `On ${p}, as deploy (drops the replication slot ${copy.slot} when no standby uses it):`,
    ...shownCommand(onPrimary),
    `On ${s}, as deploy (copies ${db} with pg_basebackup in a one-off container of the same image, logged in as replicator with the password the container reads from its env file, then starts ${db} on the copy):`,
    ...shownCommand(onStandby),
    `Then OpsCrew waits up to ${STREAMING_WAIT_MS / 60_000} minutes for the standby to stream, and records it in deployment.replicas.${db} in opscrew/plan.yaml.`,
  ];
  return {
    service,
    record,
    copy,
    standby,
    primary,
    ...(fenced === undefined ? {} : { fence: fenced }),
    clear,
    ...(sizeBytes === undefined ? {} : { sizeBytes }),
    again,
    lines,
    binding: {
      rebuild: db,
      standby,
      primary,
      commands: [
        ...(fenced === undefined ? [] : [{ server: standby, command: fenced }]),
        { server: standby, command: clear },
        { server: primary, command: onPrimary },
        { server: standby, command: onStandby },
      ],
    },
  };
}

/** What {@link runRebuild} reaches the servers with. */
export interface RebuildSteps {
  shell: (server: string) => Promise<MoveShell>;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
}

/** Runs `command` on `shell`, audited as `action`, or stops saying what failed and how to resume. */
export async function auditedStep(
  deps: PhaseDeps,
  shell: MoveShell,
  command: ServerCommand,
  what: { action: string; failed: string; again: string },
): Promise<void> {
  const result = await shell.remote.run(command.command, {
    ...(command.input === undefined ? {} : { input: command.input }),
    timeoutMs: 5 * 60_000,
  });
  const failed = result.exitCode !== 0 || result.timedOut === true;
  await deps.audit.append({
    kind: "remote-exec",
    actor: "opscrew",
    action: what.action,
    phase: "provision",
    target: `server ${shell.name}`,
    decision: failed ? "refused" : "approved",
    ...(failed ? { detail: `failed with exit code ${result.exitCode}` } : {}),
  });
  if (!failed) return;
  throw new OpsCrewError(
    "COMMAND_FAILED",
    `${what.failed} on ${serverWords(shell.name)}${failureDetail(result, deps.redactor)}.`,
    {
      hint: `Check that ${serverWords(shell.name)} is on and reachable, then run \`${what.again}\` again.`,
    },
  );
}

/**
 * The approved rebuild `rebuild`: on the standby's server `fence` (an old primary) and
 * `clearStandby`, then the copy and the wait (`copyAndWait`), each audited; then `plan` with the
 * standby recorded without `fencedAt`, written to `opscrew/plan.yaml` and returned.
 * @throws OpsCrewError `COMMAND_FAILED` when a step fails or the standby does not stream in time.
 */
export async function runRebuild(
  deps: PhaseDeps,
  plan: DeployPlan,
  rebuild: RebuildPlan,
  steps: RebuildSteps,
): Promise<DeployPlan> {
  const { service, copy, again } = rebuild;
  const db = service.name;
  const standby = await steps.shell(rebuild.standby);
  const primary = await steps.shell(rebuild.primary);
  deps.reporter.step(`Emptying the standby of ${db} on ${serverWords(standby.name)}`);
  if (rebuild.fence !== undefined) {
    await auditedStep(deps, standby, rebuild.fence, {
      action: `fence the old primary ${db} before its rebuild`,
      failed: `Could not stop the old primary ${db}`,
      again,
    });
  }
  await auditedStep(deps, standby, rebuild.clear, {
    action: `delete the data of ${db}'s standby for its rebuild`,
    failed: `Could not empty the data folder of ${db}`,
    again,
  });
  const record = await copyAndWait(
    {
      deps,
      copy,
      primary,
      standby,
      ...(rebuild.sizeBytes === undefined ? {} : { sizeBytes: rebuild.sizeBytes }),
      phase: "provision",
      again,
      sleep: steps.sleep,
      now: steps.now,
    },
    replicaMajor(service),
  );
  const next = withReplicaRecord(plan, db, record);
  await writePlanIfChanged(deps, next);
  await deps.audit.append({
    kind: "phase",
    actor: "opscrew",
    action: `record the rebuilt standby of ${db}`,
    phase: "provision",
    target: `server ${rebuild.standby}`,
    detail: `it streams from ${rebuild.primary}; PostgreSQL ${record.major}`,
  });
  deps.reporter.success(
    `The standby of ${db} on ${serverWords(rebuild.standby)} was copied again and streams from ${serverWords(rebuild.primary)}.`,
  );
  return next;
}

/** The shells and waits of `services` (each defaulting to the real one). */
export function rebuildSteps(
  deps: PhaseDeps,
  plan: DeployPlan,
  services: Pick<ProvisionServices, "remote" | "sleep" | "now">,
): RebuildSteps {
  return {
    shell: (server) => moveShell(deps, plan, services, server),
    sleep: services.sleep ?? realSleep,
    now: services.now ?? Date.now,
  };
}

/**
 * `opscrew db replica rebuild [<db>]` on the environment `deps` belong to: the standby checked
 * ({@link requireClearable}), the primary read (the copy's size), one `remote-exec` approval with
 * `allowDestroy` and the standby's server name typed, then {@link runRebuild}. Returns the plan as
 * written.
 * @throws OpsCrewError `PHASE_PRECONDITION` for a refusal (nothing changed), `APPROVAL_REFUSED`
 * when not approved (nothing changed), `COMMAND_FAILED` when a read or step fails.
 */
export async function rebuildReplica(
  deps: PhaseDeps,
  options: ReplicaCommandOptions = {},
): Promise<DeployPlan> {
  const services = options.services ?? {};
  const plan = await readArtifact("plan", deps.paths.files.plan);
  if (!hasDeployment(plan)) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `${checkEnvironmentKey(plan)} is not deployed, so it has no standby to copy again. Nothing was changed.`,
      { hint: "Run `npx opscrew provision` first." },
    );
  }
  const service = chooseReplica(plan, options.db);
  const again = await againCommand(deps, REBUILD_COMMAND, options.db);
  requireClearable(plan, service, again);
  const steps = rebuildSteps(deps, plan, services);
  const primary = await steps.shell(primaryServer(service));
  const reading = await readPrimary(primary, standbyCopyOf(plan, service));
  const rebuild = planRebuild(plan, service, again, reading.databaseBytes);
  const hash = sha256Hex(
    canonicalJson({
      app: plan.app.name,
      environment: deps.paths.environment,
      ...(rebuild.binding as object),
    }),
  );
  const approval = await deps.approvals.request({
    kind: "remote-exec",
    title: `Copy the standby of ${service.name} on ${serverWords(rebuild.standby)} again, deleting its data there`,
    details: [
      ...rebuild.lines,
      `Typing ${rebuild.standby} approves it.`,
      `Rebuild hash: ${hash}`,
    ].join("\n"),
    planHash: hash,
    allowDestroy: true,
    confirmPhrase: rebuild.standby,
  });
  if (!approval.approved) {
    throw typedApprovalRefused(
      `The standby of ${service.name} was not copied again`,
      approval.reason,
      again,
      rebuild.standby,
      hash,
    );
  }
  return runRebuild(deps, plan, rebuild, steps);
}
