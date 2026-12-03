# Research: A declared app as input to the setup (Feature 066)

**Feature:** `066-declared-app` | **Date:** 2026-12-03
**Sources:** this repository at `195c366f` (file paths and exported names below). No outside sources:
everything here is OpsCrew's own code.

**Format.** R1–R5 map what exists today. Then the open design questions, each with options and a
recommendation, then what stays out of 066.

---

## R1. The data flow: analyse → interview → design

**Analyse** (`runAnalyze`, `packages/agents/src/analyze/run.ts`):
- Calls `detectProjectDetails(root, appDetectOptions(paths, appDir))` from `@opscrew/detect`
  (`packages/detect/src/detect.ts`). It returns `ProjectFacts` (`ProjectFactsSchema`,
  `packages/plan-schema/src/facts.ts`) and the app candidates.
- `summarizeFacts` writes the deterministic summary and risks. With `ai`, the Analyst may correct
  four fields only (`CORRECTABLE` = `appKind`, `port`, `startCommand`, `healthEndpoint`;
  `applyCorrections`).
- It writes `opscrew/architecture.json` (`ArchitectureSchema`: `facts`, `summary`, `risks`,
  `aiEnriched`) and `ARCHITECTURE.md` with `writeArtifact("architecture", …)`.
- It overwrites the previous file every run. It reads only `appDir` from it, or from
  `requirements.yaml` (`chosenAppDir`). For a further app, the folder comes from
  `opscrew/apps/<key>/app.yaml`.
- The MCP route has no analyse tool that writes. `opscrew_detect` writes nothing, and
  `opscrew_select_design` runs `runAnalyze(phase, { ai: false })` itself
  (`packages/mcp-server/src/tools/design.ts`).

**Interview** (`packages/agents/src/interview/run.ts`, `questions.ts`, `components.ts`):
- Reads the facts from `architecture.json`. `buildQuestions` and `buildComponentQuestions` ask only
  what the facts cannot answer.
- `inferredAnswers` fills the rest: `dataCriticality: none` when `storesData(facts)` finds no
  database, and every hosted kind kept (`hostedKinds`).
- The component questions come from the facts too: `keepExternalServices.<kind>` per detected
  service, `objectStorage` when `facts.objectStorage` is set, and `workerCommands.<worker>` for a
  detected worker without a command.
- It writes `opscrew/requirements.yaml` (`RequirementsSchema`, `packages/plan-schema/src/requirements.ts`).
- `withPlanSettings` folds a readable plan's bucket choice back into the answers.

**Design** (`runDesign` → `design`, `packages/agents/src/design/run.ts`):
- `readInputs` reads the facts from `architecture.json` and the requirements
  (`readEnvironmentRequirements`).
- `componentsFor` calls `designComponents({ facts, requirements, previous, vcpus })`
  (`packages/agents/src/design/components.ts`). It returns the web process's memory, the workers
  and cron jobs (`workersFor`, `cronFor`), the services (`freshServices`, then `keepServices`,
  `resolveVariables`), `externalServices` and `storage` (`objectStorageFor` and the facts' `sqlite`
  and `files`).
- `chooseBuilder(facts, previousPlan, arch)` (`design/builder.ts`) picks the builder, the runtime
  and the `probe`. `appBuildOf` turns that into `app.build`.
- `optionToPlan` (`design/plan.ts`) builds the fresh plan. It sets `app.port` (`appPortFor`),
  `app.healthPath` (`healthRouteFor`, `design/code-changes.ts`), `buildContext`, `dockerfile`,
  `sharedPaths`, `releaseCommand`, `migrations` and `app.env`. The variables come from
  `facts.envVars`, `FRAMEWORK_ENV`, `choosingSettings`, `storageEnv` and `serviceAppVariables`.
- `keepPlanSettings` (run.ts) and `keptEdits` (`design/kept-edits.ts`) then carry the user's edits
  over from the previous plan, and design writes `opscrew/plan.yaml`.
- **Managed clouds** (`packages/agents/src/{aws,azure,gcp}/design.ts`) skip `designComponents`,
  `optionToPlan` and `keepPlanSettings`. They build `app` themselves:
  - `port: facts.port ?? 3000`;
  - `healthPath: facts.healthEndpoint ?? "/health"`;
  - `env` on AWS from `awsAppEnv` through `keptAppEnv`; Azure and Google Cloud write `env: []`;
  - `processes`, `services` and `storage` left empty.

## R2. What design keeps from a previous plan today

The previous plan is the environment's own plan. For the shared fields of another environment built
from the same branch, it is prod's plan (`shared` in `keptEdits`).

| Field | Rule today | What wins over the user's edit |
|---|---|---|
| `app.port`, `app.healthPath` | Kept from `shared` with a "Kept … analyze found …" line (`keptEdits`) | Nothing, on server targets. Server-less targets drop them. |
| `app.releaseCommand`, `app.migrations` | Kept, with a line. A removed release command returns while analyse finds one. | Detection, when the user removed one |
| `app.name`, `app.maxBodyMb` | Kept (`keepPlanSettings`) | — |
| `app.memoryMb` | Kept (`designComponents`: `previous?.app.memoryMb`) | — |
| `app.env[]` | A variable still detected keeps `secret` (OR of both plans), `source` and `optional`. A hand-added `source: user` variable stays (`added`). A hand-added `generated` or `derived` variable is dropped. | Service-filled names (`serviceFilledNames`) follow the services. A detected secret stays secret (fail closed). |
| `app.build` | With `chosen: user`, the builder is kept unless `userChoiceCheck` refuses it (`chooseBuilder`). `runtime` follows `resolveRuntime`. `githubToken` is kept only for `own-dockerfile`. | `probe`, `workdir`, `webRoot` and `phpExtensions` are always re-derived |
| `app.dockerfile` | Kept only with `chosen: user` and `own-dockerfile` | Otherwise re-derived |
| `app.sharedPaths` | Union of the plan's and the detected folders | A removed detected folder comes back |
| `app.buildContext` | Not kept: always `buildContextFor(facts, builder)` | Detection |
| `processes.workers[]` | Same name keeps `count`, `memoryMb`, `stopGraceSeconds` and `enabled`. A `source: user` worker stays. (`workersFor`) | The command: `found.command` (Procfile or library) beats the plan's. A detected worker no longer found is removed. |
| `processes.cron[]` | A route job keeps its name and `enabled`. Command jobs stay as written. (`cronFor`) | A route job's `schedule` comes from `vercel.json`, and its removal there removes the job |
| `services[]` | Same name and kind (or engine family): `version`, `memoryMb` (at least the catalog minimum), `enabled`, `options` and `variable` are kept. An undetected service stays, with a line. (`keepServices`) | Dragonfly on too few vCPUs (`withoutChosenDragonfly`). `reason` and `licence` are re-derived. |
| `storage.objectStorage` | The provider and bucket are kept where they still work (`objectStorageFor`) | The interview's `s3: true` drops it |
| `storage.sqlite`, `storage.files` | **Not kept**: always from `facts.sqlite` and `facts.files` | Detection. A hand-added `files.dir` is lost. |
| `externalServices` | Not kept: re-derived from the facts and the answers | Detection |
| target, DNS, CI/CD, deploy, security, observability and the rest | Kept by `keepPlanSettings` | Out of scope for 066 |

So the keep rules are spread over about eight functions, each with its own notion of "the user
set it". Only `app.build.chosen` records who set a value.

## R3. The plan schema (`packages/plan-schema`)

**App-describing fields** (`DeployPlanFieldsSchema`, `plan.ts`; components in `components.ts`):

| Part | Fields |
|---|---|
| Services | `services[]` (`PlanServiceSchema`). Each has `name?`, `kind` (`SelfHostedServiceKindSchema`), `version`, `memoryMb`, `enabled`, `server?`, `replica?`, `options` (per kind), `variable?`, `reason` and `licence`. Also `externalServices[]` (`ServiceKindSchema`). |
| Processes | `processes.workers[]` (`name`, `command`, `source: procfile\|library\|user`, `count`, `single`, `stopGraceSeconds`, `memoryMb`, `enabled`, `servers?`) and `processes.cron[]` (`name`, `schedule`, `command` or `route`, `enabled`), all in `ProcessesSchema` |
| Variables | `app.env[]`: `name`, `secret`, `source: user\|generated\|derived`, `optional?`, `buildArg?`. Names only, never values. |
| Storage | `storage.sqlite.dir`, `storage.files.dir` (one folder each) and `storage.objectStorage`, all in `StorageSchema` |
| Builder | `app.build` (`AppBuildSchema`): `builder` is one of `generated-dockerfile`, `own-dockerfile`, `buildpacks` or `railpack` (`ImageBuilderSchema`, `enums.ts`). It also holds `chosen`, `reason`, `runtime`, `probe`, `automatic?`, `workdir?`, `webRoot?`, `githubToken?` and `phpExtensions?`. Beside it: `app.buildContext`, `app.dockerfile` and `app.sharedPaths`. **There is no builder for a ready-made image.** |
| Health probe | `app.healthPath` (default `/health`) and `app.build.probe` (`node`, `python`, `ruby`, `php`, `wget`, `bash` or `none`) |
| Other app fields | `app.port` (required), `app.releaseCommand`, `app.migrations`, `app.memoryMb` and `app.maxBodyMb` |

**Generation and publication:**
- `toJsonSchemas()` and `renderJsonSchemaFiles()` live in `src/json-schema.ts`, and
  `scripts/gen-schemas.ts` (`pnpm --filter @opscrew/plan-schema gen:schemas`) writes
  `packages/plan-schema/schemas/plan.schema.json`. `json-schema.test.ts` fails when the committed
  file is stale.
- The schemas are draft-07, built with `z.toJSONSchema(…, { io: "input" })`, so fields with
  defaults are optional. The title is "OpsCrew deploy plan (opscrew/plan.yaml)" and the description
  says "Schema v1".
- **There is no `$id`, no URL and no `$defs`.** The file is 4,480 lines with everything inlined.
- "Published" today means only "committed in the repository". `@opscrew/plan-schema` is private,
  and the CLI's npm `files` ship only `dist`.
- Plan files carry the `YAML_HEADER` comment, not a `$schema` reference.
- The name `app.schema.json` is already taken. It describes a further app's record,
  `opscrew/apps/<key>/app.yaml` (`AppRecordSchema`, `apps.ts`, artefact kind `app`).

**Can a partial plan validate today? No.**
- `DeployPlanSchema` is a pipe: `DeployPlanFieldsSchema.superRefine(…).transform(…)`. The fields
  schema is not exported.
- zod 4.6.5 has `z.deepPartial`, but it calls `.partial()` on each object. `.partial()` throws on
  object schemas that carry refinements (`zod/v4/core/util.js`, `partial`).
- The app's own parts carry refinements: the env entry, `AppBuildSchema`, `WorkerSchema`,
  `CronJobSchema` and `PlanServiceSchema`.
- A partial schema therefore has to be written by hand. Most of its parts can reuse the exported
  pieces: `ProcessesSchema`, `StorageSchema`,
  `ImageBuilderSchema`, `EnvVarNameSchema`, `PortSchema`, `UrlPathSchema`, `CommandLineSchema` and
  `MemoryMbSchema`. Services are the exception. `PlanServiceSchema` requires `reason`, `licence`, `version` and
  `memoryMb`, and its per-kind union (`ServiceEntrySchema`) is not exported. So the fragment needs a
  looser service entry, built from `serviceEntry` in `components.ts`.

## R4. The input routes that exist

- **CLI:**
  - `opscrew analyze` takes `--no-ai`, `--model`, `--max-budget`, `--dir` and `--app`.
  - `opscrew interview` takes `--answers <file>` (YAML or JSON keyed by question id, including
    `keepExternalServices.<kind>` and `workerCommands.<worker>`) and `--portainer-cert`.
  - `opscrew design` takes `--option`, `--set` (repeatable), `--env`, `--app` and `--host-key`.
    Nothing takes a plan fragment.
- **`--set`:** only for managed clouds. `RunDesignOptions.setFlags` reaches
  `runAwsDesign`/`runAzureDesign`/`runGcpDesign`, which call the provider definition's
  `applyOverrides({ target, setFlags })` (`ManagedCloudProviderDefinition`, loaded in
  `aws/loader.ts`). It changes `target.components` only (for example `compute.service=ec2-compose`)
  and reports `applied` with the cost delta. It never touches `app`, `services` or `processes`.
- **MCP:**
  - `opscrew_detect` is read-only.
  - `opscrew_interview_questions` and `opscrew_save_requirements` take `answers` keyed by question
    id.
  - `opscrew_design_options` and `opscrew_select_design` take `optionId` plus the project, app and
    environment.
  - No tool takes app facts.
- **Files analyse and design read:**
  - `opscrew/architecture.json`: analyse rewrites it, and design reads it.
  - `opscrew/requirements.yaml`: only its `appDir` is read before analyse.
  - `opscrew/apps/<key>/app.yaml`: the further app's folder.
  - The previous `opscrew/plan.yaml`: design's keep rules (R2), plus `chooseBuilder`'s
    `chosen: user`.
  - Editing `plan.yaml` by hand is the only way to declare anything today. It works for the fields
    in R2's "kept" column and fails for the rest.
- **Paths:** `ProjectFiles` and `SharedProjectFiles` (`packages/core/src/paths.ts`) hold every
  artefact path. A further app's files sit under `opscrew/apps/<key>/`, and environments under
  `environments/<env>/`. The facts are shared by all environments (`shared.architecture`).

## R5. Every place that assumes a value came from analysis

A declared value must win in each of these places.

| Value | Where it is derived | Note for 066 |
|---|---|---|
| Port | `detect.ts`: start scripts, then Dockerfile `EXPOSE`, then source, then `defaultPort`. `appPortFor` (`design/plan.ts`) adds the Python 8000 / 3000 fallback and `containerPort`. Managed clouds use `facts.port ?? 3000`. | The port-config code change (`code-changes.ts`) also reads `facts.port` |
| Health route | `facts.healthEndpoint`, then `healthRouteFor` (`/`, `/api/health`, `/health`) | `healthRouteFor` also adds the `health-endpoint` code change. A declared route must stop that code change. |
| Probe | `probeFor(builder, language, stack)` in `chooseBuilder` | Always re-derived today |
| Builder | `chooseBuilder`: the user's choice, then the repo's Dockerfile, then Railpack/Bun, the generated Dockerfile, Buildpacks or Railpack | `chosen: user` is the only existing "declared" marker, and `userChoiceCheck` can refuse it |
| Dockerfile, build context | `optionToPlan` from `facts.docker.dockerfile` and `buildContextFor` | |
| Secret or not | `isSecretLikely(name)` (`detect/src/env.ts`) → `facts.envVars[].secretLikely` → `secret` | A secret flag stays an OR (fail closed): a declared `secret: false` cannot lower it |
| Variable source | `GENERATED_SECRETS`, `addressVariable`, `serviceUrlKind`/`urlService`, `FRAMEWORK_ENV`, `choosingSettings`, `storageEnv`, `serviceAppVariables` | |
| Optional variable | `hasDefault && !secretLikely` | |
| Workers | `detectWorkers` (`detect/src/processes.ts`): the Procfile, then job libraries. `workersFor` takes the detected command first. | Also `background-jobs.ts`, `design/hosting.ts`, `hosting/fit.ts` and the interview's `workerCommands` |
| Cron | `vercelCronJobs`, `cron.php` → `cronFor` | |
| Services | `addDependencyServices`, `addEnvServices` and friends (`detect/src/services.ts`) → `facts.services` → `freshServices` and `externalServices` | The interview's `keepExternalServices` questions and `storesData` (data criticality) also read `facts.services` |
| Storage | `detectSqlite`, `detectObjectStorage` (`detect/src/storage.ts`) → `facts.sqlite`, `facts.files`, `facts.objectStorage` | `checkSqliteFolder` and `checkKeptFolder` check the folder against the repository |
| Release command | `detectRelease` → `releaseCommandInImage` | |
| App name | `appNameFor(facts)` | |

---

## Open design questions for the lead

### Q1. The fragment's file and name

- **A.** A committed file beside the other artefacts: `opscrew/declared.yaml`, and
  `opscrew/apps/<key>/declared.yaml` for a further app. All environments share it, like
  `architecture.json`. Analyse, interview and design read it when it exists.
- **B.** A flag only: `--from <file>` on analyse, interview and design, plus an MCP parameter. Each
  run must pass it again, and a re-design without it loses the declaration.
- **C.** `opscrew/app.yaml`. It clashes with the existing `app` artefact kind, `app.schema.json`
  and `opscrew/apps/<key>/app.yaml`, which mean "a further app's record".

**Recommendation: A, plus a one-shot import.** `opscrew analyze --declared <file>` (and an MCP
`declared` argument on the analyse step) validates the file and copies it to the committed
location. Every later phase then reads the file, so a re-design keeps the declaration without
extra bookkeeping. This follows Principle II: the declaration is a plain file the user owns. The
name `declared.yaml` avoids C's clash. `ProjectFiles` gets one path in `@opscrew/core`.

### Q2. The fragment's schema

- **A.** `plan.schema.json` with a deep-partial `$defs` entry. zod cannot derive it (R3:
  `.partial()` throws on refined objects), and the generated file has no `$defs`, so the
  generator would need restructuring.
- **B.** A hand-written zod schema, `DeclaredAppSchema`, built from the plan's exported pieces. It
  becomes a sixth artefact kind, `declared`, in `ARTIFACT_KINDS`, generated as
  `schemas/declared.schema.json` by the same `gen:schemas` script. Every field is optional. The
  fields that only design can fill (`reason`, `licence`, `chosen`, `automatic`, `workdir`, price)
  are left out.
- **C.** Accept a full or partial `plan.yaml` and validate it with `DeployPlanSchema`. That fails:
  a fragment lacks `target`, `cost`, `dns` and the other required fields.

**Recommendation: B.** It is the smallest change that validates and stays in step with the plan.
Its field types are the plan's own schemas, so a value valid in the fragment is valid in the plan.
The roadmap says the fragment "validates against the published `plan.schema.json`". Read that as
the same field shapes and the same generator, published next to it. Shape:
`{ schemaVersion, app?: { port?, healthPath?, buildContext?, dockerfile?, releaseCommand?, memoryMb?, env?, build?: { builder?, runtime?, probe? } }, processes?, services?, storage? }`.
Service entries leave out `reason`, `licence` and `version`; the catalog fills those. Publishing a
stable URL (a `$id`) is a separate outward-facing choice. Q7 covers it.

### Q3. Precedence and conflicts

- **A.** Declared beats detected beats default, field by field. A list (`env`, `workers`,
  `services`) merges by name, and a declared entry replaces the detected one of that name.
- **B.** As A, but a declared list is complete: a declared `services` list means "only these", and
  detected services the fragment leaves out are not added.
- **C.** Detected beats declared, with a warning. This is the opposite of what the feature asks.

**Recommendation: A, with one exception and one report.**
- **The exception:** a variable is secret if either source says so. That keeps today's fail-closed
  rule (`keepPlanSettings`), so a declaration can mark a variable secret but never unmark one.
- **The report:** a conflict is not an error. Design prints one line per field where detection
  disagrees, in the existing `keptEdits` style: "Used app.port 8080 from opscrew/declared.yaml;
  analyze found 3000." It also prints the existing `keptChangesLine`.
- **Detected entries the fragment omits:** they stay, as `keepServices` already keeps undeclared
  services. A declared `enabled: false` turns one off. B's "complete list" semantics need a flag
  per list, which is not needed now.
- **Refusals stay refusals:** `userChoiceCheck` still refuses a builder that cannot build the app,
  and the error names the fragment's field.

### Q4. What the interview still asks

**Recommendation:** the interview reads the fragment and drops the questions it answers:
- `workerCommands.<worker>` for a declared worker command;
- `keepExternalServices.<kind>` for a service kind the fragment declares as run by OpsCrew;
- data criticality's skip rule (`storesData`), which also counts declared database services.

Everything about where and how to deploy stays: provider, region, budget, scale, uptime, domain,
DNS, signing and deploy tags. Those answers belong in `requirements.yaml`, and 066 does not move
them. Smallest form: merge the fragment into the facts the interview reads (one function, used by
the interview and by design), so `buildQuestions` changes nowhere else.

### Q5. How design records that a value was declared

- **A.** Record nothing in `plan.yaml`. The committed fragment is the record (Q1 A), and every
  design re-applies it after the keep rules.
- **B.** Add a per-field `declared` marker to the plan, generalising `app.build.chosen: user`. That
  is a schema change on many fields.
- **C.** Store the fragment's hash in the plan, to detect a changed declaration.

**Recommendation: A.** The order in design is: fresh plan from detection, then the keep rules
(R2), then the declared values. A re-design then keeps them by construction, and removing a field
from the fragment hands it back to detection. One small fix rides along: the declared builder maps
to `chosen: user`, so `chooseBuilder` and the plan stay as they are. The managed-cloud designs
(R1) apply the same merge for `app.port`, `app.healthPath` and `app.env`. Their processes and
services stay empty there, and the fragment's are reported as not used on that target.

### Q6. Validation errors for unknown fields

**Recommendation:** use strict objects (`z.strictObject`), like every artefact. An unknown or
misspelled field is an error that names the path and the file, read through
`readArtifact("declared", …)` and its `ARTIFACT_HINTS` entry ("Fix the field shown above in
opscrew/declared.yaml…"). The JSON schema gets `additionalProperties: false` for free, so editors
flag it as well. A field the plan has but the fragment does not (`target`, `cost`) gets a plain
message: "is set by design, not declared; remove it".

### Q7. Versioning of the format

**Recommendation:**
- `schemaVersion: 1` (a literal) as the first field, like every artefact. No compatibility shims:
  breaking changes before 1.0 bump the minor version and go in the changelog.
- Give the generated schema a `$id` only when the lead or the founder picks a public URL for it.
  Publishing a URL is outward-facing, so the founder decides. Until then the committed file and its
  raw GitHub address serve editors.
- A tool that generates app definitions writes `schemaVersion: 1` and validates against
  `declared.schema.json`.

### Q8. Things the fragment cannot say yet (worth confirming)

- **A ready-made image** (no build). `ImageBuilderSchema` has no image builder, and the roadmap's
  "Later" list holds "containers from images outside OpsCrew's service catalog". Recommendation:
  leave it out of 066. `build.builder` takes today's four builders only.
- **Several persistent folders.** `storage.files` holds one folder, and the roadmap's "Later" list
  holds the rest. Recommendation: the fragment takes one folder.
- **A health check without HTTP** is feature 068. Keep `healthPath` and `probe` as they are, and let
  068 extend the fragment.
- **Targets without a server** (Cloudflare's hosting, GitHub Pages, hosting accounts). Services,
  workers and storage there are reported as not used. Design does not refuse them.

## Out of scope for 066

Declaring the target, DNS, CI/CD, budget or approvals; values of variables (names only, Principle
IV); a stable public schema URL (the founder's call); and the further-app and environment layout,
which stays as `paths.ts` has it.

## Decisions (lead, 2026-12-03)

- **Q1:** A, without the import flag. The fragment is the committed file `opscrew/declared.yaml`
  (`opscrew/apps/<key>/declared.yaml` for a further app). A tool or the user writes it, and
  analyse, interview and design read it when it exists. There is no `--declared` flag and no new
  MCP parameter: the file is the interface, and the MCP tool list is near its size limit.
- **Q2:** B. `DeclaredAppSchema` (strict, every field optional) is a new artefact kind `declared`,
  generated as `packages/plan-schema/schemas/declared.schema.json` beside `plan.schema.json`, with
  field types reused from the plan's schemas.
- **Q3:** A, with the secret OR rule and one report line per overridden field.
- **Q4–Q6:** as recommended.
- **Q7:** `schemaVersion: 1`, and no `$id` until a public schema URL is chosen. The committed file
  is the contract.
- **Q8:** as recommended: today's four builders, one files folder, HTTP health only (068 extends
  it), and fragment parts a target can't use are reported, not refused.
