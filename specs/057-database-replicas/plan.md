# Implementation Plan: Database replicas and a standby switch

**Branch**: `057-database-replicas` | **Date**: 2026-12-02 | **Spec**: [spec.md](spec.md)
**Input**: [research.md](research.md) (official sources: postgresql.org, the image's Docker Hub
docs, wireguard.com, the frameworks' guides). Issue #83.

## Summary

An optional `replica: { server }` on a PostgreSQL service adds a standby on a second server of the
app's private network. The rendered primary and standby run the same pinned image and the same
settings, with streaming replication on, a disk cap on the slot, and a `pg_hba.conf` OpsCrew
renders. Provision copies the standby once through an approved plan. The app gets
`DATABASE_REPLICA_URL` for reads. `status` and `advise` read the replication state.
`opscrew db promote` switches the app to the standby through a plan approved by its hash, after
fencing the old primary. `opscrew db replica rebuild` copies a standby again. Nothing changes for
plans without `replica`.

## Technical Context

TypeScript strict ESM, as in every package. No new dependency, no new image.

| Package | What changes |
|---|---|
| `@opscrew/plan-schema` | the field, `deployment.replicas`, and the refusals; the lead's task (a shared file) |
| `@opscrew/iac-templates` | the primary's and standby's rendering, the app's variables, the deploy's start rule |
| `@opscrew/agents` | the server commands, provision's copy and removal, design's sizing, status and advise, promote and rebuild |
| `opscrew` (CLI) | `opscrew db promote` and `opscrew db replica rebuild` |
| `@opscrew/mcp-server` | `opscrew_db_promote` |
| docs | `docs/guide/databases.md` gets a section |

Tests use Vitest with fakes, and one Docker test gated by `OPSCREW_DOCKER_TESTS=1`.

## Constitution Check

| Principle | How |
|---|---|
| I. Safety gate | Every mutation goes through a plan the user approves by hash. Turning replication on or off is in the provision plan, which says the database restarts once. The standby's copy is a `remote-exec` approval showing the command. The promotion is one approval with `allowDestroy` and the standby server's name typed, plus the old server's name when it can't be fenced. The rebuild is one approval with `allowDestroy` and the server's name typed. Each step is appended to the audit log. Nothing promotes by itself. |
| IV. Secrets | The `replicator` password is a generated value, kept with the others on the user's computer, and handed to the servers through the deploy secrets into the services' env files (0600). The one-off copy reads it from its environment (`PGPASSWORD` set inside the container from the env file), never from a command line. `pg_basebackup -R` writes it into the standby's `postgresql.auto.conf` (0600, the `postgres` user's, inside the data folder on that server only). Plans, the audit log and output name the role, never the value; every command's output passes through the redactor. |
| V. Validation | The field is zod; every refusal happens in the plan's validation, before any change. Readings from `psql` are parsed by fixed formats and refused when they don't match. |
| VII. Test first | Each task starts with its failing test; the Docker test proves streaming, the readings, fencing and promotion on the pinned image. |
| VIII. Typed adapters | The server commands are fixed texts built from checked names and run through the existing remote shells (the move's), never ad-hoc. |
| X. Simplicity | One standby, asynchronous, no new component on the servers, no TLS inside WireGuard, no app-code edits. |

## Decisions

The lead's (2026-12-02), each with its reason:

1. **Asynchronous streaming replication with a physical slot.**
   - **The cap:** `max_slot_wal_keep_size` is the smaller of 10 GB and 20 % of the primary's data
     disk (10 GB when the disk is unknown), overridable as `replica.maxSlotWalKeepGb`. The slot
     guarantees the standby can catch up, and the cap stops a down standby from filling the
     primary's disk (research 2).
   - **`wal_log_hints=on` from the start**, so that `pg_rewind` stays possible later.
   - **No synchronous mode:** with one standby it hangs every commit while the standby is down
     (research 3).
2. **The replica is another extra server**, the path a database on its own server already uses,
   joined to the WireGuard network.
   - **Where it can sit:** the same provider or another one, chosen like any extra server.
   - **No PostgreSQL TLS:** WireGuard already encrypts and authenticates the link (research 6).
   - **Cross-provider traffic** is a cost note with volumes only (no price research).
   - **The live pass** is same-provider first (cheapest), cross-provider second.
3. **`pg_hba.conf` is a file OpsCrew renders and mounts** (`-c hba_file=/etc/opscrew/pg_hba.conf`).
   - **Its rules:** the image's default rules, plus `host replication replicator <ip>/32
     scram-sha-256` for both servers' private addresses.
   - **Why a rendered file:** an edit inside the data folder would be state OpsCrew doesn't
     render, and a promotion could not reverse it. With both addresses on both sides, a switch
     needs no file edit.
   - **An existing primary** restarts once to take the new settings, and the plan says so.
4. **The bootstrap:** a one-off container of the same pinned image runs
   `pg_basebackup -X stream -C -S <slot> -R`. The replicator's password is a deploy secret.
5. **The app gets `DATABASE_REPLICA_URL`,** plus `DB_READ_HOST`/`DB_READ_PORT` for Laravel-style
   apps. The guide shows each framework's lines and read-your-writes. No app-code edits.
6. **Status and advise** show the state, the lag (bytes and replay time) and the slot's
   `wal_status`. Advise warns at `unreserved` and explains `lost`, which needs
   `opscrew db replica rebuild`, an approved plan.
7. **Manual promotion only** (`opscrew db promote`, MCP `opscrew_db_promote`). The hash-approved
   plan:
   - fences the old primary;
   - promotes with `pg_promote()`;
   - repoints the app and restarts it, with the pooler;
   - audits each step.

   The founder ruled out automatic failover. The old primary becomes a standby again through a
   fresh basebackup; `pg_rewind` is a later option.
8. **Backups and snapshot drills stay on the primary.** A replica is not a backup.
9. **A major version upgrade is refused while a replica exists:** remove it, upgrade, add a new
   one. Physical replication needs one major version on both sides.
10. **The plan-schema change** is the lead's (a shared file), in its own task, so it needs no
    issue.
11. **Tests:**
    - unit tests on the rendered files and commands;
    - one real-Docker test;
    - live-pass steps in the pull request for the founder.

Technical choices made in this plan (the smaller solution each time):

12. **The field sits on the service entry** (`services[].replica`, beside `server`), as the lead
    wrote it, refused on every kind but `postgres`. Its `server` may be `app` only after a
    promotion moved the primary off the app's server.
13. **`deployment.replicas.<db>: { server, major, fencedAt? }`** records a standby once it
    streams, the way `deployment.placement` records services. It tells:
    - the renderer whether the app's read variables name the standby (recorded, not fenced) or
      the primary;
    - provision whether a standby still needs its copy, or whether a removed one still has a slot
      to drop;
    - the schema which major the standby was built on, which is what refuses a major upgrade.
14. **The standby's service is rendered like the primary's**: the same Compose name `<db>`, the
    same image, command, `hba_file`, env file and data folder `/srv/data/<app>/<db>`, published on
    its own server's private address.
    - **Why:** a promoted standby becomes the primary without a recreate, and the old primary's
      server already has the standby's rendering.
    - **What tells them apart** is the folder: the deploy's step for the replica's server starts
      `<db>` (and its pooler) only when `standby.signal` is in the folder, and otherwise stops it
      with its restart off.
    - **What that covers:**
      - an empty new standby never runs `initdb` as a second primary;
      - a fenced old primary is never started by a deploy;
      - an old primary that came back after an unreachable fence is stopped by the next deploy.
15. **The primary's service is published on its server's private address** whenever it has a
    replica (also on the app's server), so the standby reaches it.
16. **The pooler (050) is rendered beside the standby too**, pointing at its local `<db>`. The app
    never uses it while that server is the standby. After a promotion the app's address names it,
    and the promotion restarts it so it opens fresh connections. The replica's read variables are
    direct (port 5432), as research 7 recommends.
17. **The copy runs from provision, not from the deploy.**
    - **The deploy** brings the primary's settings, the role and the standby's server up.
    - **Provision**, after that deploy, asks one `remote-exec` approval and runs the one-off copy
      on the standby's server. It then starts `<db>` there, waits for `streaming`, and records
      `deployment.replicas`.
    - **Why provision:** the deploy runs the extra servers before the app's server, so it could not
      copy from a primary on the app's server whose role and rules it hasn't set yet.
    - **The read variables** name the standby from the next publish. Provision says so, as a
      move's steps do.
18. **The role** comes from a one-time setup step on the primary (`ServiceInitStep`: a check
    whether `replicator` exists with `REPLICATION`, and a run that creates it with its password
    from the env file over the socket, as 047's logins are made). The slot comes from
    `pg_basebackup -C`. A retried copy first drops the slot if it is inactive.
19. **The promotion pauses the app's deploys** (`OPSCREW_DEPLOY_PAUSED`, reason `promote`, as a
    move's window does) until the next `opscrew provision` publishes the rewritten files, so a
    deploy from the old files can't point the app back at the old primary.
20. **After a promotion the plan says:**
    - `services[db].server` is the former standby's server;
    - `replica.server` is the old primary's server;
    - `deployment.replicas[db]` has `fencedAt`;
    - `deployment.placement[db]` is the new server.
21. **The rebuild deletes the old data in place** (after `allowDestroy` and the typed name) rather
    than keeping it aside.
    - **Why:** a small server may lack the space for a second copy.
    - **What the user already accepted:** for an old primary, its writes the standby never got;
      the promotion's plan showed the lag.
    - **To keep them anyway,** the guide shows how to copy the folder first.
22. **Restores.**
    - **A snapshot restore** (`DROP DATABASE … ; pg_restore`) is SQL on the primary, so it
      replicates. Its plan says so, and no rebuild is needed. This narrows decision 8's "the
      standby is rebuilt after a database restore" to restores that replace a data folder.
    - **A whole-server restore** (`restore --server`) of either server replaces a data folder, so
      its plan rebuilds the standby afterwards.
23. **The `replicator` password is not rotated in this feature.** It has no rotation entry;
    `opscrew rotate` leaves it out and says so. Rotating it needs a change on the standby
    (`primary_conninfo`) that a later slice can add.
24. **Deploy order:** the standby's server is updated before the primary's, so an image update
    never leaves the standby on an older minor than the primary (research 10). When the primary
    is on the app's server, the extra servers already go first.

## Design

### 1. The plan (`plan-schema`, plan 12., 13.)

```yaml
servers:
  - name: data
    target: { provider: hetzner, mode: vps-compose }
  - name: standby
    target: { provider: hetzner, mode: vps-compose }
services:
  - kind: postgres
    name: db
    server: data
    replica:
      server: standby
      maxSlotWalKeepGb: 8   # provision fills it in
```

- **The field:** `replica: z.strictObject({ server, maxSlotWalKeepGb: z.int().min(1).max(1000).optional() }).optional()`
  on the service entry. `deployment.replicas: z.record(ComponentName, { server, major, fencedAt? })`
  is optional.
- **Refusals**, each with its next step:
  - a kind other than `postgres`;
  - a target without extra servers;
  - `replica.server` that is not `app` or a server of `servers[]`, or that equals the primary's
    server;
  - a server missing from `network`;
  - `plan.move` of that service, or `plan.retarget`;
  - a recorded `major` that differs from `version` ("remove `replica`, run provision, upgrade,
    then add a new replica");
  - a recorded `server` that differs from `replica.server` while not fenced ("remove the replica
    first, then add the new one").
- **`checkPlacement`** counts a replica's server as running something.
- **Helpers:** `postgresReplica(service)`, `replicaSlot(service)` (`opscrew_<server>`, hyphens as
  underscores), and `replicasOn(plan, server)`.
- **Regeneration:** `plan.schema.json` is generated again (`pnpm --filter @opscrew/plan-schema gen:schemas`).

### 2. The rendering (`iac-templates`, plan 14.–16., 24.)

- **The command, on both servers, only with `replica`:** `postgres -c wal_level=replica
  -c wal_log_hints=on -c max_slot_wal_keep_size=<n>GB -c hba_file=/etc/opscrew/pg_hba.conf`. The
  image's entrypoint still runs first (the `command` keeps `postgres` as its first word).
- **`pg_hba.conf`:**
  - a `ServiceConfigFile` in `<runtimeDir>/services/<db>/`, mounted read-only;
  - the active lines of the pinned image's generated file, in order (the Docker test compares
    them);
  - then the two `host replication replicator <ip>/32 scram-sha-256` lines.
- **The secret:** `replicator-password` (`hex32`) joins `serviceSecrets` with a replica, in the
  database's env file on both servers as `OPSCREW_REPLICATOR_PASSWORD`.
- **The setup step on the primary** (plan 18.): it creates the role with that password. It runs
  only on the primary's server.
- **The standby's service** on `replica.server`: the same service, published on that server's
  private address, with the pooler beside it when the database has one. Its deploy step starts
  `<db>` (and the pooler) only when `/srv/data/<app>/<db>/standby.signal` exists; otherwise it
  stops them and sets their restart to `no`. No setup step runs there.
- **Published addresses:** the primary is published on its server's private address whenever it
  has a replica.
- **The app's variables** (every server that runs the app, workers, cron or copies):
  - `DATABASE_REPLICA_URL` has the form and login of the app's `DATABASE_URL`, direct to port
    5432;
  - with the split settings, `DB_READ_HOST` and `DB_READ_PORT` too;
  - they name the standby (its Compose name on its own server, else its private address) when
    `deployment.replicas[db]` is recorded without `fencedAt`, and the primary otherwise;
  - the release's env (`release.db.env`) gets none of them.
- **Snapshots, drills and rollbacks** see only the primary (`servicesOn` is unchanged), so they
  never run on the standby.
- **Deploy order** (plan 24.).
- **Byte for byte:** without `replica`, every rendered file is as before.

### 3. The server commands (`agents/src/replica`)

Fixed texts from checked names (`/^[a-z][a-z0-9-]*$/`, slots `/^opscrew_[a-z0-9_]+$/`, addresses
inside `inPrivateNetworks`). Each runs as `deploy` in the app's folder:

| Command | What it runs |
|---|---|
| `copyStandby` | refuses unless the data folder is empty (a rebuild empties it first with `clearStandby`); drops the slot on the primary if it is inactive; `docker compose run --rm --no-deps --entrypoint sh <db> -c 'PGPASSWORD="$OPSCREW_REPLICATOR_PASSWORD" pg_basebackup -h <primary ip> -U replicator -D "$PGDATA" -X stream -C -S <slot> -R --checkpoint=fast -d "application_name=<server>"'`; then `docker compose up -d <db>` |
| `clearStandby` | stops `<db>` and deletes the contents of its data folder (the rebuild's, approved with `allowDestroy`) |
| `dropSlot` | on the primary, `SELECT pg_drop_replication_slot(...)` when the slot exists and is inactive |
| `fence` | on the old primary: `docker update --restart=no` on `<db>` and its pooler, then `docker stop` on both |
| `promote` | `SELECT pg_promote(wait => true, wait_seconds => 60)` on the standby, then a check that `pg_is_in_recovery()` is false |
| `proveWrite` | `SELECT txid_current()` (fails on a standby), then `pg_is_in_recovery()` |
| readings | primary: `pg_stat_replication` (state, `replay_lag`, the bytes between `pg_current_wal_lsn()` and `replay_lsn`) and `pg_replication_slots` (`active`, `wal_status`, `safe_wal_size`, retained bytes). Standby: `pg_is_in_recovery()`, `pg_last_xact_replay_timestamp()`. Fixed `SELECT`s with a mark per line, parsed with zod. |

The SQL goes on standard input to `psql` as the image's `app` login over the container's socket,
as advise's database check does, bounded by `statement_timeout`.

### 4. Provision (plan 17.)

- **Before rendering:** fills `maxSlotWalKeepGb` when absent, from the primary's disk:
  - on a cloud server, the catalogue offer's `diskGb` for its type (`catalogFor`, as `disk-guard`
    reads it);
  - on a server the user owns, `df` of `/srv/data`;
  - unknown, 10.

  It writes the value into the plan and says so.
- **Its plan text, with a replica added:**
  - for an existing primary, the database restarts once;
  - the first copy's size (`pg_database_size('app')`, read-only, when deployed; "empty" for a new
    database);
  - for another provider, the cost note: the size, and a daily change estimate from `pg_stat_wal`
    (`wal_bytes` over the time since `stats_reset`), with "compare these with <provider>'s
    traffic terms".
- **After the deploy run succeeded:** a `remote-exec` approval for the copy, then `copyStandby`.
  It waits for `streaming` (up to 10 minutes, saying the size while it waits), records
  `deployment.replicas[db]` and audits. It says the read variables name the standby from the next
  publish.
- **With `replica` removed** while still recorded: the plan says the slot is dropped and the
  database restarts once. After the deploy it runs `dropSlot` and clears the record. The server
  leaves through the existing extra-server removal, with its typed name.
- **A fenced record, or a `lost` slot**, makes provision refuse the standby's copy and point at
  `opscrew db replica rebuild`; the rest of the plan goes on.
- **Server-fit** counts the standby's memory (and the pooler's 32 MB) on its server.

### 5. Design

- **Sizing:** the replica's server is sized for the database's memory (and the pooler's), filled
  in like any extra server (location from the primary's server, the smallest fitting type), and
  joined to the network.
- **The summary**, for a replica at another provider, adds one line: the traffic leaves the
  primary's provider, and provision shows the volumes.

### 6. Status and advise

- **Status:** under the database's line, one replica line, for example
  `replica on standby (hetzner): streaming, 120 kB behind, replay 0.3 s, slot reserved`. Not
  connected: `replica on standby: not connected, slot extended, 2.1 GB kept`. Fenced: `standby is
  the old primary, stopped; run npx opscrew db replica rebuild`.
- **Advise** adds two rules to its database rules:
  - **`unreserved`:** a warning with `safe_wal_size` and the next check;
  - **`lost`:** an explanation and the rebuild command.

  Both use the same readings.

### 7. Promote and rebuild

- **`promoteReplica`:**
  - **Read first:** the standby's readings, and the primary's when reachable (lag, last replay
    time).
  - **One approval:** `remote-exec`, `allowDestroy`, `confirmPhrase` the standby's server.
  - **When `fence` can't reach the old primary,** a second approval whose `confirmPhrase` is the
    old server's name, saying it must be off (the provider's console).
  - **The steps, in order, each audited:**
    1. pause the deploys;
    2. `fence`;
    3. `promote`;
    4. `proveWrite`;
    5. the app's env files are rewritten from the rendering of the new plan (the move window's
       `switchedEnv` path) on every server that runs the app, with the app's processes and the
       new primary's pooler restarted;
    6. the health route is checked;
    7. the plan is written (plan 20.).
  - **When a step fails,** the run stops, saying what was done and the command that resumes it.
    The plan file changes only at the end.
- **`rebuildReplica`:**
  - **Read first:** the record and the readings.
  - **One approval:** `remote-exec`, `allowDestroy`, `confirmPhrase` the replica's server.
  - **The steps:** `fence` again when the record is fenced; `clearStandby`; `copyStandby`; wait
    for `streaming`; then record (clearing `fencedAt`).
- **The whole-server restore** (`restoreServerSnapshot`) of the primary's or the standby's server
  adds the rebuild to its plan and runs it after the restore. The snapshot restore's plan gets one
  line saying the standby follows through replication.

### 8. CLI and MCP

- **`opscrew db promote`:** `--env`, `--plan-only`, `--approve <hash>`, `--confirm <server>`,
  `--confirm-off <server>` (the old one, when unreachable).
- **`opscrew db replica rebuild`:** `--env`, `--plan-only`, `--approve <hash>`,
  `--confirm <server>`.
- **The flags** follow `restore`'s, with the same refusals (`--approve` with `--plan-only`, and so
  on).
- **MCP `opscrew_db_promote`:** without an approved dialog it returns the plan and its hash. With
  it, it promotes after the client's dialog for the typed name(s) (`elicitation.ts`, as
  `opscrew_app_remove` does).

### 9. Guide

A "Read replicas and a standby" section in `docs/guide/databases.md`:

- adding a replica;
- the disk limit;
- not a backup;
- the read variables and each framework's lines (Rails `database.yml` and `connects_to`, Laravel's
  `read`/`write` with `sticky`, Django's router with `allow_migrate` false for the replica,
  Prisma's `@prisma/extension-read-replicas`, SQLAlchemy reader and writer sessions);
- read-your-writes, and what a standby refuses;
- the cross-provider traffic;
- `opscrew db promote` and its fencing;
- `opscrew db replica rebuild`;
- upgrades;
- removal.

## Test plan

- **Unit tests (Vitest, fakes):**
  - the schema's refusals and helpers;
  - the rendered files with and without `replica`: both servers' Compose, the hba file, the env
    files, the variables before and after the record, and the fenced case;
  - each server command's exact text, and its refusal of a bad name;
  - the readings' parsing;
  - provision's plan text, copy, record and removal;
  - design's sizing;
  - status and advise lines;
  - promote's order of steps, both approvals, a refused approval, a failed fence and a failed
    promote;
  - the rebuild;
  - the CLI flags and the MCP tool.
- **Docker** (`packages/agents/src/replica/replica.docker.test.ts`, gated): from the rendered files
  on two Compose projects on one Docker network standing in for the two servers:
  - the hba file's image rules equal the pinned image's own;
  - the role is created, the copy runs and streams, and a written row reaches the standby;
  - the readings show `streaming`, the byte lag and slot `reserved`;
  - the deploy's start rule leaves an empty standby folder stopped;
  - fence, then promote: the old primary is stopped with restart `no`, and the new one takes a
    write;
  - nothing is left behind.
- **Live pass** (the founder runs it, its steps in the pull request):
  - same provider: two servers, the app deployed, a replica added, status, a promotion with the
    old primary reachable, a rebuild of it;
  - cross-provider: the same with the standby at a second provider, the cost note checked, the
    MTU checked with the first copy.

## Complexity Tracking

None.

## The lead's answers (2026-12-02)

1. **Restores (plan 22.):** confirmed. A snapshot restore is SQL on the primary and replicates.
   Only a whole-server restore of either server rebuilds the standby.
2. **The replicator password (plan 23.):** not rotated in this slice. `opscrew rotate` says it is
   kept and why. Rotating it, including the standby's `primary_conninfo`, is a follow-up.
3. **The rebuild (plan 21.):** it deletes the old data in place after `allowDestroy` and the typed
   server name. The guide shows how to copy the folder first.
4. **Deploys pause after a promotion (plan 19.):** accepted. Without the pause, a deploy from the
   old files would point the app back at the old primary.
5. **`services[].replica`:** stays beside `server`. It is a placement, like `server`, not an
   option like `pooler`.
6. **`replica.server: app`:** accepted, for the rebuilt old primary after a promotion.
7. **The pooler beside the standby (plan 16.):** accepted. It is restarted at promotion.

## Follow-ups (lead)

- **A standby on the app's server** (after a promotion, `replica.server: app`): design doesn't
  yet add the standby's memory to the app server's own sizing (found in T5705).
- **The typed confirmation** (lead, from T5709) for `opscrew db promote` and
  `opscrew db replica rebuild` is the plan's server name (`standby`), not the provider's server
  name.
- **Choosing the database** (lead, from T5709): both commands take an optional database name
  (`opscrew db promote [<db>]`). It is required only when the plan has more than one database
  with a replica; otherwise it is inferred. T5708 and T5710 build it this way, and the guide's
  examples match.
- **Deploy order after a promotion** (from T5711): with the standby on the app's server and the
  primary on an extra server, the extra server's step (the primary) runs before the app's
  start, so the primary updates first. The standby reconnects on its own, so nothing breaks; an
  early app-server step in `workflow/index.ts` would restore "standby first".
- **GitLab and Azure Pipelines deploy no extra servers** (from T5711), so a replica, like any
  extra server, needs GitHub Actions. 059's close makes the schema refuse extra servers for those
  CI providers.
