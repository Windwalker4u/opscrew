# Tasks: Database replicas and a standby switch

**Input**: [spec.md](spec.md), [plan.md](plan.md) (sections written "plan N." for its decisions
and "design N." for its Design sections), [research.md](research.md). Issue #83.

**Numbering**: T5701–T5799.

**Rules for every task:**
- **Test first.** Secret-shaped values in tests come from `fakeSecret`.
- **Unchanged without `replica`:** every existing snapshot stays byte for byte. A task that
  changes one has a bug.
- **Scope:** build only what Accept asks; report anything else as a finding.
- **Never edit:** `tasks.md`, `specs/**`, root configuration, a `package.json`'s dependencies or
  the lockfile. No new dependency is needed.
- **Temp files:** `OPSCREW_TEST_TMP=D:/opscrew-test-tmp`.
- **Worktrees:** each task in its own worktree from `057-database-replicas`; commit there with the
  Co-Authored-By trailer.
- **Exports:** a task adds root exports only where its Owns lists the package's `src/index.ts`.
  Anything else it needs exported goes in its report, for the lead to add at merge.

## Wave 1

- [x] T5701 (lead) The plan's fields
  - **Owns:** `packages/plan-schema/src/components.ts`, `packages/plan-schema/src/placement.ts`,
    `packages/plan-schema/src/plan.ts`, `packages/plan-schema/src/index.ts`,
    `packages/plan-schema/schemas/plan.schema.json` (generated), and their tests.
  - **Reads:** design 1., plan 12. and 13.; `ServerNameSchema`, `checkPlacement`, `servicesOn`,
    `deployment.placement`.
  - **Depends:** none.
  - **Accept:**
    - `replica: { server, maxSlotWalKeepGb? }` parses on a `postgres` service whose `server` is
      an extra server of the plan or `app`, and is not the primary's server. It is refused with
      design 1.'s messages:
      - on another kind;
      - on a target without extra servers;
      - with an unknown server or the primary's own;
      - with a server missing from `network`;
      - during `plan.move` of that service or a `plan.retarget`.
    - `deployment.replicas.<db>: { server, major, fencedAt? }` parses. It is refused when `major`
      differs from the service's `version` (the remove, upgrade, add-again message), or when
      `server` differs from `replica.server` without `fencedAt`.
    - `checkPlacement` accepts a server that runs only a replica.
    - `postgresReplica`, `replicaSlot` (`opscrew_standby` for `standby`, hyphens as underscores)
      and `replicasOn` are exported.
    - Without `replica`, every existing plan parses to the same value, and the regenerated
      `plan.schema.json` differs only by the new optional fields.
  - **Verify:** `pnpm --filter @opscrew/plan-schema gen:schemas && pnpm turbo run typecheck test --filter=@opscrew/plan-schema && pnpm lint`
  - **Effort:** lead

## Wave 2 (after T5701, in parallel)

- [x] T5702 [US1] [US4] The rendered primary and standby
  - **Owns:** `packages/iac-templates/src/catalog/entries.ts`,
    `packages/iac-templates/src/catalog/index.ts`, `packages/iac-templates/src/catalog/replica.ts`
    (new), `packages/iac-templates/src/runtime/**`, `packages/iac-templates/src/workflow/index.ts`,
    `packages/iac-templates/src/index.ts`, and their tests and snapshots.
  - **Reads:** design 2., plan 14.–16., 18., 23. and 24.; research 1.1–1.4; 050's pooler rendering
    (`catalog/pooler.ts`); 047's `postgresInit`, `loginPassword` and the alias rule;
    `runtime/network.ts`; `extraServerSteps` in `workflow/index.ts`.
  - **Depends:** T5701.
  - **Accept:**
    - **The command and hba file:** with `replica`, both servers' `<db>` services have design
      2.'s command and the mounted `pg_hba.conf`. The cap is `maxSlotWalKeepGb`, or 10 when
      absent. The file holds the image's default rules, then one replication line per server's
      private address.
    - **The secret and the role:** `replicator-password` is generated and reaches the
      database's env file on both servers and no other rendered file (a leak check). It has no
      rotation entry, and the catalog's rotation for that database still plans without error. The
      primary's setup step creates `replicator`; the standby's server has no setup step.
    - **The standby's server:** its Compose file has `<db>` (and `<db>-pooler` with a pooler),
      published on its private address. Its deploy step starts them only when `standby.signal`
      is in the data folder, and otherwise stops them with their restart set to `no`. The primary
      is published on its server's private address. The standby's server is updated before the
      primary's.
    - **The app's variables:** `DATABASE_REPLICA_URL`, and with the split settings `DB_READ_HOST`
      and `DB_READ_PORT`, reach every app, worker, cron and copy env file. They name the standby
      when `deployment.replicas[db]` is recorded without `fencedAt`, and the primary otherwise.
      `release.db.env` has none of them.
    - **Snapshots and drills** render the same with a replica and never name the standby's
      server.
    - **Without `replica`,** every snapshot is unchanged.
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/iac-templates && pnpm lint`
  - **Effort:** xhigh

- [x] T5703 [US1] [US2] [US3] The server commands and readings
  - **Owns:** `packages/agents/src/replica/commands.ts`, `packages/agents/src/replica/readings.ts`
    (both new), and their tests.
  - **Reads:** design 3., plan 18.; research 1.3, 2, 4 and 5; `advise/database.ts` (how a fixed
    `psql` script runs over the server's shell, with marks and `statement_timeout`);
    `provision/postgres-rebuild-fence.ts` for name checks.
  - **Depends:** T5701.
  - **Accept:**
    - **The commands:** `copyStandby`, `clearStandby`, `dropSlot`, `fence`, `promote` and
      `proveWrite` return design 3.'s exact texts (snapshot tests).
      - Each throws on a name, slot or address that fails its check.
      - No text holds a password; the copy reads `OPSCREW_REPLICATOR_PASSWORD` inside the
        container.
    - **The readings:** a script and a parser for the primary (`pg_stat_replication`,
      `pg_replication_slots`, `pg_database_size('app')`, and `pg_stat_wal`'s `wal_bytes` with
      `stats_reset`) and for the standby (`pg_is_in_recovery()`,
      `pg_last_xact_replay_timestamp()`).
      - They return a typed result, with `notConnected` when no row matches the standby's
        `application_name`.
      - They are refused with a plain error when a line doesn't match its format.
      - `NULL` lags on an idle database read as zero.
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/agents && npx vitest run --root packages/agents src/replica && pnpm lint`
  - **Effort:** high

## Wave 3 (after wave 2, in parallel)

- [x] T5704 [US1] Provision adds, copies and removes a replica
  - **Owns:** `packages/agents/src/replica/bootstrap.ts` (new),
    `packages/agents/src/provision/replica.ts` (new), `packages/agents/src/provision/run.ts`,
    `packages/agents/src/provision/server-fit.ts`, and their tests.
  - **Reads:** design 4., plan 17.; `move/index.ts` and `move/shells.ts` (remote shells and
    resumable steps after the deploy); `move/finish.ts` (an approval with its audit);
    `provision/disk-guard.ts` (`catalogFor`); `provision/postgres-logins.ts` (notices).
  - **Depends:** T5702, T5703.
  - **Accept:**
    - **The cap:** an absent `maxSlotWalKeepGb` becomes the smaller of 10 and 20 % of the
      primary's disk (the catalogue's `diskGb`, or `df` on a server the user owns), or 10 when
      unknown. It is written into the plan, with one line saying so.
    - **The plan text:** for a deployed primary it says the database restarts once and gives the
      copy's size. For a replica at another provider it gives the cost note, with the size and the
      daily estimate and no price.
    - **The copy:** after a successful deploy, the copy asks one `remote-exec` approval.
      - Refused, nothing runs.
      - Approved, `copyStandby` runs on the standby's server, provision waits for `streaming`,
        records `deployment.replicas[db]` (`server`, `major`) and audits.
      - It says the read variables name the standby from the next publish.
      - A rerun after a failed copy works again; the inactive slot is dropped first.
    - **Removal:** with `replica` removed and a record left, the plan says the slot is dropped
      and the database restarts. After the deploy, `dropSlot` runs and the record is cleared.
    - **Refusal:** a fenced record or a `lost` slot makes the copy refuse with
      `npx opscrew db replica rebuild` as the next step. Other work goes on.
    - **Server-fit** counts the standby's memory and its pooler's on its server.
    - **Without `replica`,** provision's output and calls are unchanged.
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/agents && npx vitest run --root packages/agents src/replica src/provision && pnpm lint`
  - **Effort:** xhigh

- [x] T5705 [US1] Design sizes the replica's server
  - **Owns:** `packages/agents/src/design/**`.
  - **Reads:** design 5.; `design/servers.ts`, `design/sizing.ts`, `design/placement.ts`;
    `docs/guide/split-placement.md`.
  - **Depends:** T5702.
  - **Accept:**
    - **Sizing and the network:** a replica's server without `location` or `serverType` is
      filled in like any extra server, sized for the database's memory (and the pooler's 32 MB),
      and is a member of the network.
    - **The summary,** for a replica at another provider, has design 5.'s line.
    - **Without `replica`,** design's output is unchanged.
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/agents && npx vitest run --root packages/agents src/design && pnpm lint`
  - **Effort:** medium

- [x] T5706 [US2] Status and advise show the replica
  - **Owns:** `packages/agents/src/status/**`, `packages/agents/src/advise/**`, and their tests.
  - **Reads:** design 6.; T5703's readings; `status/components.ts`, `advise/database.ts`,
    `advise/rules/database.ts`.
  - **Depends:** T5703.
  - **Accept:**
    - **Status:** from fake readings it prints design 6.'s lines for streaming, not connected,
      `lost` and fenced.
    - **Advise:** it has a warning at `unreserved` with `safe_wal_size`, and an explanation at
      `lost` naming `npx opscrew db replica rebuild`. Nothing at `reserved` or `extended`.
    - **Read-only:** both only read (the fake shell sees only `SELECT`s), and an unreachable
      server gives a line, not a failure.
    - **Without `replica`,** status and advise are unchanged.
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/agents && npx vitest run --root packages/agents src/status src/advise && pnpm lint`
  - **Effort:** high

- [x] T5707 [US1] [US3] The Docker test
  - **Owns:** `packages/agents/src/replica/replica.docker.test.ts` (new).
  - **Reads:** the test plan in plan.md; 050's `pooler.docker.test.ts` and 047's
    `postgres-logins.docker.test.ts` as the pattern.
  - **Depends:** T5702, T5703.
  - **Accept:** gated by `OPSCREW_DOCKER_TESTS=1`. From the rendered files, two Compose projects
    stand in for the two servers, on one Docker network with fixed addresses:
    - **The hba file:** its image rules equal the active lines the pinned image writes into a
      fresh data folder.
    - **Before the copy:** the standby's start rule leaves its empty folder stopped.
    - **Streaming:** the primary creates `replicator`; `copyStandby` runs and streams; a row
      written on the primary is read on the standby within 10 seconds; a write on the standby
      fails.
    - **The readings** show `streaming`, a byte lag and slot `reserved`.
    - **The switch:** `fence` stops the primary with restart `no`; `promote` and `proveWrite`
      succeed on the standby.
    - **Cleanup:** nothing is left behind (containers, networks and folders listed).
  - **Verify:** `OPSCREW_DOCKER_TESTS=1 OPSCREW_TEST_TMP=D:/opscrew-test-tmp npx vitest run --root packages/agents src/replica/replica.docker.test.ts && pnpm lint`
  - **Effort:** high

- [x] T5711 [US1] [US3] The standby in the deploy's other scripts (lead, from T5702's report)
  - **Owns:** `packages/iac-templates/src/workflow/switch.ts`, `workflow/servers.ts`,
    `workflow/gitlab.ts`, `catalog/pooler.ts`, and their tests.
  - **Reads:** T5702's `standbyStart` and `placedReplica` (`catalog/replica.ts`, `runtime/move.ts`).
  - **Depends:** T5702.
  - **Accept:**
    - **A standby on the app's server** (after a promotion) gets `standbyStart(plan, APP_SERVER)`
      in the app server's start script, before its `up`. Every server's standby step runs before
      the primary's.
    - **The port repair** (`portRepair`) never recreates a standby. A standby whose port is missing
      is handled by `standbyStart`, which starts it only when `standby.signal` is there.
    - **GitLab's deploy** gets the same standby rule as GitHub's, wherever it deploys extra servers.
    - **The pooler** started beside a standby or a primary doesn't keep
      `OPSCREW_REPLICATOR_PASSWORD` in its environment.
    - **Export `standbysPublished(plan, server)`** from `@opscrew/iac-templates`: each standby a
      server publishes, with its port and its pooler's (6432) when it has one. The lead then wires
      it into `agents/src/network/inputs.ts` at merge, so the standby's pooler gets its filter rule
      too (from T5712: after a promotion the app reaches the new primary through that pooler).
    - **Without `replica`,** every rendered file is byte for byte as before.
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/iac-templates && pnpm lint`
  - **Effort:** high

- [x] T5712 [US1] The network filter and rotate (lead, from T5702's report)
  - **Owns:** `packages/agents/src/network/**`, `packages/agents/src/rotate/**`, and their tests.
  - **Reads:** T5702's rendered ports and `replicator-password` secret; `secure/servers.ts`.
  - **Depends:** T5702.
  - **Accept:**
    - **The filter:** the primary's 5432 rule admits the standby server's private address, so
      replication isn't dropped. The standby's published port admits the app's and the copies'
      addresses, like the primary's. A test covers both.
    - **Rotate** leaves `replicator-password` unchanged, and says it is kept and why (lead's answer
      2: rotating it also needs the standby's `primary_conninfo`). The database's other secrets
      rotate as before.
    - **Without `replica`,** the filter and rotate are unchanged.
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/agents && npx vitest run --root packages/agents src/network src/rotate && pnpm lint`
  - **Effort:** high

## Wave 4 (after T5704, T5706, T5711 and T5712, in parallel)

- [x] T5708 [US3] Promote and rebuild
  - **Owns:** `packages/agents/src/replica/promote.ts`, `packages/agents/src/replica/rebuild.ts`,
    `packages/agents/src/replica/index.ts` (all new), `packages/agents/src/index.ts` (the replica
    exports), `packages/agents/src/snapshot/server.ts`, `packages/agents/src/snapshot/restore.ts`
    (one line of its plan), and their tests.
  - **Reads:** design 7., plan 19.–22.; `move/window.ts` (`switchedEnv`, the app's restart);
    `move/deploys.ts` (pausing deploys); `move/finish.ts`; T5704's `bootstrap.ts`.
  - **Depends:** T5704, T5706.
  - **Accept:**
    - **Guard before clearing (lead, from T5703):** `clearStandby` cannot tell a standby from a
      primary, so the rebuild runs it only on the server `deployment.replicas.<db>` records as the
      standby, or on the old primary recorded as fenced; any other server is refused before
      anything is deleted, with a test.
    - **Promote with the primary reachable:** one approval, with `allowDestroy` and the
      standby's server as `confirmPhrase`, whose details show the lag.
      - The fake shells see, in order: the pause, `fence`, `promote`, `proveWrite`, the env
        rewrite and restart on every app server (and the new primary's pooler), then the health
        check.
      - The plan is then written as plan 20. says, and each step has an audit entry.
    - **Promote with the primary unreachable:** a second approval naming the old server, and
      nothing changes until it is approved.
    - **Failures:** a refused approval changes nothing. A failed step stops the run, says what
      was done and how to resume, and leaves the plan file as it was.
    - **Rebuild:** one approval with `allowDestroy` and the replica's server, then `fence` (when
      fenced), `clearStandby`, `copyStandby` and the wait. The record is written without
      `fencedAt`.
    - **Restores:** a whole-server restore of either server runs the rebuild after the restore in
      the same plan. The snapshot restore's plan says the standby follows through replication.
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/agents && npx vitest run --root packages/agents src/replica src/snapshot && pnpm lint`
  - **Effort:** xhigh

- [x] T5709 [US4] The guide
  - **Owns:** `docs/guide/databases.md` (a section).
  - **Reads:** design 9.; research 7 and 9; spec's edge cases; the names in T5702's and T5704's
    code.
  - **Depends:** T5702, T5704.
  - **Accept:**
    - **Its contents:** design 9.'s list, with each framework's configuration taken from its
      official guide (research 7), "a replica is not a backup", and how to copy an old primary's
      folder before a rebuild.
    - **Its names** (fields, variables, commands) match the code.
  - **Verify:** `pnpm lint`
  - **Effort:** medium

## Wave 5 (after T5708)

- [x] T5710 [US3] The CLI commands and the MCP tool
  - **Owns:** `packages/cli/src/commands/db.ts` (new), `packages/cli/src/commands/index.ts`,
    `packages/mcp-server/src/tools/db.ts` (new), `packages/mcp-server/src/server.ts`, and their
    tests (with `packages/mcp-server/src/tool-list-size.test.ts` if the new tool needs it).
  - **Reads:** design 8.; `packages/cli/src/commands/restore.ts` (flags, `FlagConfirmation`,
    `--plan-only`); `packages/mcp-server/src/tools/apps.ts` and `tools/elicitation.ts` (a typed
    name in the dialog).
  - **Depends:** T5708.
  - **Accept:**
    - **The CLI:** `opscrew db promote` and `opscrew db replica rebuild` take design 8.'s flags.
      - `--plan-only` prints the plan and its hash and changes nothing.
      - `--approve` with another hash is refused with exit code 2.
      - A script needs `--confirm` (and `--confirm-off` when the old server is unreachable).
    - **MCP:** `opscrew_db_promote` returns the plan and hash without a dialog, and promotes only
      after the dialog's typed name(s) match.
    - **Help:** both commands show in `--help` after `restore`.
  - **Verify:** `pnpm turbo run typecheck test --filter=opscrew --filter=@opscrew/mcp-server && pnpm lint`
  - **Effort:** high

## The lead's wave

- [x] T5790 (lead) A fresh review of the merged waves (an Opus subagent per AGENTS.md).
  - **Also (from T5706):** a drift test in `packages/agents/src/drift/` showing that a standby's
    container on its server is no "not a component" difference (the fix is in `status/components.ts`).
- [x] T5791 (lead) The live pass, its steps in the pull request for the founder.
  - **Same provider first:** two servers at one provider, the app deployed, a replica added,
    `status`, a promotion with the old primary reachable, then its rebuild. It checks SC-5703.
  - **Cross-provider second:** the standby at a second provider, the cost note read, the first
    copy through the mesh (the MTU), then a promotion.
  - **Cleanup:** nothing is left on the accounts (listed).
- [x] T5792 (lead) The close:
  - **Done (2026-12-03):** the fresh review's findings fixed (two fix branches), the simplify
    pass, the guide, spec and deploy skill brought in line, T5710's leftovers, the drift test, the
    Docker test extended (it found the standby check's exit-code bug, fixed), the cold restore's
    rebuild line, the live-pass steps and the coverage row. The changelog line goes into 0.2.14's
    entry at the release. The live pass is the founder's.
  - a `/simplify` pass over the feature's diff;
  - the guide read against the code;
  - a row in `docs/e2e-coverage.md` with the live pass's status ("N of M steps");
  - the changelog line: "A PostgreSQL standby on a second server, with read variables, status and
    advise readings, and an approved switch (`opscrew db promote`)."
  - from T5710: the guide shows the optional `[db]` argument and the MCP tool's `planHash`;
    `typedApprovalRefused` in `replica/promote.ts` names `--confirm-off` for the second approval;
    `plugin/skills/opscrew-deploy/SKILL.md` lists `opscrew_db_promote`; `plan-only.test.ts`'s list
    includes `db`. The MCP tool list is at 39,457 of 40,000 characters.
  - from T5790's review (docs and spec, after the code fixes land): the guide says a removed
    standby's server must go too (or run something), names the app's login (`app` without
    `logins: separate`), warns that reads sent to a down or `lost` standby fail or go stale, and
    gives the path when the app's own server held the primary (promote, then `retarget`); the
    spec's FR-5710 says the slot drop is its own approval after the deploy; the snapshot restore's
    standby line is not shown for a cold restore into a new folder; the Docker test adds a
    copied standby started by `standbyStart`, the pooler recreated in the `standby` profile, and
    `docker compose port` on a profiled service.
