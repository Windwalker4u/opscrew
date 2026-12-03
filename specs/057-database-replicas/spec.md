# Feature Specification: Database replicas and a standby switch

**Feature Branch**: `057-database-replicas`

**Created**: 2026-12-02

**Status**: Draft (the founder's roadmap entry of 2026-11-15, issue #83; the design is the lead's,
2026-12-02)

**Input**: `specs/roadmap.md`, "Database replicas": a second database server that copies the main
one all the time. Apps can send reads there (Rails and Laravel by configuration, Django through a
database router). It is also a standby, at the same provider or a second one, so that 033's copies
at two providers survive one of them failing. The standby takes over only through an approved
switch that the user starts. Taking over by itself waits for its own research. The facts are in
[research.md](research.md).

## User Scenarios & Testing *(mandatory)*

### User Story 1 - A PostgreSQL gets a standby on a second server (Priority: P1)

A user's app runs PostgreSQL on its own server (or on the app's server). They add a second server
to `opscrew/plan.yaml` and name it as the database's replica, as the guide shows. Then they run
`npx opscrew design` and `npx opscrew provision`. The second server joins the app's private
network. The main database keeps every change the standby still needs, within a disk limit. A copy
of the database streams to the second server and stays a few moments behind. Nothing of it is
reachable from the internet.

**Why this priority**: it is the feature; the switch and the reads need it.

**Independent Test**: with Docker, the rendered primary and standby start, a row written on the
primary appears on the standby, and the standby refuses writes.

**Acceptance Scenarios**:

1. **Given** a deployed PostgreSQL and a plan that adds `replica: { server: standby }` to it and
   the server `standby`, **When** provision shows its plan, **Then**:
   - it names the new server and its price;
   - it says the database restarts once (a few seconds) to turn replication on;
   - it says how much the first copy moves (the database's size);
   - it says the replica's disk limit for kept changes (`maxSlotWalKeepGb`).
2. **Given** that plan approved, **When** the deploy and the standby's copy run, **Then** the
   standby streams from the primary over the private network, and `deployment.replicas` records it.
3. **Given** a plan without `replica`, **When** provision renders, **Then** every file is byte for
   byte as before.
4. **Given** the replica at another provider than the primary, **When** provision shows its plan,
   **Then** a cost note says the replication traffic leaves the primary's provider. It shows the
   database's size and an estimate of the daily change volume, with no price, and says to compare
   them with the provider's traffic terms.
5. **Given** the user removes `replica` from the plan, **When** provision runs, **Then** its plan
   drops the main database's replication slot, says the database restarts once, and removes the
   server only after the user types its name (as for any extra server).

### User Story 2 - The user sees how far behind the standby is (Priority: P1)

**Why this priority**: a standby that silently fell behind is worse than none; it is also what
stops the main database's disk from filling.

**Independent Test**: from fixed readings of the primary and the standby, `status` prints the
replica's line, and `advise` warns at `unreserved` and explains `lost`.

**Acceptance Scenarios**:

1. **Given** a streaming standby, **When** the user runs `npx opscrew status`, **Then** the
   database's line shows:
   - the replica's server and provider;
   - the state (`streaming`, or not connected);
   - the lag in bytes and the replay lag in seconds;
   - the slot's `wal_status`.
2. **Given** the slot at `unreserved`, **When** the user runs `npx opscrew advise`, **Then** it
   warns that the standby is so far behind that the primary may soon drop changes it still needs,
   with the bytes left (`safe_wal_size`) and what to check (is the standby's server up?).
3. **Given** the slot `lost`, **When** status or advise runs, **Then** it says plainly that the
   standby can no longer catch up and must be copied again with `npx opscrew db replica rebuild`.

### User Story 3 - The user switches the app to the standby (Priority: P1)

The main database's server failed, or its provider is down. The user runs
`npx opscrew db promote`. OpsCrew shows the plan:

- how far behind the standby was at its last reading (the writes the switch can lose);
- that it stops the old primary for good, or, when that server can't be reached, that it can't;
- that the standby becomes the primary;
- that the app restarts on the new address.

The user types the standby server's name to approve. When the old server is unreachable, they
also type its name to confirm it is off. The app then runs on the new primary.

**Why this priority**: the standby exists for this moment.

**Independent Test**: with Docker, a fence then a promotion through the rendered commands: the old
primary is stopped with its restart off, the standby accepts writes, and the app's address names
it.

**Acceptance Scenarios**:

1. **Given** a streaming standby and a reachable primary, **When** the user approves
   `opscrew db promote`, **Then**, in order, each step audited:
   - the app's deploys pause;
   - the old primary's container stops and won't restart;
   - the standby is promoted and takes a write;
   - every place the app runs gets the new address and restarts (with the pooler on the new
     primary's server restarted when there is one);
   - the app's health route answers.
2. **Given** the old primary's server unreachable, **When** the user runs `opscrew db promote`,
   **Then** the plan says the old server can't be stopped, and nothing changes until the user also
   types its name to confirm it is off.
3. **Given** a finished promotion, **When** the user reads `opscrew/plan.yaml`, **Then**:
   - the database's `server` is the former standby's;
   - its `replica` names the old primary's server;
   - `deployment.replicas` marks that one fenced.

   The next `npx opscrew provision` publishes the new files and resumes deploys. A deploy never
   starts the old primary again.
4. **Given** the old primary's server is back, **When** the user runs
   `npx opscrew db replica rebuild` and types its name, **Then** its old data is deleted, it is
   copied again from the new primary, and it streams as the new standby.
5. **Given** a script, **When** it runs `opscrew db promote --approve <hash> --confirm <server>`,
   **Then** it promotes only with the hash an earlier `--plan-only` run printed. An MCP client gets
   the same plan from the `opscrew_db_promote` tool and approves it in its dialog.

### User Story 4 - The app reads from the standby (Priority: P2)

**Acceptance Scenarios**:

1. **Given** a streaming standby, **When** the app deploys, **Then** it receives
   `DATABASE_REPLICA_URL` (the same login and form as `DATABASE_URL`), plus `DB_READ_HOST` and
   `DB_READ_PORT` when it reads the split settings, naming the standby.
2. **Given** a standby not yet copied, or a fenced old primary, **When** the app deploys,
   **Then** those variables name the primary, so an app that reads them keeps working.
3. **Given** the guide, **When** a user reads "Read replicas", **Then** it shows the few lines of
   configuration for Rails, Laravel, Django, Prisma and SQLAlchemy, and explains read-your-writes.
   OpsCrew changes no app code for this.

### Edge Cases

- **A down standby can't fill the main database's disk:** the slot keeps at most
  `maxSlotWalKeepGb` of changes. Past that the standby is `lost` and needs a rebuild, and the
  primary keeps running.
- **A replica is not a backup:** a dropped table is dropped on the standby at once. Snapshots,
  scheduled snapshots and restore drills keep running on the primary only.
- **A snapshot restore** (`opscrew restore`) runs as SQL on the primary and reaches the standby
  through replication; the restore's plan says so. A whole-server restore of either server
  (`opscrew restore --server`) copies the standby again within its plan.
- **A major version upgrade** with a replica is refused: the message says to remove the replica,
  upgrade, then add a new one.
- **A move of the database** (`plan.move`) or a retarget while a replica exists is refused, with
  the same steps.
- **A replica on the same server as its primary**, on a Portainer, on the localhost target, on a
  hosting account or on a managed cloud: refused (no second server there).
- **A database other than PostgreSQL:** `replica` is refused.
- **The app's own server failing** with the primary on it: promotion moves the database, but the
  app itself needs its own server back (`opscrew retarget`); the guide says so.
- **Synchronous replication** and automatic failover are not offered (see Out of scope).
- **Many standbys:** one per database in this feature.

## Requirements *(mandatory)*

- **FR-5701**: A PostgreSQL service MUST accept `replica: { server, maxSlotWalKeepGb? }`.
  - `server` is an extra server of the plan, or `app` only after a promotion moved the primary
    off the app's server (or the rebuild that followed it): `deployment.replicas` then records
    the app's server, as the fenced old primary or as the standby copied again.
  - It MUST differ from the primary's server and be a member of the plan's network.
  - It is refused on other kinds, on targets without extra servers, during a move or retarget of
    the app, and when the plan's version differs from the one the standby was built on. The one
    exception: a retarget is allowed while the record shows the old primary stopped by a promotion
    (`fencedAt`), so an app whose own server held the primary and failed can move.
- **FR-5702**: With `replica`, the primary and the standby MUST run:
  - asynchronous streaming replication from one physical slot per standby;
  - `wal_level=replica`, `wal_log_hints=on`, and `max_slot_wal_keep_size` from
    `maxSlotWalKeepGb` (default 10 GB);
  - an OpsCrew-rendered `pg_hba.conf`, mounted and named with `hba_file`, that keeps the image's
    rules and adds `host replication replicator <peer>/32 scram-sha-256` for each of the two
    servers' private addresses.
- **FR-5703**: Provision MUST fill `maxSlotWalKeepGb` when absent with the smaller of 10 GB and
  20 % of the primary's data disk (when the disk size is known; else 10 GB). It writes the value
  into the plan and says so.
- **FR-5704**: The standby MUST be copied by a one-off container of the same pinned image running
  `pg_basebackup -X stream -C -S <slot> -R` over the private network. This runs through a plan
  the user approves, and is never started by a deploy. A deploy MUST start the standby's database
  only when its folder holds a standby copy (`standby.signal`); otherwise it stops it.
- **FR-5705**: The `replicator` role's password MUST be a generated deploy secret. It never
  appears in the repository, logs, plans, audit entries or process arguments.
- **FR-5706**: The app MUST receive `DATABASE_REPLICA_URL`, and `DB_READ_HOST`/`DB_READ_PORT` with
  the split settings. They name the standby once it is recorded as streaming and not fenced, and
  the primary otherwise.
- **FR-5707**: `status` MUST show each replica's server, provider, state, lag in bytes, replay
  lag and slot `wal_status`. `advise` MUST warn at `unreserved` and explain `lost` with the
  rebuild command.
- **FR-5708**: `opscrew db promote` (and the MCP tool `opscrew_db_promote`) MUST work through a
  plan approved by its hash, with the standby server's name typed. The old primary is fenced, or
  confirmed off by a second typed name when unreachable. Then the standby is promoted, the app is
  repointed and restarted (the pooler too), the plan file is rewritten, and every step is audited.
- **FR-5709**: `opscrew db replica rebuild` MUST copy the standby again through an approved plan
  with `allowDestroy` and the server's name typed. It is needed after a `lost` slot, a promotion
  (the old primary) or a whole-server restore.
- **FR-5710**: Removing `replica` MUST drop its slot on the primary through an approval of its
  own, which provision asks after the deploy that turned replication off (while the standby still
  streams, the slot stays), and then clear `deployment.replicas`.
- **FR-5711**: Without `replica`, every rendered file MUST stay byte for byte as before.
- **FR-5712**: The guide MUST explain the replica, its disk limit, that it is not a backup, the
  read configuration per framework, read-your-writes, the switch, the rebuild, and upgrades.

## Success Criteria *(mandatory)*

- **SC-5701**: In the Docker test, a write on the primary is readable on the standby within a few
  seconds, and the readings show `streaming` with slot `reserved`.
- **SC-5702**: In the Docker test, after fencing and promotion, the old primary is stopped with
  restart `no`, and the new primary accepts a write.
- **SC-5703**: On the live pass (same provider), the app keeps answering through `promote`, and
  the switch takes under five minutes from approval to a healthy app.
- **SC-5704**: Existing plans without `replica` render byte for byte as before.

## Out of scope

- Synchronous replication (it hangs every write while its one standby is down).
- Automatic failover (Patroni, repmgr, pg_auto_failover): the founder's decision; it needs its own
  research and a standing approval.
- `pg_rewind` for the old primary (`wal_log_hints=on` keeps it possible later).
- PostgreSQL TLS inside the private network (WireGuard encrypts it).
- Editing app code to route reads.
- More than one standby per database; replicas of MySQL, MariaDB or MongoDB.
- Snapshots taken from the standby, and a standby drill.
- Rotating the `replicator` password: `opscrew rotate` keeps it and says so.

## Assumptions

- The catalogue's PostgreSQL 17 image, same digest on both servers (extensions from 045
  included), so physical replication's same-major, same-image rule holds.
- The private network of 018 links the servers; its firewall accepts only WireGuard traffic, so
  port 5432 is never open to the internet.
- Prices of traffic are not read; the note gives volumes only.
