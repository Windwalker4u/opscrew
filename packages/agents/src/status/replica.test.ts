/**
 * Status's replica line (057, plan.md design 6.): under the database's line, the standby's state,
 * lag and slot as the primary reports them, read once with the fixed `SELECT`s; a fenced old
 * primary and an unreadable reading each get their line, and a plan without `replica` is as before.
 */
import type { CommandResult, RemoteExec } from "@opscrew/contracts";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { primaryScript, READING_MARK, readingCommand } from "../replica/readings";
import { testKeyMaker } from "../testing";
import { withoutDeploys } from "./__fixtures__/deploys";
import { APP_HOST, DATA_HOST, type SplitWorld, splitWorld } from "./__fixtures__/split";
import { componentStatusReport } from "./run";

/** psql's tuples-only answer: fields split by a zero byte, a mark after each query's rows. */
function answer(replication: string[][], slots: string[][]): string {
  const parts: [string, string[][]][] = [
    ["replication", replication],
    ["slots", slots],
    ["size", [["52428800"]]],
    ["wal", [["1073741824", "1764633600.5"]]],
  ];
  return parts
    .flatMap(([mark, rows]) => [...rows.map((r) => r.join("\0")), `${READING_MARK}${mark}`])
    .map((line) => `${line}\n`)
    .join("");
}

/** The standby on server `app` streams, 120 KB behind. */
const STREAMING = answer(
  [["app", "streaming", "0.312", "122880"]],
  [["opscrew_app", "t", "reserved", "8589934592", "16777216"]],
);

/** The standby is not connected; its slot keeps 2.1 GB. */
const NOT_CONNECTED = answer([], [["opscrew_app", "f", "extended", "-1048576", "2254857830"]]);

/** The slot is lost. */
const LOST = answer([], [["opscrew_app", "f", "lost", "", ""]]);

/**
 * The split world with `db` (on server `data`) streaming to a standby on server `app`; with
 * `record: "none"`, a standby never copied, on a third Hetzner server `standby` (a standby on the
 * app's server is always recorded).
 */
async function replicaWorld(
  options: { record?: "streaming" | "fenced" | "none"; reading?: string } = {},
) {
  const w = await splitWorld();
  const record = options.record ?? "streaming";
  const network = w.plan.network;
  const dataMember = network?.members.find((m) => m.name === "data");
  const plan: DeployPlan = DeployPlanSchema.parse(
    record === "none" && network !== undefined && dataMember !== undefined
      ? {
          ...w.plan,
          servers: [
            ...(w.plan.servers ?? []),
            { name: "standby", target: w.plan.servers?.find((s) => s.name === "data")?.target },
          ],
          network: {
            ...network,
            members: [
              ...network.members,
              {
                name: "standby",
                address: `${w.prefix}.3`,
                port: dataMember.port,
                publicKey: testKeyMaker("standby")().publicKey,
              },
            ],
          },
          services: w.plan.services.map((s) =>
            s.name === "db" ? { ...s, replica: { server: "standby", maxSlotWalKeepGb: 8 } } : s,
          ),
        }
      : {
          ...w.plan,
          services: w.plan.services.map((s) =>
            s.name === "db" ? { ...s, replica: { server: "app", maxSlotWalKeepGb: 8 } } : s,
          ),
          deployment: {
            ...w.plan.deployment,
            replicas: {
              db: {
                server: "app",
                major: 17,
                ...(record === "fenced" ? { fencedAt: "2026-10-29T08:00:00.000Z" } : {}),
              },
            },
          },
        },
  );
  const sql: { host: string; command: string; input: string }[] = [];
  const data = w.servers[DATA_HOST];
  if (data !== undefined) {
    data.other = (command) =>
      command === readingCommand({ app: "shop", db: "db" })
        ? { exitCode: 0, stdout: options.reading ?? STREAMING, stderr: "" }
        : undefined;
  }
  const remote = (host: string): RemoteExec => {
    const shell = w.remote(host);
    return {
      host,
      run(command, runOptions): Promise<CommandResult> {
        if (runOptions?.input !== undefined) sql.push({ host, command, input: runOptions.input });
        return shell.run(command, runOptions);
      },
    };
  };
  return { ...w, plan, remote, sql };
}

async function statusOf(w: SplitWorld & { plan: DeployPlan; remote: SplitWorld["remote"] }) {
  const report = await componentStatusReport(w.deps, w.plan, {
    services: { remote: w.remote },
    network: w.network,
  });
  return withoutDeploys(report.lines);
}

/** The data server's block of components, up to its empty line. */
function dataBlock(lines: string[]): string[] {
  const at = lines.indexOf("Components on server data:");
  return lines.slice(at, lines.indexOf("", at));
}

/** Every statement of a script: each line that isn't a psql meta-command. */
function statements(input: string): string[] {
  return input.split("\n").filter((line) => line !== "" && !line.startsWith("\\"));
}

describe("status of a database with a replica", () => {
  it("shows a streaming standby under the database's line, read once with SELECTs only", async () => {
    const w = await replicaWorld();
    expect(dataBlock(await statusOf(w))).toEqual([
      "Components on server data:",
      "  PostgreSQL (db): running",
      "    replica on app (hetzner): streaming, 120.0 KB behind, replay 0.3 s, slot reserved",
    ]);
    // One session on the primary's server, with the fixed reading: nothing but SELECTs.
    expect(w.sql).toEqual([
      {
        host: DATA_HOST,
        command: readingCommand({ app: "shop", db: "db" }),
        input: primaryScript(),
      },
    ]);
    for (const statement of statements(primaryScript())) expect(statement).toMatch(/^SELECT /);
    expect(w.deps.audit.entries).toContainEqual(
      expect.objectContaining({
        kind: "remote-exec",
        action: "read the replication state of PostgreSQL db (read-only)",
        target: "server data",
        decision: "allow",
      }),
    );
  });

  it("shows a standby that is not connected, with what its slot keeps", async () => {
    const w = await replicaWorld({ reading: NOT_CONNECTED });
    expect(dataBlock(await statusOf(w))).toContain(
      "    replica on app (hetzner): not connected, slot extended, 2.1 GB kept",
    );
  });

  it("says a lost standby can no longer catch up, with the rebuild", async () => {
    const w = await replicaWorld({ reading: LOST });
    expect(dataBlock(await statusOf(w))).toContain(
      "    replica on app (hetzner): not connected, slot lost: the standby can no longer catch up; copy it again with `npx opscrew db replica rebuild`",
    );
  });

  it("names a fenced old primary with the rebuild, without reading it", async () => {
    const w = await replicaWorld({ record: "fenced" });
    expect(dataBlock(await statusOf(w))).toContain(
      "    app is the old primary, stopped; run `npx opscrew db replica rebuild`",
    );
    expect(w.sql).toEqual([]);
  });

  it("says a standby not copied yet is copied by provision, without reading it", async () => {
    const w = await replicaWorld({ record: "none" });
    expect(dataBlock(await statusOf(w))).toContain(
      "    replica on standby (hetzner): not copied yet; `npx opscrew provision` copies it",
    );
    expect(w.sql).toEqual([]);
  });

  it("gives an unreadable reading a line, not a failure", async () => {
    const w = await replicaWorld({ reading: "garbage\n" });
    expect(dataBlock(await statusOf(w))).toContain(
      "    replica on app (hetzner): unknown. OpsCrew could not read the replication state: psql stopped before the replication query's answer. Check that the database runs on its server (`docker compose ps` in the app's folder), then try again.",
    );
  });

  it("gives an unreachable primary's server a line, not a failure", async () => {
    const w = await replicaWorld();
    w.offline.add(DATA_HOST);
    const lines = await statusOf(w);
    expect(lines).toContain("Components on server data (from opscrew/plan.yaml):");
    const at = lines.indexOf("  PostgreSQL (db)");
    expect(lines[at + 1]).toBe(
      "    replica on app (hetzner): unknown. OpsCrew could not read the replication state: psql failed (exit code 255). Check that the database runs on its server (`docker compose ps` in the app's folder), then try again.",
    );
  });

  it("lists the standby's container on its server as the standby, not as one to remove", async () => {
    const w = await replicaWorld();
    const app = w.servers[APP_HOST];
    if (app !== undefined) app.ps = "shop-app-1|running\nshop-db-1|running\n";
    const lines = await statusOf(w);
    const at = lines.indexOf("Components on server app:");
    expect(lines.slice(at, lines.indexOf("", at))).toEqual([
      "Components on server app:",
      "  The web process (app): running",
      "  PostgreSQL standby (db): running",
    ]);
    expect(lines.join("\n")).not.toContain("no component in opscrew/plan.yaml");
    // The replica's line stays under the primary's line only.
    expect(lines.filter((line) => line.includes("replica on app"))).toHaveLength(1);
  });

  it("is unchanged without a replica", async () => {
    const w = await splitWorld();
    const sql: string[] = [];
    const remote = (host: string): RemoteExec => {
      const shell = w.remote(host);
      return {
        host,
        run(command, runOptions) {
          if (runOptions?.input !== undefined) sql.push(command);
          return shell.run(command, runOptions);
        },
      };
    };
    const lines = await statusOf({ ...w, remote });
    expect(dataBlock(lines)).toEqual(["Components on server data:", "  PostgreSQL (db): running"]);
    expect(lines.join("\n")).not.toContain("replica");
    expect(sql).toEqual([]);
  });
});
