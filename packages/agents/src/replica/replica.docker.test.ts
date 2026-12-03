/**
 * A PostgreSQL standby (feature 057) on Docker, from the rendered files: two Compose projects stand
 * in for the servers `data` (the primary) and `standby`, each with its server's `compose.yaml` as
 * `renderServerCompose` writes it, `db.env` as the deploy writes it (the passwords only there and
 * in the docker CLI's environment) and the rendered `services/db/pg_hba.conf`. What stands in for a
 * server, and only that, is changed: its data folder is a volume of its project, and its private
 * address is a fixed address on one Docker network with the plan's range, where the server would
 * publish the port on its WireGuard address. The server commands (`commands.ts`, `readings.ts`,
 * `bootstrap.ts`) run as on a server, in the project's folder instead of `/srv/apps/<app>`:
 * - the hba file's image rules equal the active lines the pinned image writes into a new folder;
 * - before the copy, the deploy's start rule (`standbyStart`) leaves the empty standby stopped;
 * - the primary's setup step creates `replicator`, the copy (`copyAndWait`) streams, a row written
 *   on the primary is read on the standby within 10 seconds, and a write on the standby fails;
 * - the readings show `streaming`, a byte lag and the slot `reserved`;
 * - `fence` stops the primary with restart `no`, then `promote` and `proveWrite` succeed on the
 *   standby.
 *
 * It needs Docker, so it runs only with OPSCREW_DOCKER_TESTS=1. The run removes its containers,
 * volumes, network and folder (and the image when it pulled it), then lists that nothing is left.
 */
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CommandResult, RemoteExec, RemoteRunOptions } from "@opscrew/contracts";
import { fakeSecret } from "@opscrew/core/testing";
import {
  APPS_DIR,
  HBA_FILE,
  IMAGES,
  initStepsFor,
  REPLICATOR,
  renderRuntimeFiles,
  renderServerCompose,
  serviceSecrets,
  serviceSpec,
  shellQuote,
  standbyStart,
} from "@opscrew/iac-templates";
import { type DeployPlan, DeployPlanSchema, type PlanService } from "@opscrew/plan-schema";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parse, stringify } from "yaml";
import { allocateNetwork } from "../network";
import { splitPlan, withNetwork } from "../network/__fixtures__/plans";
import { createTestPhaseDeps, testKeyMaker } from "../testing";
import {
  copyAndWait,
  primaryReady,
  type ReplicaShell,
  type ReplicatedService,
  readPrimary,
  replicaMajor,
  standbyCopyOf,
} from "./bootstrap";
import { fence, promote, proveWrite } from "./commands";
import { parseStandbyReading, readingCommand, standbyScript } from "./readings";

function skipReason(): string | undefined {
  if (process.env.OPSCREW_DOCKER_TESTS !== "1") return "set OPSCREW_DOCKER_TESTS=1 to run it";
  if (spawnSync("sh", ["-c", "exit 0"]).status !== 0) return "no POSIX sh on PATH";
  const info = spawnSync("docker", ["info", "--format", "{{.OSType}}"], { encoding: "utf8" });
  return info.status === 0 && info.stdout.trim() === "linux"
    ? undefined
    : "no Docker engine for Linux containers is running";
}

const reason = skipReason();
if (reason) console.warn(`[agents] skipping the PostgreSQL standby on Docker: ${reason}`);

/** The run's id, in every container's, volume's, network's and folder's name. */
const RUN = `opscrew-replica-${randomBytes(3).toString("hex")}`;
/** The Docker network the two servers' private addresses are on. */
const NETWORK = `${RUN}-wg`;
/** How long pulling, starting, the copy or removing everything may take. */
const HOOK_MS = 600_000;

/**
 * `shop`'s PostgreSQL `db` on its server `data` with a standby on the server `standby`, all three
 * on the private network, as `replicaWorld` makes it.
 */
function replicaPlan(): DeployPlan {
  const split = splitPlan();
  const base: Omit<DeployPlan, "network"> = {
    ...split,
    servers: [
      ...(split.servers ?? []),
      {
        name: "standby",
        target: {
          provider: "hetzner",
          mode: "vps-compose",
          location: "nbg1",
          serverType: "cx23",
          backups: false,
        },
      },
    ],
    services: split.services.map((s) =>
      s.name === "db" ? { ...s, replica: { server: "standby" } } : s,
    ),
  };
  const { network } = allocateNetwork(base, {}, testKeyMaker());
  return DeployPlanSchema.parse({
    ...withNetwork(base, network),
    deployment: {
      lastApplyAt: "2026-11-30T08:00:00.000Z",
      firstDeployAt: "2026-11-30T09:00:00.000Z",
      placement: { db: "data" },
    },
  });
}

const plan = replicaPlan();
const db = plan.services.find((s) => s.name === "db") as ReplicatedService;
const copy = standbyCopyOf(plan, db);
/** The database's folder on a server, which a volume of the project stands in for. */
const DATA_FOLDER = `/srv/data/${plan.app.name}/${db.name}`;
/** The app's folder on a server, where every server command starts. */
const APP_FOLDER = `cd ${shellQuote(`${APPS_DIR}/${plan.app.name}`)}`;

/** The database's generated values, by the catalog's names. */
const values = Object.fromEntries(
  serviceSecrets(db).map((secret) => [
    secret.name,
    fakeSecret("generic-password", `${RUN}-${secret.name}`),
  ]),
);

const root = mkdtempSync(join(tmpdir(), `${RUN}-`)).replaceAll("\\", "/");

/** Docker's environment for `project`: its name, without Git Bash's path conversion. */
function dockerEnv(project: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    COMPOSE_PROJECT_NAME: project,
    MSYS_NO_PATHCONV: "1",
    MSYS2_ARG_CONV_EXCL: "*",
  };
}

/** `script` with sh in `folder` for `project`, `input` on its standard input. */
function sh(
  script: string,
  where: { folder: string; project: string },
  input = "",
  timeoutMs = HOOK_MS,
): Promise<CommandResult> {
  const child = spawn("sh", ["-c", script], {
    cwd: where.folder,
    env: dockerEnv(where.project),
    stdio: "pipe",
  });
  let stdout = "";
  let stderr = "";
  let timedOut = false;
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill();
  }, timeoutMs);
  child.stdin.end(input);
  return new Promise((resolve) =>
    child.on("close", (status) => {
      clearTimeout(timer);
      resolve({ exitCode: status ?? 1, stdout, stderr, ...(timedOut ? { timedOut } : {}) });
    }),
  );
}

/**
 * A server of the app: a Compose project in its own folder, its private address on {@link NETWORK}.
 * Its shell runs a server command as the move's shells do, in its folder for `/srv/apps/<app>`.
 */
class Server implements RemoteExec {
  readonly project: string;
  readonly folder: string;
  readonly address: string;

  constructor(readonly name: string) {
    this.project = `${RUN}-${name}`;
    this.folder = `${root}/${name}`;
    const address = plan.network?.members.find((m) => m.name === name)?.address;
    if (address === undefined) throw new Error(`no network member ${name}`);
    this.address = address;
  }

  get host(): string {
    return this.address;
  }

  get shell(): ReplicaShell {
    return { name: this.name, remote: this };
  }

  /** The container of its `db`. */
  get container(): string {
    return `${this.project}-${db.name}-1`;
  }

  run(command: string, options: RemoteRunOptions = {}): Promise<CommandResult> {
    if (!command.startsWith(`${APP_FOLDER} && `)) {
      throw new Error(`A server command that doesn't start in the app's folder: ${command}`);
    }
    const local = `cd ${shellQuote(this.folder)}${command.slice(APP_FOLDER.length)}`;
    return sh(local, this, options.input, options.timeoutMs);
  }

  /** `docker args` in its folder, which must pass: its standard output, trimmed. */
  docker(args: string[], input = ""): string {
    const result = this.attempt(args, input);
    expect(result.status, `docker ${args.join(" ")}\n${result.output}`).toBe(0);
    return result.stdout.trim();
  }

  /** `docker args` in its folder: its exit status, its whole output and its standard output. */
  attempt(args: string[], input = ""): { status: number | null; output: string; stdout: string } {
    const result = spawnSync("docker", args, {
      cwd: this.folder,
      env: dockerEnv(this.project),
      input,
      encoding: "utf8",
      timeout: HOOK_MS,
    });
    return {
      status: result.status,
      output: `${result.stdout}${result.stderr}`,
      stdout: result.stdout,
    };
  }

  /** `sql` as the image's superuser over the database's socket, stopping at the first error. */
  psql(sql: string): { status: number | null; output: string; stdout: string } {
    const psql = ["psql", "-X", "-q", "-At", "-v", "ON_ERROR_STOP=1", "-U", "app", "-d", "app"];
    return this.attempt(["compose", "exec", "-T", db.name, ...psql], sql);
  }

  /** Its `db` container's restart policy and whether it runs, as `docker inspect` reads them. */
  state(): string {
    return this.docker([
      ...["inspect", "--format", "{{.HostConfig.RestartPolicy.Name}} {{.State.Running}}"],
      this.container,
    ]);
  }

  /**
   * Writes its server's rendered files: `compose.yaml` with its data folder a volume and its
   * private address on {@link NETWORK}, `db.env`, and `services/db/pg_hba.conf`.
   */
  write(hba: string): void {
    type Service = Record<string, unknown> & { volumes: string[]; ports?: string[] };
    const rendered = parse(renderServerCompose(plan, this.name).content) as {
      services: Record<string, Service>;
      networks: Record<string, unknown>;
      volumes?: Record<string, unknown>;
    };
    const service = rendered.services[db.name];
    if (service === undefined) throw new Error(`no ${db.name} on the server ${this.name}`);
    expect(service.ports).toEqual([`${this.address}:5432:5432`]);
    expect(service.volumes).toContain(`${DATA_FOLDER}:/var/lib/postgresql/data`);
    const { ports: _published, ...kept } = service;
    rendered.services[db.name] = {
      ...kept,
      volumes: service.volumes.map((volume) =>
        volume.startsWith(`${DATA_FOLDER}:`) ? `data${volume.slice(DATA_FOLDER.length)}` : volume,
      ),
      networks: { internal: {}, wg: { ipv4_address: this.address } },
    };
    rendered.networks.wg = { external: true, name: NETWORK };
    rendered.volumes = { ...rendered.volumes, data: {} };
    mkdirSync(`${this.folder}/services/${db.name}`, { recursive: true });
    writeFileSync(`${this.folder}/compose.yaml`, stringify(rendered));
    writeFileSync(`${this.folder}/services/${db.name}/pg_hba.conf`, hba);
    const env = serviceSpec("postgres").environment({
      plan,
      service: db as PlanService,
      secretRef: (name) => values[name] ?? "",
    });
    const lines = Object.entries(env).map(([name, value]) => `${name}=${value}`);
    writeFileSync(`${this.folder}/${db.name}.env`, `${lines.join("\n")}\n`);
  }
}

const data = new Server("data");
const standby = new Server("standby");
const servers = [data, standby];

/** The rendered `pg_hba.conf`, the same on both servers. */
const hbaFile = (() => {
  const files = renderRuntimeFiles(plan).filter((f) => f.path.endsWith("/services/db/pg_hba.conf"));
  const [file] = files;
  if (files.length !== 1 || file === undefined) throw new Error("not one rendered pg_hba.conf");
  return file.content;
})();

/** A file's active lines: neither empty nor a comment. */
const active = (text: string) =>
  text
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line.trim() !== "" && !line.trimStart().startsWith("#"));

/** Whether the pinned image was there before the run, which it then keeps. */
let hadImage = true;
const byDigest = (ref: string) => ref.replace(/:[^:@/]+@/, "@");
const hasImage = (ref: string) =>
  spawnSync("docker", ["image", "inspect", byDigest(ref)], { stdio: "ignore" }).status === 0;

/** What the run measured, printed at its end. */
const measured: Record<string, unknown> = {};

afterAll(() => {
  for (const server of servers) {
    if (existsSync(`${server.folder}/compose.yaml`)) {
      // Every profile: `down` leaves the standby's (`profiles: [standby]`) out otherwise.
      const down = ["down", "--volumes", "--remove-orphans", "--timeout", "5"];
      spawnSync("docker", ["compose", "--profile", "*", ...down], {
        cwd: server.folder,
        env: dockerEnv(server.project),
        stdio: "ignore",
      });
    }
  }
  // One-off containers a failed step left.
  const ids = spawnSync("docker", ["ps", "-aq", "--filter", `name=${RUN}`], { encoding: "utf8" });
  for (const id of ids.stdout.split("\n").filter(Boolean)) {
    spawnSync("docker", ["rm", "-fv", id], { stdio: "ignore" });
  }
  // What a failed `down` left: the projects' volumes and networks, and the servers' network.
  for (const kind of ["volume", "network"]) {
    const names = spawnSync("docker", [kind, "ls", "-q", "--filter", `name=${RUN}`], {
      encoding: "utf8",
    });
    for (const name of names.stdout.split("\n").filter(Boolean)) {
      spawnSync("docker", [kind, "rm", name], { stdio: "ignore" });
    }
  }
  if (!hadImage && hasImage(IMAGES.postgres.ref)) {
    spawnSync("docker", ["image", "rm", byDigest(IMAGES.postgres.ref)], { stdio: "ignore" });
  }
  rmSync(root, { recursive: true, force: true });
  if (reason !== undefined) return;
  const left = (args: string[]) =>
    spawnSync("docker", args, { encoding: "utf8" }).stdout.trim().split("\n").filter(Boolean);
  const listing = {
    containers: left(["ps", "-a", "--filter", `name=${RUN}`, "--format", "{{.Names}}"]),
    volumes: left(["volume", "ls", "--filter", `name=${RUN}`, "--format", "{{.Name}}"]),
    networks: left(["network", "ls", "--filter", `name=${RUN}`, "--format", "{{.Name}}"]),
    folders: existsSync(root) ? [root] : [],
    images: !hadImage && hasImage(IMAGES.postgres.ref) ? [IMAGES.postgres.ref] : [],
  };
  console.info(`[agents] the PostgreSQL standby on Docker: ${JSON.stringify(measured)}`);
  console.info(
    `[agents] the PostgreSQL standby on Docker, left behind by ${RUN}: ${JSON.stringify(listing)}`,
  );
  expect(listing).toEqual({ containers: [], volumes: [], networks: [], folders: [], images: [] });
}, HOOK_MS);

describe.skipIf(reason !== undefined)("a PostgreSQL standby on Docker (057)", () => {
  beforeAll(() => {
    for (const server of servers) server.write(hbaFile);
    hadImage = hasImage(IMAGES.postgres.ref);
    if (!hadImage) data.docker(["pull", IMAGES.postgres.ref]);
    data.docker(["network", "create", "--subnet", plan.network?.range ?? "", NETWORK]);
    // The primary's server, as its deploy step starts it, then the catalog's setup steps there, as
    // the deploy runs each: `docker compose exec -T <service> …`.
    data.docker(["compose", "up", "-d", "--wait", "--wait-timeout", "300", "--remove-orphans"]);
    for (const step of initStepsFor(plan, data.name)) {
      const exec = (words: readonly string[]) =>
        data.attempt(["compose", "exec", "-T", step.service, ...words]);
      if (exec(step.check).status !== 0) {
        const run = exec(step.run);
        expect(run.status, run.output).toBe(0);
      }
      const check = exec(step.check);
      expect(check.status, check.output).toBe(0);
    }
  }, HOOK_MS);

  it("renders the image's own pg_hba.conf rules, then the replicator's from both servers", () => {
    const own = data.docker([
      "compose",
      "exec",
      "-T",
      db.name,
      "sh",
      "-c",
      'cat "$PGDATA/pg_hba.conf"',
    ]);
    const rendered = active(hbaFile);
    expect(rendered.slice(-2)).toEqual([
      `host replication ${REPLICATOR} ${data.address}/32 scram-sha-256`,
      `host replication ${REPLICATOR} ${standby.address}/32 scram-sha-256`,
    ]);
    expect(rendered.slice(0, -2)).toEqual(active(own));
    // The primary runs with it, and PostgreSQL read every line of it.
    const read = data.psql(
      "SELECT current_setting('hba_file'), count(*) FILTER (WHERE error IS NOT NULL), count(*) FROM pg_hba_file_rules;",
    );
    expect(read.status, read.output).toBe(0);
    expect(read.stdout.trim()).toBe(`${HBA_FILE}|0|${rendered.length}`);
    measured.hbaRules = rendered.length;
  });

  it("keeps the standby's empty folder stopped before the copy", async () => {
    const result = await sh(["set -eu", ...standbyStart(plan, standby.name)].join("\n"), standby);
    expect(result.exitCode, `${result.stdout}${result.stderr}`).toBe(0);
    expect(result.stdout).toContain(
      `The standby ${db.name} on the server ${standby.name} holds no copy of its primary`,
    );
    const running = standby.docker(["compose", "ps", "-q", "--status", "running", db.name]);
    expect(running).toBe("");
    const files = standby.attempt([
      ...["compose", "run", "--rm", "--no-deps", "-T", "--entrypoint", "sh", db.name],
      ...["-c", 'ls -A "$PGDATA" | wc -l'],
    ]);
    expect(files.status, files.output).toBe(0);
    expect(files.stdout.trim()).toBe("0");
  });

  it("creates the replicator, copies the standby, streams a row to it and refuses a write there", {
    timeout: HOOK_MS,
  }, async () => {
    expect(await primaryReady(data.shell, copy)).toBe(true);
    const projectRoot = `${root}/project`;
    mkdirSync(projectRoot, { recursive: true });
    const deps = await createTestPhaseDeps({ root: projectRoot });
    const started = Date.now();
    const record = await copyAndWait(
      {
        deps,
        copy,
        primary: data.shell,
        standby: standby.shell,
        phase: "provision",
        again: "npx opscrew provision",
        fromScratch: false,
        sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
        now: () => Date.now(),
      },
      replicaMajor(db),
    );
    measured.copySeconds = Math.round((Date.now() - started) / 1000);
    expect(record).toEqual({ server: standby.name, major: replicaMajor(db) });
    expect(standby.state()).toBe("unless-stopped true");
    // The copy wrote standby.signal, which the deploy's start rule reads.
    standby.docker([
      "compose",
      "exec",
      "-T",
      db.name,
      "sh",
      "-c",
      'test -f "$PGDATA/standby.signal"',
    ]);

    const wrote = data.psql(
      "CREATE TABLE notes (id int PRIMARY KEY, body text); INSERT INTO notes VALUES (1, 'written on the primary');",
    );
    expect(wrote.status, wrote.output).toBe(0);
    const written = Date.now();
    let seen = "";
    while (Date.now() - written < 10_000) {
      const read = standby.psql("SELECT body FROM notes WHERE id = 1;");
      seen = read.status === 0 ? read.stdout.trim() : "";
      if (seen === "written on the primary") break;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    expect(seen).toBe("written on the primary");
    measured.replicatedMs = Date.now() - written;

    const refused = standby.psql("INSERT INTO notes VALUES (2, 'written on the standby');");
    expect(refused.status).not.toBe(0);
    expect(refused.output).toContain("cannot execute INSERT in a read-only transaction");
  });

  it("reads the standby streaming, its byte lag and the slot reserved", async () => {
    const primary = await readPrimary(data.shell, copy);
    expect(primary.standby.state).toBe("streaming");
    if (primary.standby.state === "notConnected") throw new Error("not connected");
    expect(Number.isInteger(primary.standby.lagBytes)).toBe(true);
    expect(primary.standby.lagBytes).toBeGreaterThanOrEqual(0);
    expect(primary.slot).toMatchObject({ active: true, walStatus: "reserved" });
    expect(primary.databaseBytes).toBeGreaterThan(0);
    const result = await standby.run(readingCommand(copy), { input: standbyScript() });
    const reading = parseStandbyReading(result);
    expect(reading.inRecovery).toBe(true);
    expect(reading.lastReplayAt).toBeDefined();
    measured.reading = { lagBytes: primary.standby.lagBytes, slot: primary.slot };
  });

  it("fences the primary with restart no, then promotes the standby, which takes a write", {
    timeout: HOOK_MS,
  }, async () => {
    const fenced = await data.run(fence({ app: copy.app, db: copy.db, pooler: false }).command);
    expect(fenced.exitCode, `${fenced.stdout}${fenced.stderr}`).toBe(0);
    expect(data.state()).toBe("no false");

    const promoted = promote(copy);
    const promotion = await standby.run(promoted.command, { input: promoted.input ?? "" });
    expect(promotion.exitCode, `${promotion.stdout}${promotion.stderr}`).toBe(0);
    const proof = proveWrite(copy);
    const proved = await standby.run(proof.command, { input: proof.input ?? "" });
    expect(proved.exitCode, `${proved.stdout}${proved.stderr}`).toBe(0);
    expect(proved.stdout.trim()).toMatch(/^\d+$/);

    const wrote = standby.psql("INSERT INTO notes VALUES (2, 'written on the new primary');");
    expect(wrote.status, wrote.output).toBe(0);
    const after = parseStandbyReading(
      await standby.run(readingCommand(copy), { input: standbyScript() }),
    );
    expect(after.inRecovery).toBe(false);
    // The fenced primary stays down.
    expect(data.state()).toBe("no false");
  });
});
