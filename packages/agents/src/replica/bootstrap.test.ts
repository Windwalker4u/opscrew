/**
 * The standby's copy (057, plan 17. and 18.): the look at whether the deploy turned replication
 * on, the copy on both servers with each step audited, the wait for `streaming` (10 minutes) and
 * the record it returns.
 */
import { fakeSecret } from "@opscrew/core/testing";
import { type DeployPlan, DeployPlanSchema, type PlanService } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { replicaWorld } from "./__fixtures__/world";
import {
  type CopyRun,
  copyAndWait,
  primaryReady,
  type ReplicatedService,
  readyCheck,
  replicaMajor,
  STREAMING_WAIT_MS,
  standbyCopyOf,
  waitForStreaming,
  withReplicaRecord,
} from "./bootstrap";
import { copyStandby } from "./commands";

type World = Awaited<ReturnType<typeof replicaWorld>>;

function db(plan: DeployPlan): ReplicatedService {
  const service = plan.services.find((s) => s.name === "db") as PlanService;
  if (service.replica === undefined) throw new Error("db has no replica");
  return service as ReplicatedService;
}

function copyRun(w: World): CopyRun {
  return {
    deps: w.deps,
    copy: standbyCopyOf(w.plan, db(w.plan)),
    primary: { name: "data", remote: w.servers.data },
    standby: { name: "standby", remote: w.servers.standby },
    sizeBytes: 52_428_800,
    phase: "provision",
    again: "opscrew provision",
    fromScratch: false,
    sleep: w.services.sleep as CopyRun["sleep"],
    now: w.services.now as CopyRun["now"],
  };
}

describe("what the copy copies", () => {
  it("names the database, the standby's server, its slot and the primary's private address", async () => {
    const w = await replicaWorld();
    expect(standbyCopyOf(w.plan, db(w.plan))).toEqual({
      app: "shop",
      db: "db",
      server: "standby",
      slot: "opscrew_standby",
      primary: w.primaryAddress,
    });
    expect(w.primaryAddress).toMatch(/^10\.2\d\d\.\d+\.\d+$/);
    expect(replicaMajor({ version: "17" })).toBe(17);
    expect(replicaMajor({ version: "16.4" })).toBe(16);
  });
});

describe("the look at the primary before the copy", () => {
  it("asks psql, read-only, for OpsCrew's hba file and the replicator's replication right", async () => {
    const w = await replicaWorld();
    const copy = standbyCopyOf(w.plan, db(w.plan));
    expect(readyCheck(copy).input).toBe(
      "SELECT current_setting('hba_file') = '/etc/opscrew/pg_hba.conf' AND EXISTS (SELECT FROM pg_roles WHERE rolname = 'replicator' AND rolreplication);\n",
    );
    const shell = { name: "data", remote: w.servers.data };
    await expect(primaryReady(shell, copy)).resolves.toBe(false);
    w.servers.data.ready = true;
    await expect(primaryReady(shell, copy)).resolves.toBe(true);
    w.servers.data.fail = /hba_file/;
    await expect(primaryReady(shell, copy)).resolves.toBe(false);
  });

  it("stops when the server does not answer over SSH", async () => {
    const w = await replicaWorld();
    const copy = standbyCopyOf(w.plan, db(w.plan));
    const remote = {
      host: "203.0.113.30",
      run: async () => ({ exitCode: 255, stdout: "", stderr: "Connection refused" }),
    };
    await expect(primaryReady({ name: "data", remote }, copy)).rejects.toMatchObject({
      code: "COMMAND_FAILED",
      message: "OpsCrew could not reach server data over SSH to read its database.",
    });
  });
});

describe("copyAndWait", () => {
  it("drops an unused slot on the primary, copies on the standby, then waits for streaming", async () => {
    const w = await replicaWorld();
    w.servers.data.ready = true;
    w.servers.data.slot = { active: false, walStatus: "extended" };
    w.servers.data.catchupReadings = 2;
    const run = copyRun(w);
    const record = await copyAndWait(run, 17);
    expect(record).toEqual({ server: "standby", major: 17 });

    const commands = copyStandby(run.copy);
    // The primary: the slot dropped first, then read until the standby streams.
    expect(w.servers.data.calls[0]).toEqual(commands.onPrimary);
    expect(
      w.servers.data.calls.slice(1).every((c) => c.input?.includes("pg_stat_replication")),
    ).toBe(true);
    expect(w.servers.data.calls).toHaveLength(4);
    expect(w.servers.standby.calls).toEqual([{ command: commands.onStandby.command }]);
    expect(w.slept).toEqual([5000, 5000]);
    expect(w.servers.data.slot).toEqual({ active: true, walStatus: "reserved" });

    expect(w.deps.audit.entries).toEqual([
      expect.objectContaining({
        kind: "remote-exec",
        action: "drop the unused replication slot opscrew_standby of db",
        phase: "provision",
        target: "server data",
        decision: "approved",
      }),
      expect.objectContaining({
        kind: "remote-exec",
        action: "copy db to its standby",
        target: "server standby",
        decision: "approved",
        detail:
          "pg_basebackup from data with the slot opscrew_standby, then db started on the copy",
      }),
    ]);
    const steps = w.deps.reporter.lines.filter((l) => l.level === "step").map((l) => l.message);
    expect(steps).toEqual([
      "Copying db (50.0 MB) from server data to its standby on server standby",
      "Waiting up to 10 minutes for the standby of db on server standby to stream (50.0 MB)",
    ]);
  });

  it("stops after 10 minutes when the standby does not stream, saying a rerun records it", async () => {
    const w = await replicaWorld();
    w.servers.data.ready = true;
    w.servers.data.catchupReadings = Number.POSITIVE_INFINITY;
    const error = await copyAndWait(copyRun(w), 17).catch((e: unknown) => e);
    expect(error).toMatchObject({
      code: "COMMAND_FAILED",
      message:
        "The standby of db on server standby was copied but does not stream from server data after 10 minutes (catchup).",
      hint: "Check its log (`docker compose logs db` in the app's folder on server standby), then run `opscrew provision` again: it keeps the copy, and once the standby streams it records it without copying again. If it never does, run `npx opscrew db replica rebuild`.",
    });
    expect(w.slept.reduce((sum, ms) => sum + ms, 0)).toBe(STREAMING_WAIT_MS);

    // The rebuild's run copies again from scratch, and says so.
    const rebuild = await waitForStreaming(
      { ...copyRun(w), again: "npx opscrew db replica rebuild", fromScratch: true },
      17,
    ).catch((e: unknown) => e);
    expect(rebuild).toMatchObject({
      hint: "Check its log (`docker compose logs db` in the app's folder on server standby), then run `npx opscrew db replica rebuild` again: it empties the folder and copies again.",
    });
  });

  it("stops on a failed copy with the redacted error, audited, without waiting", async () => {
    const w = await replicaWorld();
    const secret = fakeSecret("hcloud-token");
    w.deps.redactor.addLiteral(secret, "SOME_SECRET");
    const standby = w.servers.standby;
    standby.run = async (command) => {
      standby.calls.push({ command });
      return { exitCode: 1, stdout: "", stderr: `pg_basebackup: error: ${secret}` };
    };
    const error = await copyAndWait(copyRun(w), 17).catch((e: unknown) => e);
    expect(error).toMatchObject({
      code: "COMMAND_FAILED",
      message: expect.stringMatching(/^Could not copy db to its standby on server standby: /),
      hint: "Check that server standby is reachable and db runs on server data, then run `opscrew provision` again: it copies again while the standby's data folder is still empty; if the failed copy left files there, it says so, and `npx opscrew db replica rebuild` empties the folder and copies again.",
    });
    expect(String((error as Error).message)).not.toContain(secret);
    expect(w.slept).toEqual([]);
    expect(w.deps.audit.entries.at(-1)).toMatchObject({
      action: "copy db to its standby",
      decision: "refused",
    });
  });

  it("never puts a password in a command, an audit entry or a line", async () => {
    const w = await replicaWorld();
    w.servers.data.ready = true;
    await copyAndWait(copyRun(w), 17);
    const seen = JSON.stringify([
      w.servers.data.calls,
      w.servers.standby.calls,
      w.deps.audit.entries,
      w.deps.reporter.lines,
    ]);
    expect(seen).toContain("$OPSCREW_REPLICATOR_PASSWORD");
    // Only the variable's name, which the container's env file fills in.
    expect(seen).not.toMatch(/PGPASSWORD=(?!\\"\$OPSCREW_REPLICATOR_PASSWORD\\")/);
  });
});

describe("withReplicaRecord", () => {
  it("records and clears deployment.replicas, dropping it once empty", async () => {
    const w = await replicaWorld();
    const recorded = withReplicaRecord(w.plan, "db", { server: "standby", major: 17 });
    expect(recorded.deployment.replicas).toEqual({ db: { server: "standby", major: 17 } });
    expect(DeployPlanSchema.parse(recorded).deployment.replicas).toEqual({
      db: { server: "standby", major: 17 },
    });
    const cleared = withReplicaRecord(recorded, "db", undefined);
    expect("replicas" in cleared.deployment).toBe(false);
  });
});
