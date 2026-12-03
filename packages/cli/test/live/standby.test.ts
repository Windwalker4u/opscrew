/**
 * The live test of feature 057 (docs/e2e.md "PostgreSQL standby"), with `OPSCREW_E2E_STANDBY=1`:
 * `examples/nextjs-postgres` at Hetzner behind Cloudflare, its PostgreSQL on a server of its own
 * (`data`), then a standby on a third server (`standby`): the copy, streaming, status, advise and
 * the read variables; the private network; the disk limit (`lost`) and the rebuild; the switch to
 * the standby with the deploys paused until its pull request is merged; the old primary copied
 * back as the standby; a switch with the primary's server off; and the replica's removal. Then
 * destroy, leaving nothing, and the leak search. The cross-provider part (step 10 of the pass)
 * isn't here: it needs a second provider's account.
 */
import { readFile, writeFile } from "node:fs/promises";
import { appDir } from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import { describe, expect } from "vitest";
import { parseDocument } from "yaml";
import {
  api,
  canConnect,
  DEPLOY_WORKFLOW,
  HETZNER_API,
  httpRequest,
  minutes,
  type RootShell,
  sleep,
  waitFor,
} from "./cloud";
import { AppEnvironments, designProd } from "./environment-checks";
import { LiveRun, serverSettings } from "./harness";
import {
  DIGEST_SQL,
  hetznerServerExists,
  psql,
  seedRows,
  serverIpv4,
  serverShell,
} from "./split-checks";
import { placeService } from "./split-support";
import { missingVariables, SERVER_DEPLOY_JOB } from "./support";

const GATE = "OPSCREW_E2E_STANDBY";
const VARIABLES = [
  "OPSCREW_E2E_HCLOUD_TOKEN",
  "OPSCREW_E2E_GITHUB_REPO",
  "OPSCREW_E2E_GITHUB_TOKEN",
] as const;
const MISSING = missingVariables(process.env, GATE, VARIABLES);
/** Behind Cloudflare only with `OPSCREW_E2E_STANDBY_CLOUDFLARE=1` (and its token and domain). */
const CLOUDFLARE = process.env.OPSCREW_E2E_STANDBY_CLOUDFLARE === "1";
const SETTINGS = {
  ...serverSettings(process.env),
  app: "nextjs-postgres",
  ...(CLOUDFLARE ? {} : { domain: "", cloudflareToken: "" }),
};
const DB = "db";
const PRIMARY = "data";
const STANDBY = "standby";

if (process.env[GATE] === "1" && MISSING.length > 0) {
  console.warn(
    `OpsCrew E2E (standby): skipped, set ${MISSING.join(", ")} (see docs/e2e.md, "PostgreSQL standby").`,
  );
}

/** The `db` container's state on a server (`none` when it has none). */
const DB_STATE = `docker ps -a --filter label=com.docker.compose.service=${DB} --format '{{.State}}' | head -n1 | grep . || echo none`;
/** The `db` container's restart policy. */
const DB_RESTART = `docker inspect -f '{{.HostConfig.RestartPolicy.Name}}' $(docker ps -aq --filter label=com.docker.compose.service=${DB} | head -n1)`;
const IN_RECOVERY = "select pg_is_in_recovery()";
const BIG = "opscrew_e2e_big";
const MARK = "opscrew_e2e_mark";

/** The slot of the standby on `server` as the primary reads it: `<wal_status>`. */
const slotSql = (server: string) =>
  `select coalesce(max(wal_status), 'none') from pg_replication_slots where slot_name = 'opscrew_${server}'`;

/** `opscrew/plan.yaml`'s text edited as a user edits it. */
async function editPlan(run: LiveRun, edit: (doc: ReturnType<typeof parseDocument>) => void) {
  const file = run.paths().files.plan;
  const doc = parseDocument(await readFile(file, "utf8"));
  edit(doc);
  await writeFile(file, doc.toString());
}

/** The index of the service `name` in the plan's document. */
function serviceIndex(doc: ReturnType<typeof parseDocument>, name: string): number {
  const services = (doc.toJS().services ?? []) as { name?: string }[];
  const index = services.findIndex((s) => s.name === name);
  if (index < 0) throw new Error(`opscrew/plan.yaml has no service ${name}.`);
  return index;
}

/** The hash a `db` command printed (`Promotion hash: …`, `Rebuild hash: …`). */
function printedHash(output: string, what: "Promotion" | "Rebuild"): string {
  const hash = new RegExp(`${what} hash: ([0-9a-f]{64})`).exec(output)?.[1];
  if (hash === undefined) throw new Error(`opscrew printed no ${what.toLowerCase()} hash.`);
  return hash;
}

/** The Hetzner server `name`'s id. */
async function hetznerServerId(token: string, name: string): Promise<number> {
  const listed = await api(HETZNER_API, token, "GET", `/servers?name=${encodeURIComponent(name)}`);
  const id = (listed.json as { servers?: { id: number }[] }).servers?.[0]?.id;
  if (id === undefined) throw new Error(`Hetzner lists no server ${name}.`);
  return id;
}

/** Turns the Hetzner server `name` off or on, and waits until Hetzner reports it so. */
async function hetznerPower(token: string, name: string, on: boolean): Promise<void> {
  const id = await hetznerServerId(token, name);
  const asked = await api(
    HETZNER_API,
    token,
    "POST",
    `/servers/${id}/actions/${on ? "poweron" : "poweroff"}`,
  );
  if (asked.status !== 201)
    throw new Error(`Hetzner refused the power change (HTTP ${asked.status}).`);
  await waitFor(
    `server ${name} ${on ? "running" : "off"}`,
    minutes(5),
    async () => {
      const read = await api(HETZNER_API, token, "GET", `/servers/${id}`);
      const status = (read.json as { server?: { status?: string } }).server?.status;
      return status === (on ? "running" : "off") ? true : undefined;
    },
    5_000,
  );
}

describe.skipIf(MISSING.length > 0)(
  MISSING.length > 0
    ? `live standby (skipped: set ${MISSING.join(", ")}; see docs/e2e.md)`
    : `live standby: examples/${SETTINGS.app} at Hetzner, PostgreSQL on ${PRIMARY} with a standby on ${STANDBY}`,
  () => {
    const run: LiveRun = new LiveRun({
      label: "standby",
      name: "standby",
      settings: SETTINGS,
      afterCli: () => remember(),
    });
    const envs = new AppEnvironments(run, SETTINGS.hcloudToken);
    const { log } = run;
    let rows = "";

    async function remember(): Promise<void> {
      await envs.rememberServers();
      for (const name of [PRIMARY, STANDBY]) {
        const ipv4 = await serverIpv4(envs, name).catch(() => undefined);
        run.scrubber.add(ipv4, "server-ipv4");
      }
    }

    /** The app's address: its hostname behind Cloudflare, else the URL OpsCrew recorded. */
    const baseUrl = async () => {
      if (run.appHost !== "") return `https://${run.appHost}/`;
      const plan = await run.readPlan();
      return plan.deployment.url ?? `http://${await serverIpv4(envs, "app")}/`;
    };
    /** Waits until the example's page answers 200 with the database's time. */
    const waitForDatabasePage = async (timeoutMs = minutes(10)) => {
      const url = await baseUrl();
      await waitFor(
        "the app's page answering with the database's time",
        timeoutMs,
        async () => {
          const answer = await httpRequest(url, { timeoutMs: 10_000 }).catch(() => undefined);
          return answer?.status === 200 &&
            answer.body.includes("Database time:") &&
            !answer.body.includes("database not reachable")
            ? true
            : undefined;
        },
        5_000,
      );
    };
    /** The last `opscrew status` output a step read, logged (scrubbed) when the step fails. */
    let lastStatus = "";
    /**
     * `deploy`'s login to a server for the test's own reads, which tries a command again (up to
     * three times, 5 s apart) when this computer couldn't open the connection: Windows answers
     * "Address already in use" when its local ports run short under load.
     */
    const shellOf = async (name: string): Promise<RootShell> => {
      const shell = await serverShell(run, envs, name);
      const local = /Address already in use|Connection reset|Connection timed out/;
      const retried = async (command: string | undefined, timeoutMs?: number) => {
        let result = await shell.run(command, timeoutMs);
        for (let tries = 1; tries < 3 && result.exitCode === 255; tries++) {
          if (!local.test(result.stderr)) break;
          await sleep(5_000);
          result = await shell.run(command, timeoutMs);
        }
        return result;
      };
      return {
        run: retried,
        async ok(command: string, timeoutMs?: number) {
          const result = await retried(command, timeoutMs);
          if (result.exitCode !== 0) {
            throw new Error(
              `\`${command}\` as deploy failed (exit ${result.exitCode}): ${result.stderr.trim().slice(-500)}`,
            );
          }
          return result.stdout.trim();
        },
      } as unknown as RootShell;
    };
    /**
     * After a failed step: for each server, whether its port 22 answers from here and what SSH
     * itself says (its last error line, scrubbed), so a dropped login is told from a ban.
     */
    const diagnoseSsh = async () => {
      for (const name of ["app", PRIMARY, STANDBY]) {
        const ipv4 = await serverIpv4(envs, name).catch(() => undefined);
        if (ipv4 === undefined) continue;
        const port = await canConnect(ipv4, 22);
        const ssh = await (await shellOf(name)).run("true", 30_000).catch(() => undefined);
        const said = ssh?.stderr.trim().split(/\r?\n/).pop() ?? "";
        log(
          `ssh diagnosis: server ${name}: port 22 ${port ? "answers" : "does not answer"}; ssh ${ssh === undefined ? "did not run" : `exited ${ssh.exitCode}${ssh.exitCode === 0 ? "" : `: ${run.scrub(said)}`}`}`,
        );
      }
    };
    /** A step whose failure is followed by {@link diagnoseSsh}. */
    const step = (title: string, timeoutMs: number, body: () => Promise<void>) =>
      run.step(title, timeoutMs, async () => {
        try {
          await body();
        } catch (error) {
          await diagnoseSsh().catch(() => undefined);
          if (lastStatus !== "")
            log(`the last opscrew status:
${run.tail(lastStatus, 40)}`);
          throw error;
        }
      });
    const sqlOn = async (name: string, sql: string) =>
      psql(await shellOf(name), await run.readPlan(), sql);
    const dbState = async (name: string) => (await shellOf(name)).ok(DB_STATE);
    const privateAddress = async (name: string) => {
      const member = (await run.readPlan()).network?.members.find((m) => m.name === name);
      if (member === undefined) throw new Error(`Server ${name} is not on the private network.`);
      return member.address;
    };
    /** The `replica on …` line of `opscrew status`, or `""`. */
    const statusLine = async () => {
      const status = (await run.opscrewOk("status")).output;
      lastStatus = status;
      return (
        status
          .split(/\r?\n/)
          .find((line) => /replica on |is the old primary/.test(line))
          ?.trim() ?? ""
      );
    };
    /** `db replica rebuild` onto `server`, approved by its hash, then the standby streams there. */
    const rebuild = async (server: string, what: string) => {
      const planned = await run.opscrew("db", "replica", "rebuild", "--plan-only");
      expect(planned.exitCode, `${what}: ${run.tail(planned.output)}`).toBe(0);
      await run.opscrewOk(
        "db",
        "replica",
        "rebuild",
        "--approve",
        printedHash(planned.output, "Rebuild"),
        "--confirm",
        server,
      );
      const line = await waitFor(
        `status showing the standby on ${server} streaming (${what})`,
        minutes(3),
        async () => {
          const found = await statusLine();
          return found.includes(`replica on ${server}`) && found.includes("streaming")
            ? found
            : undefined;
        },
        15_000,
      );
      log(`observed (${what}): status: ${line}`);
    };
    /** Provision, merge the deploy-setup pull request and wait for its deploy (or dispatch one). */
    const provisionAndDeploy = async (what: string) => {
      const output = await envs.provision("prod", what);
      // A merge that changes only what the deploy doesn't read (opscrew/plan.yaml) starts no run:
      // as provision's hint says, the stored values then reach the app by a deploy started by hand.
      const sha = await run.mergeDeploySetup(what);
      if (sha !== undefined && (await run.startsRun(sha, DEPLOY_WORKFLOW))) {
        await run.expectRuns(sha, [DEPLOY_WORKFLOW], what);
      } else {
        log(`observed (${what}): the merge starts no deploy; running it on main`);
        await run.deployMain(what);
      }
      return output;
    };
    /** Waits for a workflow_dispatch deploy of `main` started at or after `since`. */
    const dispatchedDeploy = async (since: Date) => {
      await run.checkoutMain();
      return run.github.waitForDeploy({
        headSha: await run.git("rev-parse", "HEAD"),
        event: "workflow_dispatch",
        since,
      });
    };
    /**
     * After a promotion: provision publishes the files, the deploys stay paused until the merge,
     * then provision resumes them and starts a deploy, which must succeed.
     */
    const publishPromotion = async (what: string) => {
      await envs.provision("prod", `${what}: the files`);
      await run.mergeDeploySetup(`${what}: the files`);
      const since = new Date(Date.now() - 5_000);
      const resumed = await envs.provision("prod", `${what}: the deploys resumed`);
      log(
        `observed (${what}): ${resumed.includes("resum") ? "provision resumed the deploys" : "provision said nothing of resuming"}`,
      );
      const done = await dispatchedDeploy(since);
      const job = done.jobs.find((item) => item.name === SERVER_DEPLOY_JOB);
      expect(job?.conclusion, `${what}: the deploy provision started`).toBe("success");
    };

    step(
      "1. examples/nextjs-postgres at Hetzner with PostgreSQL on a server of its own, 5,000 rows seeded",
      minutes(75),
      async () => {
        await run.prepareRepo({
          commit: `e2e: examples/${SETTINGS.app}, PostgreSQL with a standby`,
          env: {
            HCLOUD_TOKEN: SETTINGS.hcloudToken,
            CLOUDFLARE_API_TOKEN: SETTINGS.cloudflareToken,
          },
        });
        await designProd(run, envs, SETTINGS.region);
        const file = run.paths().files.plan;
        await writeFile(
          file,
          placeService(await readFile(file, "utf8"), DB, PRIMARY, { name: PRIMARY }),
        );
        await run.opscrewOk("design");
        const plan = await run.readPlan();
        expect(plan.move, "a fresh app's placement plans no move").toBeUndefined();
        await run.adaptAndMerge();
        await envs.provision("prod", "the app's servers");
        await run.deployAny("the first deploy");
        await waitForDatabasePage();
        // As a user does after the first deploy: verify records it, and status reads the servers from then on.
        await run.opscrewOk("verify");
        rows = await seedRows(await shellOf(PRIMARY), await run.readPlan());
        log(`seeded the rows: ${rows.split(":")[0]} rows`);
      },
    );

    step(
      "2. the standby added: the plan names the disk limit, the restart and the first copy; the deploy leaves the standby's db stopped",
      minutes(60),
      async () => {
        await editPlan(run, (doc) => {
          doc.addIn(["servers"], doc.createNode({ name: STANDBY }));
          doc.setIn(
            ["services", serviceIndex(doc, DB), "replica"],
            doc.createNode({ server: STANDBY }),
          );
        });
        const design = (await run.opscrewOk("design")).output;
        log(
          `design: ${design.split(/\r?\n/).filter((l) => /standby|replica/i.test(l)).length} lines name the standby`,
        );
        const planned = await run.opscrewOk("provision", "--plan-only", "--env", "prod", "--yes");
        for (const [what, pattern] of [
          ["the disk limit", /maxSlotWalKeepGb|disk limit|GB of changes|keeps? at most/i],
          ["the restart", /restarts? once/i],
          ["the first copy's size", /copies db \([^)]+\) to/],
        ] as const) {
          if (!pattern.test(planned.output)) {
            run.findings.push(`step 2: provision's plan names no ${what}`);
          }
        }
        await provisionAndDeploy("the standby's server and files");
        const plan = await run.readPlan();
        const cap = plan.services.find((s) => s.name === DB)?.replica?.maxSlotWalKeepGb;
        log(`observed: provision set the disk limit to ${cap ?? "nothing"} GB`);
        expect(cap, "the disk limit provision filled in").toBeGreaterThan(0);
        const state = await dbState(STANDBY);
        log(`observed: the standby's db is ${state}`);
        expect(state, "the standby's db before its copy").not.toBe("running");
        expect(await sqlOn(PRIMARY, "select count(*) from opscrew_e2e_rows")).toBe("5000");
      },
    );

    step(
      "3. the copy: provision copies and records the standby; status streams, advise is quiet; the read variables name it and it serves a fresh row",
      minutes(60),
      async () => {
        // The copy's approval runs commands on the servers, which only a terminal approves; in
        // a script, provision says so and changes nothing, and the rebuild (approved by its hash)
        // makes the first copy instead.
        const refused = await run.opscrew("provision", "--env", "prod", "--yes");
        expect(refused.exitCode, "provision in a script at the copy").not.toBe(0);
        expect(refused.output, run.tail(refused.output, 25)).toContain("Copy db to its standby");
        expect(refused.output, "the refusal offers no hash").not.toMatch(/pass --approve <hash>/);
        log("observed: in a script, provision refuses the copy and names the terminal");
        await rebuild(STANDBY, "the first copy");
        const plan = await run.readPlan();
        expect(plan.deployment.replicas?.[DB]?.server, "the recorded standby").toBe(STANDBY);
        const line = await waitFor(
          "status showing the standby streaming",
          minutes(3),
          async () => {
            const found = await statusLine();
            return found.includes("streaming") ? found : undefined;
          },
          15_000,
        );
        log(`observed: status: ${line}`);
        // Advise's progress lines (◆) and its closing "Checked:" list name what it read, the
        // standby included; only a proposal or a warning about it counts.
        const said = (await run.opscrew("advise")).output
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter((line) => !line.startsWith("◆") && !line.startsWith("Checked:"))
          .filter((line) => /standby|replica|slot/i.test(line))
          .map((line) => run.scrub(line));
        if (said.length > 0) {
          run.findings.push(
            `step 3: advise mentions the standby while it streams: ${said.join(" | ")}`,
          );
        }
        await provisionAndDeploy("the read variables");
        const shell = await envs.shell();
        const host = await shell.ok(
          `grep '^DATABASE_REPLICA_URL=' ${appDir(await run.readPlan())}/app.env | sed -E 's#^[^@]*@\\[?([^]:/]+).*#\\1#'`,
        );
        expect(host, "DATABASE_REPLICA_URL's host").toBe(await privateAddress(STANDBY));
        await sqlOn(PRIMARY, `create table ${MARK} (v text); insert into ${MARK} values ('one')`);
        const at = Date.now();
        await waitFor(
          "the fresh row on the standby",
          minutes(1),
          async () =>
            (await sqlOn(STANDBY, `select count(*) from ${MARK}`).catch(() => "")) === "1"
              ? true
              : undefined,
          1_000,
        );
        log(
          `observed: a row written on the primary was read on the standby ${Math.round((Date.now() - at) / 1000)} s later`,
        );
        expect(await sqlOn(STANDBY, DIGEST_SQL)).toBe(rows);
        expect(await sqlOn(STANDBY, IN_RECOVERY)).toBe("t");
      },
    );

    step(
      "4. the network: the standby's 5432 answers from the app's server; neither database answers from the internet",
      minutes(10),
      async () => {
        const address = await privateAddress(STANDBY);
        const reached = await (await envs.shell()).run(
          `timeout 5 bash -c '</dev/tcp/${address}/5432' && echo open`,
        );
        expect(reached.stdout.trim(), "the standby's 5432 from the app's server").toBe("open");
        for (const name of [PRIMARY, STANDBY]) {
          expect(
            await canConnect(await serverIpv4(envs, name), 5432),
            `PostgreSQL's port on server ${name} from the internet`,
          ).toBe(false);
        }
      },
    );

    step(
      "5. the disk limit: with the standby stopped and a 1 GB limit passed, advise warns, then status and advise say lost; the rebuild copies it again",
      minutes(75),
      async () => {
        await editPlan(run, (doc) => {
          doc.setIn(["services", serviceIndex(doc, DB), "replica", "maxSlotWalKeepGb"], 1);
        });
        await provisionAndDeploy("a 1 GB disk limit");
        const plan = await run.readPlan();
        const standby = await shellOf(STANDBY);
        await standby.ok(
          `cd ${appDir(plan)} && docker stop $(docker ps -q --filter label=com.docker.compose.service=${DB})`,
        );
        await sqlOn(PRIMARY, `create table ${BIG} (id integer, v text)`);
        let warned = false;
        let state = "";
        for (let chunk = 0; chunk < 40 && state !== "lost"; chunk++) {
          await sqlOn(
            PRIMARY,
            `insert into ${BIG} select g, repeat(md5(g::text), 30) from generate_series(1, 150000) g`,
          );
          state = await sqlOn(PRIMARY, slotSql(STANDBY));
          if (state === "unreserved" && !warned) {
            const advise = (await run.opscrew("advise")).output;
            warned = /unreserved|can still write|before the standby is lost/i.test(advise);
            log(`observed: at unreserved advise ${warned ? "warns" : "says nothing of it"}`);
          }
        }
        log(
          `observed: the slot is ${state}; advise ${warned ? "warned" : "was not seen warning"} at unreserved`,
        );
        if (state !== "lost") {
          await sqlOn(PRIMARY, "checkpoint");
          state = await waitFor(
            "the slot lost",
            minutes(10),
            async () => {
              const now = await sqlOn(PRIMARY, slotSql(STANDBY));
              if (now === "lost") return now;
              await sqlOn(
                PRIMARY,
                `insert into ${BIG} select g, repeat(md5(g::text), 30) from generate_series(1, 150000) g`,
              );
              await sqlOn(PRIMARY, "checkpoint");
              return undefined;
            },
            5_000,
          );
        }
        if (!warned) run.findings.push("step 5: advise was not seen warning at unreserved");
        const line = await statusLine();
        log(`observed: status: ${line}`);
        expect(line, "status at lost").toMatch(/lost/);
        const advise = (await run.opscrew("advise")).output;
        expect(advise, "advise at lost").toContain("db replica rebuild");
        await standby.ok(
          `cd ${appDir(plan)} && docker start $(docker ps -aq --filter label=com.docker.compose.service=${DB})`,
        );
        await sqlOn(PRIMARY, `drop table ${BIG}`);
        await rebuild(STANDBY, "after the slot was lost");
        expect(await sqlOn(STANDBY, DIGEST_SQL)).toBe(rows);
      },
    );

    step(
      "6. the switch: the old primary fenced, the standby takes writes, the app answers; deploys paused until the promotion's pull request is merged, then one deploy",
      minutes(75),
      async () => {
        const planned = await run.opscrew("db", "promote", "--plan-only");
        expect(planned.exitCode, run.tail(planned.output)).toBe(0);
        await run.opscrewOk(
          "db",
          "promote",
          "--approve",
          printedHash(planned.output, "Promotion"),
          "--confirm",
          STANDBY,
        );
        expect(await dbState(PRIMARY), "the old primary's db").not.toBe("running");
        expect((await (await shellOf(PRIMARY)).ok(DB_RESTART)).trim(), "its restart policy").toBe(
          "no",
        );
        expect(await sqlOn(STANDBY, IN_RECOVERY)).toBe("f");
        await sqlOn(STANDBY, `insert into ${MARK} values ('after the switch')`);
        await waitForDatabasePage();
        const plan = await run.readPlan();
        expect(plan.services.find((s) => s.name === DB)?.server, "the database's server").toBe(
          STANDBY,
        );
        expect(plan.deployment.replicas?.[DB]?.fencedAt, "the fence's record").toBeDefined();
        // A deploy now skips its job.
        const since = new Date();
        await run.github.dispatchDeploy(DEPLOY_WORKFLOW);
        const paused = await dispatchedDeploy(since);
        const job = paused.jobs.find((item) => item.name === SERVER_DEPLOY_JOB);
        log(
          `observed: a deploy during the pause: run ${paused.conclusion}, its deploy job ${job?.conclusion ?? "unlisted"}`,
        );
        expect(job?.conclusion ?? "skipped", "the deploy job during the pause").toBe("skipped");
        await publishPromotion("the promotion");
        expect(await dbState(PRIMARY), "the old primary's db after the deploy").not.toBe("running");
        await waitForDatabasePage();
      },
    );

    step(
      "7. the rebuild: the old primary becomes the standby and streams",
      minutes(45),
      async () => {
        await rebuild(PRIMARY, "the old primary");
        expect(await sqlOn(PRIMARY, `select count(*) from ${MARK}`)).toBe("2");
        await provisionAndDeploy("after the rebuild");
      },
    );

    step(
      "8. a switch with the primary's server off: the second typed name, the switch completes; back on, the next deploy keeps its db stopped",
      minutes(75),
      async () => {
        const app = envs.app();
        await hetznerPower(SETTINGS.hcloudToken, `${app}-${STANDBY}`, false);
        const planned = await run.opscrew("db", "promote", "--plan-only");
        expect(planned.exitCode, run.tail(planned.output)).toBe(0);
        log(
          `observed: the plan ${/can't be reached|cannot be reached|not reachable/i.test(planned.output) ? "says the primary's server can't be reached" : "does not say the server can't be reached"}`,
        );
        await run.opscrewOk(
          "db",
          "promote",
          "--approve",
          printedHash(planned.output, "Promotion"),
          "--confirm",
          PRIMARY,
          "--confirm-off",
          STANDBY,
        );
        expect(await sqlOn(PRIMARY, IN_RECOVERY)).toBe("f");
        await waitForDatabasePage();
        await hetznerPower(SETTINGS.hcloudToken, `${app}-${STANDBY}`, true);
        await waitFor(
          "the standby's server answering SSH",
          minutes(5),
          async () =>
            (await (await shellOf(STANDBY)).run("true")).exitCode === 0 ? true : undefined,
          10_000,
        );
        log(
          `observed: after its server came back, the old primary's db is ${await dbState(STANDBY)}`,
        );
        await publishPromotion("the second promotion");
        expect(await dbState(STANDBY), "the old primary's db after the deploy").not.toBe("running");
      },
    );

    step(
      "9. the replica removed with the standby's server: the slot dropped, the record cleared, the server deleted",
      minutes(60),
      async () => {
        const app = envs.app();
        await editPlan(run, (doc) => {
          doc.deleteIn(["services", serviceIndex(doc, DB), "replica"]);
          const servers = (doc.toJS().servers ?? []) as { name?: string }[];
          doc.deleteIn(["servers", servers.findIndex((s) => s.name === STANDBY)]);
        });
        await run.opscrewOk("design");
        const server = `${app}-${STANDBY}`;
        const lifted = await run.opscrew(
          "provision",
          "--env",
          "prod",
          "--confirm",
          server,
          "--yes",
        );
        log(`provision's lift of the delete protection exited ${lifted.exitCode}`);
        await provisionAndDeploy("the replica and its server removed");
        // The slot's drop runs a command on the primary, which only a terminal approves.
        const refused = await run.opscrew("provision", "--env", "prod", "--yes");
        log(
          `observed: provision in a script after the removal exited ${refused.exitCode}${/Drop the replication slot/.test(refused.output) ? ", asking a terminal to approve the slot's drop" : ""}`,
        );
        const plan: DeployPlan = await run.readPlan();
        log(
          `observed: the standby's record is ${plan.deployment.replicas?.[DB] === undefined ? "cleared" : "kept until the drop is approved"}, its slot ${await sqlOn(PRIMARY, slotSql(STANDBY))}`,
        );
        expect(
          await hetznerServerExists(SETTINGS.hcloudToken, server),
          "the standby's server",
        ).toBe(false);
        expect(await sqlOn(PRIMARY, `select count(*) from ${MARK}`)).toBe("2");
        await waitForDatabasePage();
      },
    );

    run.step("10. destroy leaves nothing at Hetzner or Cloudflare", minutes(30), async () => {
      await envs.destroy("prod");
      await envs.expectNothingLeft("prod");
      if (CLOUDFLARE) await run.expectCloudflareClean();
    });

    run.step(
      "11. no secret or server address in any output, commit, pull request, audit entry, plan or state file",
      minutes(10),
      async () => {
        run.expectNothingLeaked(await envs.leaks({ cloudflare: CLOUDFLARE }));
      },
      { always: true },
    );

    envs.registerCleanup();
  },
);
