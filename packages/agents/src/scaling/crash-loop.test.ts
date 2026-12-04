import type { AuditLog } from "@opscrew/contracts";
import {
  type CrashLoopRollbackPolicyInput,
  CrashLoopRollbackPolicySchema,
} from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import {
  type CrashLoopObservation,
  crashLoopPolicyHash,
  evaluateCrashLoopRollback,
  recordCrashLoopAudit,
} from "./crash-loop";

const REPO = "ghcr.io/acme/shop";
const PREV_DIGEST = `${REPO}@sha256:${"a".repeat(64)}`;
const BAD_DIGEST = `${REPO}@sha256:${"b".repeat(64)}`;
const THIRD_DIGEST = `${REPO}@sha256:${"c".repeat(64)}`;

function basePolicy(
  overrides: Partial<CrashLoopRollbackPolicyInput> = {},
): CrashLoopRollbackPolicyInput {
  return {
    app: "shop",
    environment: "prod",
    restartThreshold: 3,
    observationWindowSeconds: 300,
    previousReleaseSource: "opscrew-previous-tag",
    ...overrides,
  };
}

function baseObservation(overrides: Partial<CrashLoopObservation> = {}): CrashLoopObservation {
  return {
    releaseDigest: BAD_DIGEST,
    initialHealthCheckPassed: true,
    deployedAtMs: 1_000_000,
    restartCount: 3,
    releaseMarkers: {
      releaseCommandRanSincePrevious: false,
      migrationsRanSincePrevious: false,
    },
    ...overrides,
  };
}

describe("058 crash-loop auto-rollback policy evaluator (Wave B)", () => {
  it("computes deterministic policy hash that changes when bounds change", () => {
    expect(crashLoopPolicyHash(basePolicy())).toBe(crashLoopPolicyHash(basePolicy()));
    expect(crashLoopPolicyHash(basePolicy())).not.toBe(
      crashLoopPolicyHash(basePolicy({ restartThreshold: 5 })),
    );
  });

  it("resolves target from declared source, rejects unpinned/foreign targets, and checks deterministic markers", () => {
    const policy = basePolicy({ previousReleaseSource: "opscrew-previous-tag" });
    const now = 1_120_000;

    // Unpinned floating tag ("attacker/image:latest") -> stop-invalid-target
    const unpinned = evaluateCrashLoopRollback(
      policy,
      { disarmed: false, rolledBackReleases: [] },
      baseObservation(),
      { previousTagImage: "attacker/image:latest" },
      now,
    );
    expect(unpinned).toMatchObject({ action: "stop-invalid-target", alertOwner: true });

    // Cross-repository pinned digest -> stop-invalid-target
    const foreign = evaluateCrashLoopRollback(
      policy,
      { disarmed: false, rolledBackReleases: [] },
      baseObservation(),
      { previousTagImage: `ghcr.io/evil/other@sha256:${"a".repeat(64)}` },
      now,
    );
    expect(foreign).toMatchObject({ action: "stop-invalid-target", alertOwner: true });

    // Ignores recordedDigestImage when previousReleaseSource is opscrew-previous-tag
    const wrongSource = evaluateCrashLoopRollback(
      policy,
      { disarmed: false, rolledBackReleases: [] },
      baseObservation(),
      { recordedDigestImage: PREV_DIGEST },
      now,
    );
    expect(wrongSource).toMatchObject({ action: "stop-invalid-target", alertOwner: true });

    // Release command or migration ran -> stop-schema-unknown
    const migrated = evaluateCrashLoopRollback(
      policy,
      { disarmed: false, rolledBackReleases: [] },
      baseObservation({
        releaseMarkers: {
          releaseCommandRanSincePrevious: true,
          migrationsRanSincePrevious: false,
        },
      }),
      { previousTagImage: PREV_DIGEST },
      now,
    );
    expect(migrated).toMatchObject({ action: "stop-schema-unknown", alertOwner: true });

    // Missing/unknown markers -> stop-schema-unknown
    const missingMarkers = evaluateCrashLoopRollback(
      policy,
      { disarmed: false, rolledBackReleases: [] },
      baseObservation({ releaseMarkers: {} }),
      { previousTagImage: PREV_DIGEST },
      now,
    );
    expect(missingMarkers).toMatchObject({ action: "stop-schema-unknown", alertOwner: true });
  });

  it("decides schema compatibility from 0028 D9 migration records (ADR 0042 point 2)", () => {
    const policy = basePolicy({ previousReleaseSource: "recorded-digest" });
    const now = 1_120_000;
    const RECORD_A = "1".repeat(64);
    const RECORD_B = "2".repeat(64);

    // Identical migration records -> compatible even when releaseCommandRanSincePrevious is true
    const sameRecord = evaluateCrashLoopRollback(
      policy,
      { disarmed: false, rolledBackReleases: [] },
      baseObservation({
        releaseMarkers: {
          releaseCommandRanSincePrevious: true,
          currentMigrationRecord: RECORD_A,
          previousMigrationRecord: RECORD_A,
        },
      }),
      { recordedDigestImage: PREV_DIGEST },
      now,
    );
    expect(sameRecord).toMatchObject({
      action: "rollback-once",
      toDigest: PREV_DIGEST,
      resolvedFrom: "recorded-digest",
    });

    // Different migration records -> stop-schema-unknown (even if booleans say false)
    const changedRecord = evaluateCrashLoopRollback(
      policy,
      { disarmed: false, rolledBackReleases: [] },
      baseObservation({
        releaseMarkers: {
          releaseCommandRanSincePrevious: false,
          migrationsRanSincePrevious: false,
          currentMigrationRecord: RECORD_B,
          previousMigrationRecord: RECORD_A,
        },
      }),
      { recordedDigestImage: PREV_DIGEST },
      now,
    );
    expect(changedRecord).toMatchObject({ action: "stop-schema-unknown", alertOwner: true });

    // Only one release has a migration record -> stop-schema-unknown
    const oneSided = evaluateCrashLoopRollback(
      policy,
      { disarmed: false, rolledBackReleases: [] },
      baseObservation({
        releaseMarkers: {
          releaseCommandRanSincePrevious: true,
          currentMigrationRecord: RECORD_A,
        },
      }),
      { recordedDigestImage: PREV_DIGEST },
      now,
    );
    expect(oneSided).toMatchObject({ action: "stop-schema-unknown", alertOwner: true });
  });

  it("rolls back once via 019 path, requests rollback deploy pause, and disarms controller to prevent chaining (B->A->Z)", () => {
    const policy = basePolicy();
    const now = 1_120_000;

    const first = evaluateCrashLoopRollback(
      policy,
      { disarmed: false, rolledBackReleases: [] },
      baseObservation(),
      { previousTagImage: PREV_DIGEST },
      now,
    );
    expect(first).toMatchObject({
      action: "rollback-once",
      fromDigest: BAD_DIGEST,
      toDigest: PREV_DIGEST,
      resolvedFrom: "opscrew-prod-previous",
      rollbackPath: "019-rollback",
      runReleaseCommand: false,
      databaseStep: "keep",
      keepServers: true,
      keepDataVolumes: true,
      touchDatabase: false,
      deployPause: { reason: "rollback", image: PREV_DIGEST },
      disarmController: true,
      alertOwner: true,
    });
    if (first.action !== "rollback-once") throw new Error("expected rollback-once");

    // Second crash (even on a DIFFERENT release digest, e.g. A crashing -> Z) is blocked because
    // the controller disarmed itself until the owner explicitly re-arms it!
    const chained = evaluateCrashLoopRollback(
      policy,
      first.nextState,
      baseObservation({ releaseDigest: PREV_DIGEST }),
      { previousTagImage: THIRD_DIGEST },
      now + 10_000,
    );
    expect(chained).toMatchObject({ action: "disarmed", alertOwner: true });

    // Even if re-armed manually, the same digest BAD_DIGEST cannot roll back a second time
    const repeatSame = evaluateCrashLoopRollback(
      policy,
      { disarmed: false, rolledBackReleases: first.nextState.rolledBackReleases },
      baseObservation({ releaseDigest: BAD_DIGEST }),
      { previousTagImage: PREV_DIGEST },
      now + 20_000,
    );
    expect(repeatSame).toMatchObject({ action: "already-rolled-back", alertOwner: true });
  });

  it("returns noop for NaN timestamps, failed initial health check, outside window, or below threshold, and skips noop audits", async () => {
    const policy = CrashLoopRollbackPolicySchema.parse(basePolicy());
    const state = { disarmed: false, rolledBackReleases: [] };
    const sources = { previousTagImage: PREV_DIGEST };

    // NaN deployedAtMs (10 days later) -> noop
    const nanDeployed = evaluateCrashLoopRollback(
      policy,
      state,
      baseObservation({ deployedAtMs: Number.NaN }),
      sources,
      1_000_000 + 10 * 86_400_000,
    );
    expect(nanDeployed.action).toBe("noop");

    // NaN nowMs -> noop
    expect(
      evaluateCrashLoopRollback(policy, state, baseObservation(), sources, Number.NaN).action,
    ).toBe("noop");

    // Outside observation window -> noop
    expect(
      evaluateCrashLoopRollback(policy, state, baseObservation(), sources, 1_500_000).action,
    ).toBe("noop");

    // Initial health check failed -> noop
    expect(
      evaluateCrashLoopRollback(
        policy,
        state,
        baseObservation({ initialHealthCheckPassed: false }),
        sources,
        1_100_000,
      ).action,
    ).toBe("noop");

    // Audit log skips noops and records actions/stops
    const entries: Array<Parameters<AuditLog["append"]>[0]> = [];
    const audit: AuditLog = {
      append: async (e) => {
        entries.push(e);
      },
    };
    await recordCrashLoopAudit(audit, policy, nanDeployed);
    expect(entries).toHaveLength(0);
    const stop = evaluateCrashLoopRollback(
      policy,
      state,
      baseObservation({ releaseMarkers: {} }),
      sources,
      1_100_000,
    );
    await recordCrashLoopAudit(audit, policy, stop);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      action: "crash-loop:stop-schema-unknown",
      decision: "deny",
    });
  });
});
