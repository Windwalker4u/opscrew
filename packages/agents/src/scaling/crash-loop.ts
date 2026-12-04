/**
 * One-Time Crash-Loop Auto-Rollback Policy Evaluator (Feature 058).
 *
 * Pure policy evaluation library: validates post-deploy restart observations, resolves the
 * rollback target from the declared release source (`opscrew-<env>-previous` or recorded digest),
 * checks deterministic release/migration markers, and emits a one-time rollback decision that
 * disarms the controller until the owner re-arms it and requests feature 019's deploy pause.
 *
 * Installing/running a controller on a target, credential isolation, host-plan approvals, and
 * alerting transport are intentionally out of scope here and follow the controller ADR.
 */
import type { AuditLog } from "@opscrew/contracts";
import { canonicalJson, sha256Hex } from "@opscrew/core";
import {
  type CrashLoopRollbackPolicy,
  type CrashLoopRollbackPolicyInput,
  CrashLoopRollbackPolicySchema,
  imageRepositoryOf,
  type PinnedReleaseDigest,
  PinnedReleaseDigestSchema,
  previousReleaseTag,
} from "@opscrew/plan-schema";
import { z } from "zod";

/** Computes the canonical SHA-256 hash of a crash-loop rollback policy. */
export function crashLoopPolicyHash(policy: CrashLoopRollbackPolicyInput): string {
  const valid = CrashLoopRollbackPolicySchema.parse(policy);
  return sha256Hex(canonicalJson(valid));
}

const MigrationRecordHashSchema = z
  .string()
  .regex(/^[0-9a-f]{64}$/, "must be a 64-character lowercase SHA-256 hex digest");

/**
 * Per-release markers (feature 0028 D9, ADR 0042 D7 & decided point 2) used to determine schema
 * compatibility deterministically.
 *
 * Compatibility is established when:
 * - both releases carry a recorded 0028 D9 migration record digest (`currentMigrationRecord` and
 *   `previousMigrationRecord`) and they are identical (whatever the release command did, since
 *   rollback runs no release command), OR
 * - neither a release command nor migrations ran (`releaseCommandRanSincePrevious === false &&
 *   migrationsRanSincePrevious === false`) and no conflicting migration records exist.
 *
 * Tools without migration records stay unknown when a release command ran, so the controller stops
 * and alerts the owner.
 */
export const ReleaseSchemaMarkersSchema = z.strictObject({
  /** True if a release command ran since the previous known-good release; false if none ran. */
  releaseCommandRanSincePrevious: z.boolean().optional(),
  /** True if database migrations ran since the previous known-good release; false if none ran. */
  migrationsRanSincePrevious: z.boolean().optional(),
  /** SHA-256 hex digest of the running release's 0028 D9 migration record, when present. */
  currentMigrationRecord: MigrationRecordHashSchema.optional(),
  /** SHA-256 hex digest of the previous release's 0028 D9 migration record, when present. */
  previousMigrationRecord: MigrationRecordHashSchema.optional(),
});
export type ReleaseSchemaMarkers = z.infer<typeof ReleaseSchemaMarkersSchema>;

/** Live post-deploy observation inspected for a single release. */
export const CrashLoopObservationSchema = z.strictObject({
  /** Immutable digest of the currently deployed release (`<repo>@sha256:<64 hex>`). */
  releaseDigest: PinnedReleaseDigestSchema,
  /** True only when the release passed its initial deploy health check before crashing. */
  initialHealthCheckPassed: z.boolean(),
  /** Epoch ms when the release finished deploying. */
  deployedAtMs: z.number().finite().nonnegative(),
  /** Observed container restart count since deploy. */
  restartCount: z.number().int().nonnegative(),
  /** Deterministic per-release schema/migration markers. */
  releaseMarkers: ReleaseSchemaMarkersSchema,
});
export type CrashLoopObservation = z.infer<typeof CrashLoopObservationSchema>;

/**
 * Candidate previous release digests read from OpsCrew's declared sources.
 * Raw strings are validated against {@link PinnedReleaseDigestSchema} during evaluation so
 * unpinned or malformed references (such as `attacker/image:latest`) fail closed.
 */
export interface CrashLoopReleaseSources {
  /** Image resolved from `opscrew-<env>-previous` in GHCR (ADR 0023 D4). */
  previousTagImage?: string;
  /** Image resolved from OpsCrew's recorded previous deployment digest. */
  recordedDigestImage?: string;
}

/** Persistent controller state tracking armed/disarmed status and consumed release rollbacks. */
export const CrashLoopControllerStateSchema = z.strictObject({
  /** Once true after an automatic rollback, the controller stops until the owner re-arms it. */
  disarmed: z.boolean().default(false),
  disarmedReason: z.string().min(1).optional(),
  rolledBackReleases: z.array(PinnedReleaseDigestSchema).default([]),
});
export type CrashLoopControllerState = z.infer<typeof CrashLoopControllerStateSchema>;
export type CrashLoopControllerStateInput = z.input<typeof CrashLoopControllerStateSchema>;

export type CrashLoopDecision =
  | { action: "noop"; reason: string }
  | {
      action: "disarmed";
      reason: string;
      alertOwner: true;
      alertMessage: string;
    }
  | {
      action: "already-rolled-back";
      reason: string;
      alertOwner: true;
      alertMessage: string;
    }
  | {
      action: "stop-invalid-target";
      reason: string;
      alertOwner: true;
      alertMessage: string;
    }
  | {
      action: "stop-schema-unknown";
      reason: string;
      alertOwner: true;
      alertMessage: string;
    }
  | {
      action: "rollback-once";
      fromDigest: PinnedReleaseDigest;
      toDigest: PinnedReleaseDigest;
      /** Declared source that supplied `toDigest` (e.g. `opscrew-prod-previous`). */
      resolvedFrom: string;
      /** Executes through feature 019's rollback workflow path (no release command, no DB step). */
      rollbackPath: "019-rollback";
      runReleaseCommand: false;
      databaseStep: "keep";
      keepServers: true;
      keepDataVolumes: true;
      touchDatabase: false;
      /** Requests feature 019's deploy pause (`reason: "rollback"`) so pushes don't re-deploy the crashing commit. */
      deployPause: { reason: "rollback"; image: PinnedReleaseDigest };
      /** Disarms the controller for this environment until the owner explicitly re-arms it. */
      disarmController: true;
      nextState: CrashLoopControllerState;
      alertOwner: true;
      alertMessage: string;
      reason: string;
    };

/**
 * Deterministically evaluates whether a post-deploy crash loop qualifies for a one-time automatic
 * rollback, resolving the target from `policy.previousReleaseSource` and checking deterministic
 * release/migration markers.
 */
export function evaluateCrashLoopRollback(
  policy: CrashLoopRollbackPolicyInput,
  state: CrashLoopControllerStateInput,
  observation: CrashLoopObservation,
  sources: CrashLoopReleaseSources,
  nowMs: number,
): CrashLoopDecision {
  const valid = CrashLoopRollbackPolicySchema.parse(policy);

  if (typeof nowMs !== "number" || !Number.isFinite(nowMs) || nowMs < 0) {
    return {
      action: "noop",
      reason: "Current timestamp (nowMs) is not finite; taking no action.",
    };
  }

  const parsedState = CrashLoopControllerStateSchema.safeParse(state);
  if (!parsedState.success) {
    return {
      action: "noop",
      reason: `Invalid crash-loop controller state: ${parsedState.error.issues.map((i) => `${i.path.join(".") || "state"}: ${i.message}`).join("; ")}.`,
    };
  }
  const validState = parsedState.data;

  const parsedObs = CrashLoopObservationSchema.safeParse(observation);
  if (!parsedObs.success) {
    return {
      action: "noop",
      reason: `Invalid crash-loop observation: ${parsedObs.error.issues.map((i) => `${i.path.join(".") || "observation"}: ${i.message}`).join("; ")}.`,
    };
  }
  const validObs = parsedObs.data;

  if (!validObs.initialHealthCheckPassed) {
    return {
      action: "noop",
      reason:
        "Release did not pass initial health check; handled by deploy switch rather than crash-loop rollback.",
    };
  }

  const elapsedMs = nowMs - validObs.deployedAtMs;
  if (
    !Number.isFinite(elapsedMs) ||
    elapsedMs < 0 ||
    elapsedMs > valid.observationWindowSeconds * 1000
  ) {
    return {
      action: "noop",
      reason: `Outside post-deploy observation window (${valid.observationWindowSeconds}s).`,
    };
  }

  if (validObs.restartCount < valid.restartThreshold) {
    return {
      action: "noop",
      reason: `Restart count (${validObs.restartCount}) is below threshold (${valid.restartThreshold}).`,
    };
  }

  // Never chain automatic rollbacks (B -> A -> Z): stay disarmed until owner re-arms.
  if (validState.disarmed) {
    const alertMessage = `Crash-loop auto-rollback for ${valid.app} (${valid.environment}) is disarmed after an earlier automatic rollback (${validState.disarmedReason ?? "awaiting owner review"}). Release ${validObs.releaseDigest} crossed ${valid.restartThreshold} restarts; manual intervention is required.`;
    return {
      action: "disarmed",
      reason: "Controller is disarmed until the owner re-arms it.",
      alertOwner: true,
      alertMessage,
    };
  }

  if (validState.rolledBackReleases.includes(validObs.releaseDigest)) {
    const alertMessage = `Release ${validObs.releaseDigest} of ${valid.app} (${valid.environment}) is still crashing after its one-time automatic rollback; controller stopped to avoid a rollback loop. Manual intervention required.`;
    return {
      action: "already-rolled-back",
      reason: "One-time automatic rollback already used for this release digest.",
      alertOwner: true,
      alertMessage,
    };
  }

  // Resolve target strictly from the declared previousReleaseSource.
  const sourceLabel =
    valid.previousReleaseSource === "opscrew-previous-tag"
      ? previousReleaseTag(valid.environment)
      : "recorded-digest";
  const rawTarget =
    valid.previousReleaseSource === "opscrew-previous-tag"
      ? sources.previousTagImage
      : sources.recordedDigestImage;

  if (rawTarget === undefined) {
    const alertMessage = `Release ${validObs.releaseDigest} of ${valid.app} (${valid.environment}) crossed ${valid.restartThreshold} restarts, but no previous known-good release digest was found in ${sourceLabel}. Controller stopped without changes.`;
    return {
      action: "stop-invalid-target",
      reason: `No previous release digest available from ${sourceLabel}.`,
      alertOwner: true,
      alertMessage,
    };
  }

  const parsedTarget = PinnedReleaseDigestSchema.safeParse(rawTarget);
  if (!parsedTarget.success) {
    const alertMessage = `Release ${validObs.releaseDigest} of ${valid.app} (${valid.environment}) crossed ${valid.restartThreshold} restarts, but the candidate target from ${sourceLabel} is not a pinned @sha256: digest. Controller stopped without changes.`;
    return {
      action: "stop-invalid-target",
      reason: `Candidate target from ${sourceLabel} is not a valid pinned @sha256: digest.`,
      alertOwner: true,
      alertMessage,
    };
  }
  const toDigest = parsedTarget.data;

  if (imageRepositoryOf(toDigest) !== imageRepositoryOf(validObs.releaseDigest)) {
    const alertMessage = `Release ${validObs.releaseDigest} of ${valid.app} (${valid.environment}) crossed ${valid.restartThreshold} restarts, but the candidate target from ${sourceLabel} (${toDigest}) belongs to a different image repository. Controller stopped without changes.`;
    return {
      action: "stop-invalid-target",
      reason: `Candidate target repository (${imageRepositoryOf(toDigest)}) does not match ${imageRepositoryOf(validObs.releaseDigest)}.`,
      alertOwner: true,
      alertMessage,
    };
  }

  if (toDigest === validObs.releaseDigest) {
    const alertMessage = `Release ${validObs.releaseDigest} of ${valid.app} (${valid.environment}) crossed ${valid.restartThreshold} restarts, but ${sourceLabel} points to the same digest. Controller stopped without changes.`;
    return {
      action: "stop-invalid-target",
      reason: `${sourceLabel} points to the currently crashing digest.`,
      alertOwner: true,
      alertMessage,
    };
  }

  // Deterministic schema compatibility check (ADR 0042 D7 & decided point 2):
  // compatible when the 0028 D9 migration record is identical across both releases (whatever the
  // release command did, since rollback runs no release command), or when neither a release command
  // nor migrations ran and no conflicting migration records exist.
  const {
    releaseCommandRanSincePrevious,
    migrationsRanSincePrevious,
    currentMigrationRecord,
    previousMigrationRecord,
  } = validObs.releaseMarkers;
  const hasBothRecords =
    currentMigrationRecord !== undefined && previousMigrationRecord !== undefined;
  const recordsMatch = hasBothRecords && currentMigrationRecord === previousMigrationRecord;
  const recordsDiffer = hasBothRecords && currentMigrationRecord !== previousMigrationRecord;
  const noReleaseOrMigrationRan =
    releaseCommandRanSincePrevious === false && migrationsRanSincePrevious === false;
  const schemaCompatible = !recordsDiffer && (recordsMatch || noReleaseOrMigrationRan);
  if (!schemaCompatible) {
    const why = recordsDiffer
      ? "the migration record changed between the previous and running release"
      : currentMigrationRecord !== undefined || previousMigrationRecord !== undefined
        ? "only one of the two releases carries a migration record"
        : releaseCommandRanSincePrevious === true || migrationsRanSincePrevious === true
          ? "a release command or database migration ran since the previous release without matching migration records"
          : "per-release migration/release-command markers are absent or incomplete";
    const alertMessage = `Release ${validObs.releaseDigest} of ${valid.app} (${valid.environment}) crossed ${valid.restartThreshold} restarts, but schema compatibility with ${toDigest} cannot be established because ${why}. Controller stopped without rolling back; inspect logs and run \`opscrew rollback\` manually if safe.`;
    return {
      action: "stop-schema-unknown",
      reason: `Schema compatibility not established: ${why}.`,
      alertOwner: true,
      alertMessage,
    };
  }

  const nextState: CrashLoopControllerState = {
    disarmed: true,
    disarmedReason: `rolled back ${validObs.releaseDigest} to ${toDigest}`,
    rolledBackReleases: [...validState.rolledBackReleases, validObs.releaseDigest],
  };
  const alertMessage = `Automatically rolled ${valid.app} (${valid.environment}) back once from ${validObs.releaseDigest} to ${toDigest} (from ${sourceLabel}) via feature 019 rollback (no release command, database kept) after ${validObs.restartCount} restarts within ${valid.observationWindowSeconds}s. Automatic deploys are paused (reason: rollback) and crash-loop auto-rollback is now disarmed until you re-arm it.`;

  return {
    action: "rollback-once",
    fromDigest: validObs.releaseDigest,
    toDigest,
    resolvedFrom: sourceLabel,
    rollbackPath: "019-rollback",
    runReleaseCommand: false,
    databaseStep: "keep",
    keepServers: true,
    keepDataVolumes: true,
    touchDatabase: false,
    deployPause: { reason: "rollback", image: toDigest },
    disarmController: true,
    nextState,
    alertOwner: true,
    alertMessage,
    reason: `Release crossed ${valid.restartThreshold} restarts within ${valid.observationWindowSeconds}s; rolling back once to ${toDigest} via 019 rollback path, pausing deploys, and disarming controller.`,
  };
}

/**
 * Appends a crash-loop rollback action or refusal/stop to OpsCrew's audit log.
 * No-op evaluations are intentionally not logged so the audit log stays signal-only.
 */
export async function recordCrashLoopAudit(
  audit: AuditLog,
  policy: CrashLoopRollbackPolicy,
  decision: CrashLoopDecision,
): Promise<void> {
  if (decision.action === "noop") return;
  await audit.append({
    kind: "provider-call",
    actor: "opscrew",
    action: `crash-loop:${decision.action}`,
    target: `${policy.app}:${policy.environment}`,
    decision: decision.action === "rollback-once" ? "allow" : "deny",
    detail: decision.reason,
  });
}
