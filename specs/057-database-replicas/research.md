# Research 057: PostgreSQL streaming replicas and a manual standby switch

Date: 2026-12-02. Sources are official only. "NOT VERIFIED" marks claims I could not confirm from an official page. The docs I fetched are the "current" PostgreSQL docs (the newest major); version notes back to 14 are given where the pages say so. OpsCrew runs PostgreSQL 17 today (`docs/guide/databases.md`).

## 0. What OpsCrew has today (read from the repo)

- The `postgres` service (`packages/iac-templates/src/catalog/entries.ts`, `POSTGRES`): the official `postgres` image pinned by digest, data in `/var/lib/postgresql/data` (bind-mounted at `/srv/data/<app>/db`), env `POSTGRES_USER=app`, `POSTGRES_DB=app`, `POSTGRES_PASSWORD`, healthcheck `pg_isready`, one-time init steps (extensions, the two logins of 047) in `postgresInit`.
- Placement (ADR 0022, 018): the database can live on its own "extra" server, linked to the app server by a per-app WireGuard mesh. Example from `packages/iac-templates/src/runbook`: `app` is 10.200.4.1 and `db` is 10.200.4.2, both UDP 51820 on interface `wg-opscrew0`. The server firewall (`server-firewall.ts`) accepts everything arriving on `wg-opscrew*` and drops other inbound traffic, so a replica's port 5432 never needs to be open to the internet.
- ADR 0039 (033): copies of the app run on several servers across a provider mix; backing services on `app` are published on `app`'s WireGuard IP; `design` warns when copy servers sit in another provider or region than the database. A copy at provider B still talks to a single writable database at provider A, which is the gap 057 closes (read replica near the copies, standby if A fails).
- Snapshots (`workflow/snapshots.ts`): a snapshot of PostgreSQL is `pg_dump -h <host> -U app -Fc -f <file> app` with `PGPASSWORD` from the container; restore drills restore the latest snapshot into a throwaway container (ADR 0034).
- The pooler (050) runs in session mode between the app and PostgreSQL; migrations and workers connect to PostgreSQL directly.

## 1. Streaming replication setup

### 1.1 Primary settings

Source: https://www.postgresql.org/docs/current/runtime-config-replication.html and https://www.postgresql.org/docs/current/warm-standby.html

| Setting | Default (current docs) | What we set |
|---|---|---|
| `wal_level` | `replica` (my knowledge; the docs I fetched say only that replication slots need `wal_level` at `replica` or higher; the default NOT VERIFIED) | `replica` explicitly, so a changed default never matters |
| `max_wal_senders` | 10 | 10 is enough for a few standbys plus `pg_basebackup`, which uses a sender too (and a second one with `-X stream`). Leave the default. |
| `max_replication_slots` | 10 | default is enough |
| `hot_standby` | `on` | default; matters on the standby only. Needs a restart to change. |
| `wal_keep_size` | 0 | see section 2 |
| `max_slot_wal_keep_size` | -1 (unlimited) | see section 2 |

`max_wal_senders` and `max_replication_slots` change only at server start. On an existing primary, applying them is one restart, so the plan must say so. The official image takes server settings as `-c` flags in the container's `command` (Docker Hub docs: "any option available in a `.conf` file can be set via `-c`"), for example `postgres -c wal_level=replica -c max_wal_senders=10 -c max_replication_slots=10 -c max_slot_wal_keep_size=...`. Source: https://github.com/docker-library/docs/blob/master/postgres/README.md

### 1.2 The replication role and `pg_hba.conf`

The docs recommend "a dedicated user account with `REPLICATION` and `LOGIN` privileges" and an entry with the database field set to `replication`. Their example: `host replication foo 192.168.1.100/32 scram-sha-256`. Source: warm-standby.html.

For OpsCrew:

```sql
CREATE ROLE replicator WITH REPLICATION LOGIN PASSWORD '<generated>';
```

```
# pg_hba.conf on the primary: the standby's private WireGuard address only
host  replication  replicator  10.200.4.3/32  scram-sha-256
```

- `all` in the database column does not match replication connections; the `replication` keyword must be written (the `pg_hba.conf` page says so; I read it only through the docs' replication page, so exact wording is NOT VERIFIED here). The image's own line, which it appends on a new data directory, is `host all all all $POSTGRES_HOST_AUTH_METHOD` (default `scram-sha-256` since 14), so the replication line has to be added by us. Source: Docker Hub docs above.
- The role is separate from `app` and from 047's owner and runtime logins. It has no database privileges beyond connecting, and it cannot log in from the public network because the line matches only the standby's WireGuard `/32` (and the firewall accepts only WireGuard traffic anyway).
- The image runs `docker-entrypoint-initdb.d` scripts only on an empty data directory ("scripts in `/docker-entrypoint-initdb.d` are only run if you start the container with a data directory that is empty"; Docker-specific variables are ignored on an existing one). So for a primary that already has data, the role and the `pg_hba.conf` line are added by an approved one-time step (`psql` plus editing `pg_hba.conf` and `SELECT pg_reload_conf()`), the way `postgresInit` already adds extensions and logins to an existing database. A new primary can use an init script.
- Editing `pg_hba.conf` inside the data directory is the simplest because the image keeps it there. The alternative, `-c hba_file=/etc/opscrew/pg_hba.conf` with a mounted file, is fully ours but then replaces the image's default entries (local socket, `host all all all`), which would have to be reproduced. I recommend editing in place with a marked block, applied through the step.

### 1.3 Bootstrapping the standby

`pg_basebackup` source: https://www.postgresql.org/docs/current/app-pgbasebackup.html

```bash
pg_basebackup -h 10.200.4.2 -U replicator -D "$PGDATA" -X stream -C -S standby1_slot -R -P
```

- `-R` (`--write-recovery-conf`) "creates a `standby.signal` file and appends connection settings to `postgresql.auto.conf`", including the slot name. So `primary_conninfo` and `primary_slot_name` land in `postgresql.auto.conf` by themselves; nothing else has to be written.
- `-C -S <name>` creates the physical slot before the backup starts (error if it exists). Without `-S`, PostgreSQL 10 and later uses a temporary slot, which is gone when the backup ends, so a permanent slot must be created, either by `-C` or by `SELECT pg_create_physical_replication_slot('standby1_slot', true)` on the primary (the `true` reserves WAL at once).
- `-X stream` is the default and needs a second replication connection, so WAL is streamed during the backup.
- `-D` must be an empty directory. `--checkpoint=fast` starts the backup sooner (default `spread`).
- The password: `PGPASSWORD` in the environment of the one-off, or a `.pgpass` file with `replication` in the database field (warm-standby.html recommends `.pgpass`). `primary_conninfo` written by `-R` contains the password in `postgresql.auto.conf`, a file only the `postgres` user reads (0600). This is a secret on the standby's disk: it must come from OpsCrew's secret store and never reach logs or the plan text.
- `primary_conninfo` has lived in `postgresql.conf` since PostgreSQL 12 (before that in `recovery.conf`); 14 and later all behave the same. `application_name` can be added to the conninfo (`application_name=standby1`), which `synchronous_standby_names` and `pg_stat_replication` use to name the standby. `-R` does not add it, so we add it with `-d "host=... user=... application_name=standby1"` or by appending to `postgresql.auto.conf`.

### 1.4 With the official Docker image

The container's entrypoint runs `initdb` only if the data directory has no `PG_VERSION` file (Docker Hub docs: a pre-existing database "will be left untouched on container startup"). So the standby's steps are:

1. On the standby server, with an empty data folder, run a one-off container from the same pinned image, as the image's `postgres` user (uid 999 in the Debian image; the files must belong to it), with the data folder mounted: `pg_basebackup ... -R` as above.
2. Start the normal `postgres` container on that folder. It sees an existing cluster, skips initdb and the `POSTGRES_*` variables, and starts in standby mode because `standby.signal` exists.
3. Its `hot_standby = on` default makes it answer read queries.

Notes:

- In PostgreSQL 18 and later the image's `PGDATA` is version specific (`/var/lib/postgresql/18/docker`); the mount point changes. OpsCrew's catalogue pins 17, so no change now, but the plan must not hard-code `/var/lib/postgresql/data` for 18 (Docker Hub docs).
- `listen_addresses`: the image sets it to `*` in its generated config, but with a custom config file you must set it. Compose publishes the port on the server's WireGuard IP only (as ADR 0039 does for backing services), never on a public address.
- The standby's `postgresql.auto.conf` is written by the one-off; the digest-pinned image must be the same major version as the primary (physical replication needs the same major version and architecture; this is standard, NOT VERIFIED on the pages I fetched).
- Logins on the standby are the primary's logins (the catalogue is replicated, so 047's `app_owner` and `app_runtime` exist there too, with the same passwords). A password rotation on the primary reaches the standby through replication, but the standby's `primary_conninfo` holds the replicator password: rotating the replicator's password means editing `postgresql.auto.conf` on the standby and a reload (changing `primary_conninfo` restarts the WAL receiver; runtime-config-replication.html).
- The pooler (050) and extension images (045) must be the same on both sides: a standby needs the same extension shared objects as the primary or recovery will not start on a `CREATE EXTENSION` that used them. The primary's image, with extensions baked in, is reused for the standby.

## 2. Disk safety of replication slots

Sources: https://www.postgresql.org/docs/current/runtime-config-replication.html, https://www.postgresql.org/docs/current/view-pg-replication-slots.html, https://www.postgresql.org/docs/current/warm-standby.html

- A physical slot makes the primary keep every WAL file the standby has not yet received. The docs warn that slots "can cause the server to retain so many WAL segments that they fill up the space allocated for `pg_wal`", and name `max_slot_wal_keep_size` as the limit. A down standby on a small server (OpsCrew's smallest is 1 GB RAM, with small disks) fills the primary's disk and stops the database for every user: this is the one way a replica can harm the main database, and the design must prevent it.
- `max_slot_wal_keep_size` (PostgreSQL 13 and later; default `-1`, unlimited): the most WAL a slot may retain, checked at checkpoint. If a slot falls behind more than that, the server removes the WAL it needed, and "the standby using the slot can no longer continue replication from the primary". The slot passes through `wal_status = unreserved` and ends `lost` (terminal). The standby then has to be rebuilt from a new `pg_basebackup`.
- `wal_keep_size` (13 and later; default 0; replaces `wal_keep_segments`): WAL kept for standbys without a slot. With a slot we don't need it, and the slot is the better guarantee while the cap holds. Leave 0.
- `idle_replication_slot_timeout` (PostgreSQL 18 and later, default 0 = off): invalidates a slot that has been inactive longer than the value (`invalidation_reason = idle_timeout`). Not available on 17 (OpsCrew's version); `max_slot_wal_keep_size` is the guard on 14 to 17.
- Detection on the primary:

```sql
SELECT slot_name, active, restart_lsn, wal_status, safe_wal_size,
       pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn) AS retained_bytes
FROM pg_replication_slots;
```

  `wal_status` values: `reserved` (within `max_wal_size`), `extended` (beyond it, but kept by the slot or `wal_keep_size`), `unreserved` (no longer guaranteed; WAL may go at the next checkpoint), `lost` (unusable). `safe_wal_size` is the number of bytes that can still be written before the slot is in danger; it is NULL for a lost slot and when `max_slot_wal_keep_size` is `-1`. `invalidation_reason` (a column of newer majors; `wal_removed` is the physical one) is NULL when the slot is fine. I read `wal_status` and `safe_wal_size` as available since 13 from memory only (the page does not mark versions): NOT VERIFIED.
- Sizing. WAL a primary writes while the standby is down is bounded by the cap, so the cap is a share of the data disk. Proposed default: the lesser of 10% of the data disk and a fixed ceiling; for example, a 40 GB disk gets 4 GB. The number is my recommendation, not a documented figure. The cap also decides how long a standby can be down and still catch up without a rebuild: at the app's average WAL rate, `cap / rate` (the `status` command can show the rate from `pg_stat_wal`, which I did not fetch).
- When the slot is lost, OpsCrew must say so plainly (`wal_status = lost`, or the standby's log says the requested WAL segment has been removed) and offer an approved rebuild: remove the standby's data, run section 1.3 again. Dropping the lost slot on the primary frees nothing more (the WAL is gone already); the next basebackup recreates it with `-C` after `pg_drop_replication_slot`.
- An abandoned slot is the same danger as a down standby: removing a standby must drop its slot in the same approved plan (`SELECT pg_drop_replication_slot('standby1_slot')`).

## 3. Synchronous or asynchronous

Sources: warm-standby.html (synchronous replication), runtime-config-replication.html, https://www.postgresql.org/docs/current/monitoring-stats.html

- Asynchronous is the default: commit returns when WAL is flushed on the primary only. A primary lost for good can lose the last transactions the standby had not yet received (the lag, usually well under a second on a private network; across providers it depends on the link, section 6).
- Synchronous needs `synchronous_standby_names` set to a non-empty value and `synchronous_commit = on` (the default). `synchronous_commit` levels: `remote_write` (the standby wrote the WAL to its OS), `on` (flushed to disk on the standby), `remote_apply` (replayed, so a read on the standby sees it). Examples from the docs: `FIRST 2 (s1, s2, s3)` and `ANY 2 (s1, s2, s3)`. A standby becomes synchronous only once it has reached `streaming` state. Names match the standby's `application_name`.
- The risk: with `synchronous_standby_names = 'standby1'` and one standby, when it is down or unreachable the primary's commits wait for it, and the app hangs on every write. The docs' priority and quorum forms need more standbys than OpsCrew would run (`ANY 1 (a, b)` needs two). I did not find an official statement of the exact blocking behaviour on the pages I fetched; it follows from "commit waits for the standby" (NOT VERIFIED as a quote).
- Cross-provider links add the round trip to every commit in synchronous mode.
- Recommendation: asynchronous by default, with the slot and the cap of section 2. State the cost in the docs: "a failover can lose the last moments of writes" and show the lag (section 4) before a switch. A later option, `synchronous: true`, would need two standbys to be safe and is out of scope for 057's first slice. Per-transaction `SET LOCAL synchronous_commit = off` and the like are the app's business.

## 4. Monitoring lag

Sources: monitoring-stats.html, https://www.postgresql.org/docs/current/functions-admin.html

On the primary, `pg_stat_replication` has one row per connected standby: `state` (`startup`, `catchup`, `streaming`, `backup`, `stopping`), `sync_state` (`async`, `potential`, `sync`, `quorum`), and `write_lag`, `flush_lag`, `replay_lag` (intervals, "time between flushing recent WAL locally and receiving notification that the standby has written / flushed / applied it"). The lag columns go NULL shortly after the system is idle and fully replayed, so NULL does not mean unknown trouble on a quiet database.

```sql
-- primary
SELECT application_name, state, sync_state, write_lag, flush_lag, replay_lag,
       pg_wal_lsn_diff(pg_current_wal_lsn(), replay_lsn) AS replay_lag_bytes
FROM pg_stat_replication;
```

On the standby:

```sql
SELECT pg_is_in_recovery(),                       -- true on a standby
       pg_last_wal_receive_lsn(),                 -- last WAL received and synced
       pg_last_wal_replay_lsn(),
       pg_last_xact_replay_timestamp(),           -- commit time (on the primary) of the last replayed transaction
       now() - pg_last_xact_replay_timestamp() AS replay_delay;
```

`pg_last_xact_replay_timestamp()` is NULL if nothing was replayed or the server isn't in recovery; on an idle primary, `now()` minus it grows without meaning lag, so it is not a good alarm alone. `pg_stat_wal_receiver` on the standby has `status` (`streaming` and others) and the receiver-side LSNs. `pg_stat_database_conflicts` on the standby counts cancelled queries.

What `status` and `advise` should show (my recommendation):

- `status`: per database with a replica: replica server and provider, `state`, replay lag in seconds and in bytes, slot `wal_status` and `safe_wal_size`, standby's `pg_is_in_recovery`, time of the last drill.
- `advise` warnings: slot `wal_status` is `unreserved` or `lost`, `state` not `streaming` for more than N minutes, retained WAL above half of the cap, replay lag above the limit the user set (default 30 s for an app that reads from the replica), standby disk under 20% free.
- All via the existing read-only agent/`ssh` path (ADR 0036, server-agent) or a read-only query step; none of it needs a mutation.

## 5. Manual promotion (the approved switch)

Sources: https://www.postgresql.org/docs/current/warm-standby-failover.html, functions-admin.html, https://www.postgresql.org/docs/current/app-pgrewind.html

- PostgreSQL has no failure detection of its own: the docs say it "does not provide the system software required to identify a failure on the primary and notify the standby", and name tools that do that. The founder's decision (an approved switch the user starts) matches that.
- Promote: `SELECT pg_promote(wait => true, wait_seconds => 60);` (superuser by default, or granted `EXECUTE`), or `pg_ctl promote -D <data>`. With `wait` true it returns once the promotion is complete. `pg_is_in_recovery()` is false afterwards. In a container: `docker exec <standby> psql -U postgres -c "SELECT pg_promote()"`; `pg_ctl promote` as the `postgres` user also works. The standby takes a new timeline; `recovery_target_timeline` defaults to `latest`, so other standbys follow it.
- Fencing (split-brain). The docs: when the old primary restarts, "you must have a mechanism for informing the old primary that it is no longer the primary ... STONITH ... necessary to avoid situations where both systems think they are the primary, which will lead to confusion and ultimately data loss". For OpsCrew's approved switch, the steps in order:
  1. Show the lag and the data that could be lost; the user approves (plan hash).
  2. Fence: if the old primary is reachable, stop its database container (not delete); if the server is unreachable, the plan says it cannot be fenced and the user must confirm it is off (provider console), and OpsCrew removes the old primary's address from the app's reach by repointing (step 4) so that the old primary, if it comes back, gets no app traffic. A dead server that boots later would still start its database container from its restart policy: the fence on a reachable server should also set the container to not restart (`restart: "no"`) and OpsCrew should remember the old primary as "fenced" so the next `provision` doesn't start it.
  3. Promote the standby (above).
  4. Repoint the app (below) and restart the app.
  5. Prove: a write succeeds on the new primary, the app's health route answers, `pg_is_in_recovery()` is false.
  6. Later, rebuild the old primary as a standby (below) or remove it.
- Repointing the app. The app reaches PostgreSQL through env vars (`DATABASE_URL` and the split `DB_*` settings, `postgresLogin`, plus the pooler's address when 050 is on). Two ways:
  - Change the connection string to the standby's private address and restart the app's containers (and the pooler, which holds the server address in its `pgbouncer.ini`; a `RELOAD` is enough after the file changes, 050 section 5). This is plain, uses the existing env-file machinery, and the plan hash covers it. The restart is a short outage.
  - A stable private name (a second WireGuard IP or a DNS name inside the mesh that moves) avoids editing every consumer but adds a component and an address that has to move across servers and providers, which `ip addr` or WireGuard `AllowedIPs` cannot do cleanly. Not worth it for a manual switch.
  - Recommendation: change the connection string and restart; one new release's worth of env change, through the deploy path, with a snapshot-free `release` (no migration is run for the switch).
- Where `plan.yaml` says the database lives changes with the switch: the standby becomes the `db` server; the old primary becomes `retired` or `standby` after rebuild. The state files must change in the same approved plan, or the next `provision` would "repair" the old layout.
- Turning the old primary into a standby. Two ways:
  - Fresh `pg_basebackup` (section 1.3) from the new primary into an emptied data folder. Always works, copies everything, costs the transfer time and egress.
  - `pg_rewind` (app-pgrewind.html): the target (old primary) needs `wal_log_hints = on` in `postgresql.conf`, or data checksums enabled at `initdb`; `full_page_writes = on` (default); WAL in its `pg_wal` reaching back to the point of divergence (otherwise `-c` with a `restore_command` archive); a clean shutdown (otherwise it starts the server single-user to finish recovery, `--no-ensure-shutdown` makes it fail instead). The source is the new primary over a normal (non-replication) libpq connection by a superuser or a role granted `EXECUTE` on `pg_ls_dir`, `pg_stat_file` and `pg_read_binary_file`. Command: `pg_rewind --target-pgdata=<old> --source-server="host=<new> port=5432 user=<role> dbname=postgres" --write-recovery-conf` (`-R` needs `--source-server`; `-n` is a dry run). Afterwards the configuration copied from the source must be corrected, and "if `pg_rewind` fails partway through, the target data directory is likely unrecoverable", so a fresh basebackup is the fallback.
  - The image's `initdb` does not enable data checksums by default for PostgreSQL 17 and earlier (checksums became the default at `initdb` in PostgreSQL 18, as I remember it; the page said "the default" — see the pg_rewind page's wording, which I quote as "data checksums enabled at `initdb` time (the default)". Whether that matches 17 is NOT VERIFIED). Since OpsCrew's existing databases were made without `wal_log_hints`, `pg_rewind` is not generally available after the fact, and turning `wal_log_hints` on needs a restart. Recommendation: the first slice uses a fresh basebackup only; `pg_rewind` is a later optimisation for big databases, with `wal_log_hints = on` set on every replicated primary from the start (cheap).
- The old primary's slot and the new standby: the new primary needs a new slot for the old one (`pg_create_physical_replication_slot`, or `-C` in the basebackup), and `pg_hba.conf` plus the `replicator` role on the new primary; the standby copy already carries the role (replicated), but not the `pg_hba.conf` line (it is a file). So the standby's `pg_hba.conf` should already contain the replication line for the other side from the start, which makes a switch reversible without file edits.

## 6. Replication across providers, over WireGuard

- WireGuard encrypts and authenticates all data: "ChaCha20-Poly1305, an AEAD construction following RFC 7539", handshake "Noise_IK ... Curve25519" (https://www.wireguard.com/protocol/). So PostgreSQL's own TLS between two WireGuard peers adds no confidentiality on the wire; it would add double encryption and certificate handling. Recommendation: no PostgreSQL TLS over the mesh (`hostssl` is not required; the `host` line is limited to the peer's `/32`). The mesh is already how OpsCrew reaches the database from copy servers (ADR 0039 D3). If the user's replica were reachable by a public address, TLS would be required; OpsCrew never does that.
- Latency: asynchronous streaming is tolerant of latency (the primary doesn't wait), but lag in time grows with the round trip and with write bursts bigger than the link. Reads from a far replica are fast for a copy beside it but "stale by the lag". In synchronous mode every commit waits for the round trip (section 3), a reason to keep async.
- Bandwidth: the traffic is the WAL's volume: every write, plus full-page images after checkpoints (`full_page_writes`), plus the first basebackup (the whole database). A busy database can write several times its change volume in WAL. Ask for measured numbers: `pg_stat_wal` on the primary (not fetched; NOT VERIFIED) or the byte difference of `pg_current_wal_lsn()` over a day. The first copy is a single large transfer through the mesh; the plan should state the database's size before the user approves it.
- Egress costs: traffic leaving a provider's network is often billed beyond an included allowance (and some providers bill traffic in both directions or between their own regions). Replication across providers sends the WAL stream out of the primary's provider every day, and a rebuild sends the whole database again. I did no price research, as asked: the plan should show the database's size and an estimate of the daily WAL volume so the user can compare it with their provider's egress terms. Standbys in the same provider and region usually pay nothing.
- MTU: the WireGuard docs I fetched don't cover MTU (NOT VERIFIED); the existing mesh code (018) either sets it or leaves the default. A wrong MTU stalls large packets (the basebackup is where it shows). To check in the mesh's templates before the live test.
- Keepalive: PersistentKeepalive of 25 s is the documented value for peers behind NAT (https://www.wireguard.com/quickstart/); servers with public addresses need none. A replica link that carries no traffic for a long time stays up as long as the handshake renews (not in the docs I fetched).
- `wal_receiver_timeout` (default 60 s) ends a replication connection that is silent; a standby then reconnects on its own. A flaky cross-provider link produces repeated reconnects (logged, no harm).
- The mesh already needs the standby server as a peer: an extra server with `role: standby` joins the same `wg-opscrew0` mesh with an address in the same range (plan 018/ADR 0039 D2: servers are normal entries in `plan.servers[]`).

## 7. Read routing in apps

Names OpsCrew injects (my recommendation): `DATABASE_REPLICA_URL` (same format as `DATABASE_URL`, `postgresql://` scheme, logging in as the runtime login of 047), and for split-setting frameworks the same suffix on the split names: `DB_READ_HOST`, `DB_READ_PORT` (Laravel's own variable names, since users' config files read them). Only when the app's code can use them; otherwise OpsCrew adds the replica and tells the user how to route reads, never changes code on its own (constitution: code changes are the Code-change agent's, approved).

- Rails (https://guides.rubyonrails.org/active_record_multiple_databases.html): in `config/database.yml`, a second entry with `replica: true` under the same environment (primary and replica "should share a database name"), and `connects_to database: { writing: :primary, reading: :primary_replica }` on `ApplicationRecord`. Automatic switching with `config.active_record.database_selector = { delay: 2.seconds }`, `database_resolver = ...DatabaseSelector::Resolver` and `database_resolver_context = ...Resolver::Session`: POST, PUT, PATCH and DELETE use the writer, and GET and HEAD go there too for `delay` after a write by the same session; other requests read from the replica. Caveats: Rails "doesn't support automatic load balancing of replicas" and won't run migrations on replicas; "doesn't guarantee read a recent write for other users within the delay window". The default delay is 2 s. A `DATABASE_URL`-only app needs a `database.yml` with a `primary_replica` entry whose URL is `DATABASE_REPLICA_URL`.
- Laravel (https://laravel.com/docs/12.x/database): in `config/database.php`, for the `pgsql` connection, `'read' => ['host' => [...]]`, `'write' => ['host' => [...]]`, `'sticky' => true`; everything else is merged from the main array. With several read hosts, "a database host will be randomly chosen for each request". `sticky` makes the reads of the same request use the write connection after a write in it (it does not help the next request). Env: `DB_HOST` and a read host, so OpsCrew injects `DB_READ_HOST` and the user's config reads `env('DB_READ_HOST', env('DB_HOST'))`. A `DB_URL` can't give two hosts, so a Laravel app with `DB_URL` needs the `read`/`write` arrays anyway.
- Django (https://docs.djangoproject.com/en/stable/topics/db/multi-db/): add a `replica` entry to `DATABASES` and a router class with `db_for_read` (returns the replica), `db_for_write` (returns `default`), `allow_relation` and `allow_migrate`, and `DATABASE_ROUTERS = [...]`. The docs say the primary/replica example is "flawed – it doesn't provide any solution for handling replication lag" and "doesn't consider the interaction of transactions". With `dj-database-url`, `DATABASES["replica"] = dj_database_url.parse(os.environ["DATABASE_REPLICA_URL"])`. `allow_migrate` must return False for the replica or `migrate` is attempted there (the replica is read-only; migrations fail with "cannot execute ... in a read-only transaction").
- Node: node-postgres has no replica routing (I fetched no official page that says so; NOT VERIFIED): the app creates a second `Pool` with `DATABASE_REPLICA_URL` and picks it per query. Prisma (https://www.prisma.io/docs/orm/prisma-client/setup-and-configuration/read-replicas): `npm install @prisma/extension-read-replicas`, `prisma.$extends(readReplicas({ replicas: [replicaClient] }))` where each replica is its own `PrismaClient` with its own adapter and connection string; reads (`findMany`) go to a replica (random choice among several), writes and `$transaction` to the primary; `$primary()` and `$replica()` force one. The page names no lag caveat. Its `DATABASE_URL_REPLICA_1` naming for several replicas is only an example.
- SQLAlchemy (https://docs.sqlalchemy.org/en/20/orm/persistence_techniques.html): a `Session` subclass overriding `get_bind()` sends flushes and bulk UPDATE and DELETE to the leader and other queries to a random follower. The docs warn that statement-by-statement routing can split one operation across connections in uncoordinated transactions, and recommend creating a reader or writer `Session` up front, per operation.
- Read your writes: a replica is behind by the lag. Anything that writes and then reads (a form post then a redirect to the new row, a login then a session lookup, a job queued after commit that reads the row) can see old data from the replica. Rails' delay window and Laravel's `sticky` only cover the same session or request; Django and Prisma have nothing built in. PostgreSQL's current docs add a server-side way to wait: `SELECT pg_current_wal_insert_lsn()` on the primary and `WAIT FOR LSN '<lsn>'` on the standby (warm-standby.html, current docs; the version it arrived in is NOT VERIFIED and is newer than 17, so unusable on OpsCrew's current image). Guidance: send reads that follow a write, anything in a transaction, anything with `SELECT ... FOR UPDATE` (rejected on a standby: the docs list `SELECT ... FOR SHARE | UPDATE` and any write as errors), sequences (`nextval()` errors), `LISTEN`/`NOTIFY` and temporary tables to the primary. Queue workers should use the primary. The standby also rejects `ANALYZE`, `VACUUM`, `CREATE INDEX` (hot-standby.html).
- Session pooler (050): the pooler fronts the primary only; the replica gets its own pooler or none (direct), since a copy-server's connections count against `max_connections` of the standby, which must be at least the primary's (runtime-config-replication.html: `max_connections` and related on a standby may not be lower than the primary's; NOT VERIFIED on the page I fetched, standard documented requirement under "Hot Standby").
- The default read lag threshold for `advise` (section 4) matters here: Rails' delay and sticky use the same idea.

## 8. Automatic failover tools: why not now

PostgreSQL itself offers none (warm-standby-failover.html, quoted in section 5). The three common tools, from their own pages:

- Patroni (https://patroni.readthedocs.io/en/latest/README.html): needs a distributed configuration store: etcd, ZooKeeper or Consul (Kubernetes' API appears only in a talk title on that page), which "has to run with 3 or 5 nodes". The PostgreSQL nodes need not be more than two ("2-node clusters are common"), but then the cluster has no redundancy while one is down. Replication is asynchronous by default; failover is refused when a follower is further behind than `maximum_lag_on_failover` bytes. How it fences a failed primary is not on that page (NOT VERIFIED).
- repmgr (https://www.repmgr.org/docs/current/index.html): version 5.5.0 for PostgreSQL 13 to 18; automatic failover is the job of its daemon `repmgrd`, with witness servers; the front page doesn't explain quorum or split-brain (NOT VERIFIED).
- pg_auto_failover (https://github.com/hapostgres/pg_auto_failover): needs a separate monitor (a PostgreSQL service with its extension) beside the data nodes, "can start with two data nodes", uses synchronous replication by default and, when a secondary is down or too far behind, removes it from `synchronous_standby_names` while blocking failover until it is healthy.

Why they stay out of scope (the founder decided: manual switch first, automation "only after research"): each needs a third place that survives with either side (a DCS of three nodes, a witness, a monitor) so that "who is the primary" has a majority, or it risks split-brain across a cut mesh; OpsCrew would have to run, patch, back up and secure that component on top of the app and across providers; and constitution I (a plan, policy checks and an approval bound to a hash for every change) and the founder's current limits mean an unattended promotion needs a new standing approval type like those of ADR 0026, 0033 and 0034. The research for a later feature is: which tool needs the fewest extra nodes on our mesh (pg_auto_failover's monitor on the app server is one candidate; I did not verify its split-brain behaviour), and what standing approval would bound it (one promotion per incident, only to the declared standby, only after N failed health probes).

## 9. Backups and snapshots from the standby

Sources: app-pgbasebackup.html, https://www.postgresql.org/docs/current/hot-standby.html

- `pg_basebackup` can run against a standby. It needs `max_wal_senders`, `hot_standby` and a `pg_hba.conf` line on the standby, and `full_page_writes` on the primary. Limits: no backup history file in the clone; it cannot force a WAL switch at the end (with `-X none` on a quiet primary it may wait a long time; `pg_switch_wal()` on the primary helps); it fails if the standby is promoted during the backup; all WAL the backup needs must contain full-page writes.
- `pg_dump` on a hot standby: it runs only `SELECT` and `COPY TO`, which a standby allows, but it can be cancelled by recovery conflicts: a `VACUUM` cleanup that removes rows the dump's snapshot still needs, an `ACCESS EXCLUSIVE` lock from DDL on the primary, `DROP DATABASE` (disconnects immediately). Cancellation happens once WAL replay has waited longer than `max_standby_streaming_delay` (default 30 s; `-1` waits forever, which makes the standby fall behind for the length of the dump). The docs' options: raise that delay (the standby falls behind meanwhile) or set `hot_standby_feedback = on` (default off), which tells the primary to keep the rows the standby's queries need, so cancellations are rarer, at the price of bloat on the primary while a long query runs. `pg_dump --serializable-deferrable` fails on a standby because serializable isn't available there (from general knowledge; the hot-standby page says the serializable level is not available). The standby's lag is not an error for a dump, but the dump holds data as of the standby's replay point; the snapshot's metadata should record it (`pg_last_xact_replay_timestamp()`).
- The interaction with OpsCrew's snapshots:
  - A pre-release snapshot (rollback, 019) must be taken from the primary: it has to hold the data the release started with, not a version a few seconds old. Keep as is.
  - Scheduled snapshots with an encrypted off-server copy (the backup on servers without provider backups) and restore drills (ADR 0034) could run on the standby to take the load off the primary: a standby `pg_dump -Fc` is a valid dump. It needs `hot_standby_feedback = on` or a longer `max_standby_streaming_delay` for big databases, and the snapshot's command (`pg_dump -h <host>`) already takes a host (`snapshots.ts`, `DATABASES.postgres.dump(host, file)`), so pointing it at the standby is small. I would not do it in the first slice; the standby is a second copy for reads and takeover, not the backup. Say that plainly in the docs: a replica is not a backup (a `DROP TABLE` replicates at once).
  - Restore drills restore the latest snapshot into a throwaway copy with no outside network; they do not touch the standby. They stay unchanged. A separate "standby drill" would be a promotion into a throwaway copy of the standby's volume with its network cut (a `pg_basebackup` or volume copy, then `pg_promote()` in an isolated container); that is a candidate for later and not part of the switch's first version.
  - Restoring a snapshot onto a primary that has a standby (rollback of the database) breaks replication: the restore replaces the data, the standby follows the new timeline only if it is rebuilt. After a database restore OpsCrew should rebuild the standby (a new basebackup) and say so in the rollback plan.
  - The provider's server backups (Hetzner, DigitalOcean) of a standby's volume are crash-consistent copies like the primary's.

## 10. Upgrading PostgreSQL with a replica

Source: https://www.postgresql.org/docs/current/pgupgrade.html

- A major version upgrade needs a new standby: physical replication works between servers of the same major version only. `pg_upgrade` on the primary leaves the standbys on the old version.
- The docs' two ways: with `--link` upgrades, run `rsync --archive --delete --hard-links --size-only --no-inc-recursive <old> <new> standby:<dir>` for each standby (standbys stopped, same binaries and extensions installed), then start the new primary first; "otherwise, recreate the standbys after `pg_upgrade` completes and the new primary is running". Replication slots are not preserved: "primary prior to 17.0: no slots on the primary are copied to the new standby", and from 17.0 only logical slots are copied; physical ones must be recreated by hand.
- OpsCrew doesn't move a database's major version for the user today (Dependabot never proposes a new major; a major bump is the user's choice, `databases.md`). For a database with a standby: remove the standby (drop its slot), upgrade the primary as the guide says, build the standby again with a basebackup of the new version. A minor upgrade (same major, new image digest) is a restart of the standby first and then of the primary, in that order, because the standby may not run an older minor than the primary for some changes (general guidance; NOT VERIFIED here), so a Dependabot-style image bump should roll the standby first.
- The upgrade plan must refuse to start while a standby exists and says so, unless the plan itself includes the rebuild.

## Decisions to make

1. **Mode:** asynchronous streaming replication with a physical slot, `max_slot_wal_keep_size` set. No synchronous mode in the first slice (it hangs the primary when its one standby is down). *Recommendation: async.*
2. **Disk cap:** `max_slot_wal_keep_size` default = min(10% of the data disk, a fixed ceiling), set explicitly by OpsCrew (never `-1`), user-overridable in the plan; `wal_keep_size` stays 0; `wal_level = replica`, `max_wal_senders = 10`, `max_replication_slots = 10`; `wal_log_hints = on` on every replicated primary from the start. On 18, additionally `idle_replication_slot_timeout`.
3. **Role and access:** one `replicator` role (`REPLICATION LOGIN`, SCRAM, generated secret in the secret store, rotated like 047's logins) and one `pg_hba.conf` line per peer with the `/32` of its WireGuard address; both the primary and the standby carry the line for the other from the start. No public port, no PostgreSQL TLS inside the mesh.
4. **Bootstrap:** a one-off container of the same pinned image runs `pg_basebackup -X stream -C -S <slot> -R -P` into an empty data folder, then the normal container starts; `application_name=<server name>` added to the conninfo. All of it an approved plan; the password never in logs or plan text.
5. **Env names:** `DATABASE_REPLICA_URL` (same shape and login as `DATABASE_URL`), `DB_READ_HOST`/`DB_READ_PORT` for split-setting frameworks. OpsCrew injects them where the app can use them and the docs give the framework's few lines (section 7); it never rewrites app code without the Code-change agent's approved diff. The pooler stays on the primary only; a replica is reached directly in the first slice.
6. **The switch ("takeover"):** one approved plan that (a) shows the lag and the writes at risk, (b) fences the old primary (stop its container and set it not to restart; if it is unreachable, require the user's typed confirmation that it is off), (c) runs `pg_promote()`, (d) rewrites the connection env and `plan.yaml`'s database placement, restarts the app (and reloads the pooler), (e) verifies a write and `pg_is_in_recovery() = false`. A new command or phase name is the spec's to choose; a destroy-like typed confirmation of the database's name is recommended because the old primary's un-replicated writes are discarded.
7. **Old primary:** a fresh basebackup into an emptied folder in the first slice (the old data is kept under a dated name until the user removes it, per "never delete data without a typed confirmation"); `pg_rewind` later.
8. **Monitoring:** `status` shows state, lag (time and bytes), slot `wal_status` and `safe_wal_size`; `advise` warns on `unreserved`, `lost`, not streaming, retained WAL above half the cap and lag above the user's limit (default 30 s).
9. **Backups:** snapshots and drills stay on the primary; the docs say "a replica is not a backup". Later: scheduled snapshots from the standby with `hot_standby_feedback = on`. After a database restore, rebuild the standby.
10. **Version upgrades:** refuse a major upgrade while a standby exists unless the plan removes and rebuilds it; image bumps roll the standby first.
11. **Cross-provider:** the plan shows the database's size and an estimated WAL volume next to the replica so the user can compare it with their provider's egress terms (no prices in OpsCrew). Check the mesh's MTU before the live test. Warn that a replica at another provider is for reads and takeover, and that reads there are as stale as the lag.
12. **Automatic failover:** out of scope for 057, per the founder. If revisited: research pg_auto_failover's monitor on the app server first, and a standing approval type bounded like ADR 0026, 0033 and 0034.
13. **Open for the lead:** where the primary's `pg_hba.conf` edit lives (in the data folder by a step, recommended, or a mounted file); whether the slice includes a standby on the same provider only first (cheapest to test live: two Hetzner servers) before cross-provider; the exact CLI name of the switch; whether 057 may change `plan-schema` (`services.<db>.replica`) and the contracts (an issue first, per AGENTS.md).

## URLs used

- https://www.postgresql.org/docs/current/warm-standby.html
- https://www.postgresql.org/docs/current/runtime-config-replication.html
- https://www.postgresql.org/docs/current/view-pg-replication-slots.html
- https://www.postgresql.org/docs/current/monitoring-stats.html
- https://www.postgresql.org/docs/current/app-pgbasebackup.html
- https://www.postgresql.org/docs/current/app-pgrewind.html
- https://www.postgresql.org/docs/current/functions-admin.html
- https://www.postgresql.org/docs/current/hot-standby.html
- https://www.postgresql.org/docs/current/warm-standby-failover.html
- https://www.postgresql.org/docs/current/pgupgrade.html
- https://www.postgresql.org/docs/current/high-availability.html (introduction only, no failure detection described)
- https://github.com/docker-library/docs/blob/master/postgres/README.md
- https://www.wireguard.com/protocol/
- https://www.wireguard.com/quickstart/
- https://guides.rubyonrails.org/active_record_multiple_databases.html
- https://laravel.com/docs/12.x/database
- https://docs.djangoproject.com/en/stable/topics/db/multi-db/
- https://www.prisma.io/docs/orm/prisma-client/setup-and-configuration/read-replicas
- https://docs.sqlalchemy.org/en/20/orm/persistence_techniques.html
- https://patroni.readthedocs.io/en/latest/README.html
- https://www.repmgr.org/docs/current/index.html
- https://github.com/hapostgres/pg_auto_failover
