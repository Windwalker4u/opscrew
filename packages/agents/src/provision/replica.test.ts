/**
 * Provision and a PostgreSQL's standby (057, plan 17., design 4.): the slot's cap filled in, the
 * plan's lines for a standby added or removed, the first copy behind its own approval with the
 * wait and the record, the refusals that leave the rest of provision going, and the removed
 * standby's slot.
 */
import type { ComputeCatalog, ComputeOffer } from "@opscrew/contracts";
import {
  type DeployPlan,
  DeployPlanSchema,
  readArtifact,
  writeArtifact,
} from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import type { MoveShell } from "../move/shells";
import { type ReplicaWorld, replicaWorld } from "../replica/__fixtures__/world";
import { copyStandby, standbyFolder } from "../replica/commands";
import { planReplicas, provisionReplicas, withoutFilledCaps } from "./replica";

/** A catalogue with one type, `cx23` in `nbg1`, of `diskGb`. */
function catalog(diskGb: number) {
  const asked: string[] = [];
  const catalogFor = async (provider: string, location: string): Promise<ComputeCatalog> => {
    asked.push(`${provider}/${location}`);
    return {
      provider: "hetzner",
      listOffers: async () => [{ id: "cx23", location: "nbg1", diskGb } as ComputeOffer],
      extras: async () => ({}) as never,
    };
  };
  return { asked, catalogFor };
}

function shells(w: ReplicaWorld) {
  return async (name: string): Promise<MoveShell> => {
    const remote = w.servers[name as keyof ReplicaWorld["servers"]];
    return { name, remote, port: 22 };
  };
}

function input(w: ReplicaWorld, diskGb = 40) {
  return { catalogFor: catalog(diskGb).catalogFor, ownShell: () => undefined, shell: shells(w) };
}

const db = (plan: DeployPlan) => plan.services.find((s) => s.name === "db");

const lines = (w: ReplicaWorld, level: "info" | "warn" | "success") =>
  w.deps.reporter.lines.filter((l) => l.level === level).map((l) => l.message);

async function written(w: ReplicaWorld): Promise<DeployPlan> {
  return readArtifact("plan", w.deps.paths.files.plan);
}

describe("planReplicas: the cap", () => {
  it("fills maxSlotWalKeepGb with 20 % of the primary's disk from the catalogue, saying so", async () => {
    const w = await replicaWorld();
    const { asked, catalogFor } = catalog(40);
    const { plan, lines: said } = await planReplicas(w.deps, w.plan, {
      ...input(w),
      catalogFor,
    });
    expect(db(plan)?.replica).toEqual({ server: "standby", maxSlotWalKeepGb: 8 });
    expect(asked).toEqual(["hetzner/nbg1"]);
    expect(said[0]).toBe(
      "OpsCrew set db's replica.maxSlotWalKeepGb to 8 in opscrew/plan.yaml: the primary keeps at most 8 GB of changes for a standby that fell behind (the smaller of 10 GB and 20 % of server data's 40 GB disk).",
    );
    expect(DeployPlanSchema.safeParse(plan).success).toBe(true);
  });

  it("keeps at most 10 GB on a large disk, and 10 when the disk is unknown", async () => {
    const w = await replicaWorld();
    const large = await planReplicas(w.deps, w.plan, input(w, 160));
    expect(db(large.plan)?.replica?.maxSlotWalKeepGb).toBe(10);
    const unknown = await planReplicas(w.deps, w.plan, {
      ...input(w),
      catalogFor: async () => ({
        provider: "hetzner",
        listOffers: async () => [],
        extras: async () => ({}) as never,
      }),
    });
    expect(db(unknown.plan)?.replica?.maxSlotWalKeepGb).toBe(10);
    expect(unknown.lines[0]).toContain(
      "(OpsCrew can't tell the size of server data's disk, so it keeps the most, 10 GB)",
    );
  });

  it("reads a server the user owns with df of /srv/data", async () => {
    const w = await replicaWorld();
    const own = DeployPlanSchema.parse({
      ...w.plan,
      servers: w.plan.servers?.map((s) =>
        s.name === "data"
          ? { name: "data", target: { provider: "own", mode: "vps-compose", arch: "amd64" } }
          : s,
      ),
    });
    w.servers.data.df =
      "Filesystem     1024-blocks     Used Available Capacity Mounted on\n/dev/sda1       26214400  1048576  25165824       4% /\n";
    const { plan } = await planReplicas(w.deps, own, {
      ...input(w),
      ownShell: (name) => (name === "data" ? w.servers.data : undefined),
    });
    // 25 GB: 20 % is 5.
    expect(db(plan)?.replica?.maxSlotWalKeepGb).toBe(5);
    expect(w.servers.data.calls[0]).toEqual({ command: "df -Pk /srv/data" });
  });

  it("with --plan-only says the cap is in this plan only, and withoutFilledCaps takes it out again", async () => {
    const w = await replicaWorld();
    const { plan, lines: said } = await planReplicas(w.deps, w.plan, {
      ...input(w),
      planOnly: true,
    });
    expect(db(plan)?.replica?.maxSlotWalKeepGb).toBe(8);
    expect(said[0]).toBe(
      "db's replica.maxSlotWalKeepGb is 8 in this plan: the primary keeps at most 8 GB of changes for a standby that fell behind (the smaller of 10 GB and 20 % of server data's 40 GB disk). --plan-only changes nothing, so the run that applies writes it into opscrew/plan.yaml.",
    );
    expect(db(withoutFilledCaps(plan, w.plan))?.replica).toEqual({ server: "standby" });
    // A cap the plan gave stays.
    const given = await replicaWorld({ cap: 3 });
    expect(db(withoutFilledCaps(given.plan, given.plan))?.replica?.maxSlotWalKeepGb).toBe(3);
  });

  it("keeps a cap the plan gives", async () => {
    const w = await replicaWorld({ cap: 3 });
    const { asked, catalogFor } = catalog(40);
    const { plan, lines: said } = await planReplicas(w.deps, w.plan, { ...input(w), catalogFor });
    expect(db(plan)?.replica?.maxSlotWalKeepGb).toBe(3);
    expect(asked).toEqual([]);
    expect(said.some((line) => line.startsWith("OpsCrew set"))).toBe(false);
  });
});

describe("planReplicas: the plan's lines", () => {
  it("says a deployed primary restarts once and gives the copy's size", async () => {
    const w = await replicaWorld();
    const { lines: said } = await planReplicas(w.deps, w.plan, input(w));
    expect(said.slice(1)).toEqual([
      "db gets a standby on server standby: a copy that follows db on server data over the private network, a few moments behind. The primary keeps at most 8 GB of changes for it (replica.maxSlotWalKeepGb); a standby further behind must be copied again with `npx opscrew db replica rebuild`.",
      "db restarts once (a few seconds) at the next deploy, to turn replication on. After that deploy, `opscrew provision` copies db (50.0 MB) to server standby once you approve it.",
    ]);
    // Read-only: what runs there, then the readings.
    expect(w.servers.data.calls.map((c) => c.input?.split("\n")[0] ?? c.command)).toEqual([
      "cd /srv/apps/shop && docker compose ps --status running --services",
      expect.stringContaining("FROM pg_stat_replication"),
    ]);
    expect(w.servers.data.calls[1]?.command).toContain("default_transaction_read_only=on");
  });

  it("says a new database's first copy is empty, reading nothing", async () => {
    const w = await replicaWorld();
    w.servers.data.running.clear();
    const { lines: said } = await planReplicas(w.deps, w.plan, input(w));
    expect(said[2]).toBe(
      "After the first deploy, `opscrew provision` copies db to server standby once you approve it: the database is new, so the first copy is empty.",
    );
    expect(w.servers.data.calls).toHaveLength(1);
  });

  it("gives the cost note at another provider: the size and the daily estimate, no price", async () => {
    const w = await replicaWorld({ ownStandby: true });
    // 2 GB of changes in the two days since the statistics' reset.
    const { lines: said } = await planReplicas(w.deps, w.plan, input(w));
    const cost = said.find((line) => line.startsWith("Cost:"));
    expect(cost).toBe(
      "Cost: the replication traffic leaves Hetzner Cloud for your server's host: the first copy moves 50.0 MB, then about 1.0 GB a day (db's changes since 2026-10-09). OpsCrew reads no traffic prices: compare these with Hetzner Cloud's traffic terms.",
    );
    expect(cost).not.toMatch(/€|\$|EUR|USD|price of/);
  });

  it("gives no cost note at the same provider", async () => {
    const w = await replicaWorld();
    const { lines: said } = await planReplicas(w.deps, w.plan, input(w));
    expect(said.some((line) => line.startsWith("Cost:"))).toBe(false);
  });

  it("says a removed standby's slot is dropped and the database restarts", async () => {
    const w = await replicaWorld({ removed: true, record: { server: "standby", major: 17 } });
    const { plan, lines: said } = await planReplicas(w.deps, w.plan, input(w));
    expect(plan).toBe(w.plan);
    expect(said).toEqual([
      "The standby of db on server standby is removed: db restarts once (a few seconds) at the next deploy to turn replication off, and `opscrew provision` then drops its replication slot on server data, once you approve it.",
    ]);
  });

  it("reads and says nothing without replica or a record", async () => {
    const w = await replicaWorld({ removed: true });
    const { catalogFor, asked } = catalog(40);
    const result = await planReplicas(w.deps, w.plan, { ...input(w), catalogFor });
    expect(result).toEqual({ plan: w.plan, lines: [] });
    expect(asked).toEqual([]);
    expect(Object.values(w.servers).flatMap((s) => s.calls)).toEqual([]);
  });
});

describe("provisionReplicas: the copy", () => {
  it("waits for the deploy, asking nothing, while replication is not on", async () => {
    const w = await replicaWorld();
    const plan = await provisionReplicas(w.deps, { plan: w.plan, services: w.services });
    expect(plan).toBe(w.plan);
    expect(w.handler.requests).toEqual([]);
    expect(w.servers.standby.calls).toEqual([]);
    expect(lines(w, "info")).toEqual([
      "The standby of db on server standby gets its copy once the deploy has turned replication on for db on server data: merge the pull request with the deployment files, wait for the deploy to succeed, then run `opscrew provision` again.",
    ]);
  });

  it("asks one remote-exec approval showing the commands, then copies, waits and records", async () => {
    const w = await replicaWorld();
    w.servers.data.ready = true;
    const plan = await provisionReplicas(w.deps, { plan: w.plan, services: w.services });

    expect(w.handler.requests).toHaveLength(1);
    const [request] = w.handler.requests;
    const commands = copyStandby({
      app: "shop",
      db: "db",
      server: "standby",
      slot: "opscrew_standby",
      primary: w.primaryAddress,
    });
    expect(request).toMatchObject({
      kind: "remote-exec",
      title: "Copy db to its standby on server standby",
      planHash: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    expect(request?.allowDestroy).toBeUndefined();
    expect(request?.details).toContain(commands.onStandby.command);
    expect(request?.details).toContain(commands.onPrimary.command);
    expect(request?.details).toContain(
      "    SELECT pg_drop_replication_slot(slot_name) FROM pg_replication_slots WHERE slot_name = 'opscrew_standby' AND NOT active;",
    );
    expect(request?.details).toContain(
      "db on server data is copied to its standby on server standby over the private network (50.0 MB).",
    );
    expect(request?.details).toContain(
      "Then OpsCrew waits up to 10 minutes for the standby to stream, and records it in deployment.replicas.db in opscrew/plan.yaml.",
    );
    // The look into its folder (read-only, empty), then the copy.
    expect(w.servers.standby.calls).toEqual([
      { command: standbyFolder({ app: "shop", db: "db" }).command },
      { command: commands.onStandby.command },
    ]);

    expect(plan.deployment.replicas).toEqual({ db: { server: "standby", major: 17 } });
    expect((await written(w)).deployment.replicas).toEqual({
      db: { server: "standby", major: 17 },
    });
    expect(w.deps.audit.entries.map((e) => [e.kind, e.action, e.target, e.decision])).toEqual([
      ["approval", "remote-exec", request?.planHash, "approved"],
      [
        "remote-exec",
        "drop the unused replication slot opscrew_standby of db",
        "server data",
        "approved",
      ],
      ["remote-exec", "copy db to its standby", "server standby", "approved"],
      ["phase", "record the standby of db", "server standby", undefined],
    ]);
    expect(lines(w, "success")).toEqual([
      "The standby of db on server standby streams from server data.",
    ]);
    expect(lines(w, "info")).toEqual([
      "The next `opscrew provision` stores DATABASE_REPLICA_URL (and DB_READ_HOST and DB_READ_PORT where the app reads them) naming the standby, and the app gets them at the deploy after it. Merging that provision's pull request starts one only when it changes the deployment files, not opscrew/plan.yaml alone: otherwise run opscrew-deploy.yml on main in GitHub Actions, or wait for the next push. Until then they name db on server data.",
    ]);
  });

  it("runs nothing when the copy is refused", async () => {
    const w = await replicaWorld();
    w.servers.data.ready = true;
    w.answers.approve = false;
    const error = await provisionReplicas(w.deps, { plan: w.plan, services: w.services }).catch(
      (e: unknown) => e,
    );
    expect(error).toMatchObject({
      code: "APPROVAL_REFUSED",
      message:
        "The copy of db to its standby was not approved. Nothing was changed on the servers.",
      hint: "Run `opscrew provision` again when you are ready.",
    });
    // Only the read-only look into the standby's folder.
    expect(w.servers.standby.calls).toEqual([
      { command: standbyFolder({ app: "shop", db: "db" }).command },
    ]);
    // Only the read-only look and readings on the primary.
    expect(w.servers.data.calls.every((c) => !c.input?.includes("pg_drop_replication_slot"))).toBe(
      true,
    );
    expect((await written(w)).deployment.replicas).toBeUndefined();
    expect(w.deps.audit.entries.map((e) => [e.kind, e.decision])).toEqual([
      ["approval", "refused"],
    ]);
  });

  it("works again after a failed copy: the inactive slot it left is dropped first", async () => {
    const w = await replicaWorld();
    w.servers.data.ready = true;
    w.servers.standby.fail = /pg_basebackup/;
    await expect(
      provisionReplicas(w.deps, { plan: w.plan, services: w.services }),
    ).rejects.toMatchObject({ code: "COMMAND_FAILED" });
    expect((await written(w)).deployment.replicas).toBeUndefined();

    // The failed copy left its slot, unused.
    w.servers.standby.fail = undefined;
    w.servers.data.slot = { active: false, walStatus: "reserved" };
    w.servers.data.calls.length = 0;
    const plan = await provisionReplicas(w.deps, { plan: w.plan, services: w.services });
    expect(plan.deployment.replicas?.db).toEqual({ server: "standby", major: 17 });
    const changes = w.servers.data.calls.filter((c) => !c.input?.includes("pg_stat_replication"));
    expect(changes.map((c) => c.input?.split(" ")[1])).toEqual([
      "current_setting('hba_file')",
      "pg_drop_replication_slot(slot_name)",
    ]);
    expect(w.servers.data.slot).toEqual({ active: true, walStatus: "reserved" });
  });

  it("keeps the slot and names the rebuild when a failed copy left files in the standby's folder", async () => {
    const w = await replicaWorld();
    w.servers.data.ready = true;
    w.servers.data.slot = { active: false, walStatus: "reserved" };
    w.servers.standby.partial = true;
    const plan = await provisionReplicas(w.deps, { plan: w.plan, services: w.services });

    expect(plan).toBe(w.plan);
    expect(w.handler.requests).toEqual([]);
    expect(w.servers.data.slot).toEqual({ active: false, walStatus: "reserved" });
    expect(w.servers.data.calls.some((c) => c.input?.includes("pg_drop_replication_slot"))).toBe(
      false,
    );
    // Only the read-only look into the folder on the standby's server.
    expect(w.servers.standby.calls.map((c) => c.command)).toEqual([
      expect.stringContaining('-c \'if [ -f "$PGDATA/standby.signal" ]'),
    ]);
    expect(lines(w, "warn")).toEqual([
      "The data folder of db on server standby holds files but no finished copy (a copy that failed part way), so OpsCrew neither copies db there nor drops its slot opscrew_standby on server data. Run `npx opscrew db replica rebuild`: it empties the folder and copies db again.",
    ]);
    expect((await written(w)).deployment.replicas).toBeUndefined();
  });

  it("waits for a finished copy an earlier run left, keeping its slot, and records it", async () => {
    const w = await replicaWorld();
    w.servers.data.ready = true;
    // The earlier copy finished, but its wait ran out before the standby streamed.
    w.servers.standby.copied = true;
    w.servers.data.slot = { active: false, walStatus: "reserved" };
    w.servers.data.seen = "catchup";
    const plan = await provisionReplicas(w.deps, { plan: w.plan, services: w.services });

    expect(w.handler.requests).toEqual([]);
    expect(w.servers.data.calls.some((c) => c.input?.includes("pg_drop_replication_slot"))).toBe(
      false,
    );
    expect(w.servers.standby.calls.some((c) => c.command.includes("pg_basebackup"))).toBe(false);
    expect(lines(w, "info")[0]).toBe(
      "The data folder of db on server standby holds a finished copy already, so OpsCrew waits for it to stream instead of copying again.",
    );
    expect(plan.deployment.replicas?.db).toEqual({ server: "standby", major: 17 });
    expect((await written(w)).deployment.replicas?.db).toEqual({ server: "standby", major: 17 });
  });

  it("records a standby that streams already (a wait that timed out), asking nothing", async () => {
    const w = await replicaWorld();
    w.servers.data.ready = true;
    w.servers.data.seen = "streaming";
    w.servers.data.slot = { active: true, walStatus: "reserved" };
    const plan = await provisionReplicas(w.deps, { plan: w.plan, services: w.services });
    expect(plan.deployment.replicas?.db).toEqual({ server: "standby", major: 17 });
    expect(w.handler.requests).toEqual([]);
    expect(w.servers.standby.calls).toEqual([]);
  });

  it("does nothing for a standby recorded already", async () => {
    const w = await replicaWorld({ record: { server: "standby", major: 17 } });
    const plan = await provisionReplicas(w.deps, { plan: w.plan, services: w.services });
    expect(plan).toBe(w.plan);
    expect(Object.values(w.servers).flatMap((s) => s.calls)).toEqual([]);
  });
});

describe("provisionReplicas: the refusals, the rest going on", () => {
  it("refuses a fenced record with the rebuild as the next step, touching nothing", async () => {
    const w = await replicaWorld({
      record: { server: "standby", major: 17, fencedAt: "2026-12-01T10:00:00.000Z" },
    });
    const plan = await provisionReplicas(w.deps, { plan: w.plan, services: w.services });
    expect(plan).toBe(w.plan);
    expect(lines(w, "warn")).toEqual([
      "OpsCrew does not copy db to server standby: that server holds db's old primary, stopped since a promotion (2026-12-01T10:00:00.000Z). Run `npx opscrew db replica rebuild` to make it db's standby again.",
    ]);
    expect(w.handler.requests).toEqual([]);
    expect(Object.values(w.servers).flatMap((s) => s.calls)).toEqual([]);
  });

  it("refuses a lost slot with the rebuild as the next step, copying nothing", async () => {
    const w = await replicaWorld();
    w.servers.data.ready = true;
    w.servers.data.slot = { active: false, walStatus: "lost" };
    const plan = await provisionReplicas(w.deps, { plan: w.plan, services: w.services });
    expect(plan).toBe(w.plan);
    expect(lines(w, "warn")).toEqual([
      "The standby of db on server standby can no longer catch up: server data dropped changes it still needed (its slot opscrew_standby is lost), so OpsCrew does not copy it here. Run `npx opscrew db replica rebuild` to copy it again.",
    ]);
    expect(w.handler.requests).toEqual([]);
    expect(w.servers.standby.calls).toEqual([]);
  });
});

describe("provisionReplicas: a removed standby", () => {
  const removedWorld = () =>
    replicaWorld({ removed: true, record: { server: "standby", major: 17 } });

  it("drops the unused slot after its approval and clears the record", async () => {
    const w = await removedWorld();
    w.servers.data.slot = { active: false, walStatus: "reserved" };
    const plan = await provisionReplicas(w.deps, { plan: w.plan, services: w.services });
    expect(w.handler.requests.map((r) => [r.kind, r.title])).toEqual([
      ["remote-exec", "Drop the replication slot of db's removed standby on server data"],
    ]);
    expect(w.handler.requests[0]?.details).toContain("pg_drop_replication_slot");
    expect(w.servers.data.slot).toBeUndefined();
    expect(plan.deployment.replicas).toBeUndefined();
    expect((await written(w)).deployment.replicas).toBeUndefined();
    expect(w.deps.audit.entries.map((e) => e.action)).toEqual([
      "remote-exec",
      "drop the replication slot opscrew_standby of db",
      "forget the standby of db",
    ]);
  });

  it("waits while the standby still streams, keeping the record", async () => {
    const w = await removedWorld();
    w.servers.data.slot = { active: true, walStatus: "reserved" };
    w.servers.data.seen = "streaming";
    const plan = await provisionReplicas(w.deps, { plan: w.plan, services: w.services });
    expect(plan).toBe(w.plan);
    expect(w.handler.requests).toEqual([]);
    expect(lines(w, "info")[0]).toMatch(
      /^The standby of db on server standby still streams from server data, so its slot opscrew_standby stays until the deploy has turned replication off/,
    );
  });

  it("clears the record without asking when the slot is gone", async () => {
    const w = await removedWorld();
    const plan = await provisionReplicas(w.deps, { plan: w.plan, services: w.services });
    expect(plan.deployment.replicas).toBeUndefined();
    expect(w.handler.requests).toEqual([]);
  });

  it("runs nothing when the drop is refused", async () => {
    const w = await removedWorld();
    w.servers.data.slot = { active: false, walStatus: "reserved" };
    w.answers.approve = false;
    await expect(
      provisionReplicas(w.deps, { plan: w.plan, services: w.services }),
    ).rejects.toMatchObject({ code: "APPROVAL_REFUSED" });
    expect(w.servers.data.slot).toEqual({ active: false, walStatus: "reserved" });
    expect((await written(w)).deployment.replicas).toEqual({
      db: { server: "standby", major: 17 },
    });
  });
});

describe("without replica", () => {
  it("makes no call and returns the plan as it is", async () => {
    const w = await replicaWorld({ removed: true });
    await writeArtifact("plan", w.deps.paths.files.plan, w.plan);
    const plan = await provisionReplicas(w.deps, { plan: w.plan, services: w.services });
    expect(plan).toBe(w.plan);
    expect(Object.values(w.servers).flatMap((s) => s.calls)).toEqual([]);
    expect(w.deps.reporter.lines).toEqual([]);
  });
});
