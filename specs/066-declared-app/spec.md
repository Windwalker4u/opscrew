# Feature Specification: A declared app as input to the setup

**Feature Branch**: `066-declared-app`

**Created**: 2026-12-03

**Status**: Draft (the founder's roadmap entry of 2026-12-03; the design is the lead's)

**Input**: `specs/roadmap.md`, "066 A declared app as input to the setup". Facts and decisions:
[research.md](research.md).

## User Scenarios & Testing *(mandatory)*

### User Story 1 - A ready-made app definition is deployed as it is (Priority: P1)

A user, or a tool that generates app definitions, writes `opscrew/declared.yaml`. It names the
app's port and health route, its variables, the services it needs, its workers and cron jobs, its
storage and its builder. The user runs `npx opscrew analyze`, `interview` and `design`. The plan
uses every declared value. Analysis fills only what the file leaves out, and design says which
detected values the file overrode.

**Why this priority**: it is the feature.

**Independent Test**: with a fixture repository and a fragment that contradicts detection on each
field, design's plan carries the declared values, its output names each override, and a re-design
gives the same plan.

**Acceptance Scenarios**:

1. **Given** a fragment with `app.port: 8080` and a Dockerfile that exposes 3000, **When** design
   runs, **Then** the plan's port is 8080 and the output says "Used app.port 8080 from
   opscrew/declared.yaml; analyze found 3000."
2. **Given** a fragment declaring a `postgres` service and a worker with its command, **When** the
   interview runs, **Then** it doesn't ask for that worker's command or whether to keep an external
   Postgres.
3. **Given** a fragment that declares a variable not secret while its name looks secret, **Then**
   the plan keeps it secret.
4. **Given** the user removes a field from the fragment, **When** design runs again, **Then** the
   field keeps its last value in `opscrew/plan.yaml`, where it counts as the user's own edit. To
   hand it back to detection, the user deletes it from `plan.yaml` too (lead decision, 2026-12-03:
   design records nothing new in the plan, so it can't tell a declared value from an edit).

### User Story 2 - A mistake in the fragment is caught with a plain message (Priority: P1)

A fragment with a misspelled field, a wrong type or a field only design sets (such as `target`)
stops the phase that reads it, with the file, the field's path and what to do.

**Independent Test**: each kind of error gives its message, and `declared.schema.json` makes an
editor flag the same file.

### User Story 3 - A tool validates fragments without OpsCrew running (Priority: P2)

A tool that generates app definitions validates them against
`packages/plan-schema/schemas/declared.schema.json`, generated with `plan.schema.json` from the same
field schemas.

### Edge Cases

- A target without a server (Cloudflare's hosting, GitHub Pages, a hosting account) or a managed
  cloud: the fragment's parts that target can't use are reported as not used, never refused.
- A declared builder that can't build the app: the same refusal as a hand-picked builder, naming the
  fragment's field.
- A further app: its own `opscrew/apps/<key>/declared.yaml`.
- No fragment: everything works exactly as today.

## Requirements *(mandatory)*

- **FR-6601**: `DeclaredAppSchema` (strict, `schemaVersion: 1`, every other field optional) covers
  `app` (`port`, `healthPath`, `buildContext`, `dockerfile`, `releaseCommand`, `memoryMb`, `env[]`,
  `build: { builder, runtime, probe }`), `processes` (`workers[]`, `cron[]`), `services[]` (kind,
  name, options, enabled, without `reason`, `licence` or `version`) and `storage`. Its field types
  are the plan's own.
- **FR-6602**: `declared.schema.json` is generated beside `plan.schema.json` by the same script,
  and a test fails when it is stale.
- **FR-6603**: Analyse, interview and design read `opscrew/declared.yaml` (or the further app's)
  when it exists, and refuse an invalid one with the file, the path and the fix.
- **FR-6604**: Precedence is declared, then detected, then default, field by field. Lists merge by
  name, and a declared entry replaces the detected one; `enabled: false` turns a detected entry
  off. A variable is secret when either source says so.
- **FR-6605**: Design applies the fragment after its keep rules, prints one line per field that
  overrode a detected value, and records nothing new in the plan. A declared builder maps to
  `app.build.chosen: user`.
- **FR-6606**: The interview skips the questions the fragment answers (worker commands, keeping
  external services, data criticality's skip rule).
- **FR-6607**: The managed-cloud designs apply `app.port`, `app.healthPath` and `app.env`, and
  report the rest as not used there.
- **FR-6608**: A guide page documents the file, every field, the precedence and the schema file.

## Success Criteria *(mandatory)*

- **SC-6601**: With a fragment, a re-design writes the same plan.
- **SC-6602**: Without a fragment, every existing snapshot and test stays as it is.
- **SC-6603**: Every field of the fragment, with a value that differs from detection, ends in the
  plan.

## Out of scope

Declaring the target, DNS, CI/CD, budget or approvals; variable values; ready-made images;
several persistent folders; a health check without HTTP (068); a public schema URL.
