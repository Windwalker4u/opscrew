# Implementation Plan: Generated workflow security updates (feature 061)

**Branch**: `061-generated-workflow-updates` | **Spec**: [spec.md](spec.md) |
**Research**: [research.md](research.md) | **Issue**: #124

## Summary

Each file OpsCrew generates for a pipeline gets a one-line marker (generator, template revision,
digest). The write path in agents classifies the existing copy, shows a diff for edited or unknown
copies and asks before replacing them. Approvals and the commit's audit entry list exactly the
files written. After the merge, verify and drift compare what GitHub runs with the marker. An
offline `opscrew workflows check` flags known-affected revisions. The managed-cloud workflows join
the same path. Core's own pins stay current with Dependabot.

## Constitution check

- **I (approvals):** no new kind of change to infrastructure. Repository writes keep their
  approvals; an edited file gets one more, with its diff. The pull request stays the human gate,
  so repository writes are not hash-bound (research Q5).
- **IV (secrets):** markers and artifacts hold paths, digests and versions only.
- **Simplicity:** reuses `keepNewerPins`, `workflowDigestAt`, `approveAndWriteRenderedFiles` and the
  audit log; no three-way merge, no registration, no network for the check.

## Design

### 1. The marker (iac-templates, `src/markers/`)

- `markerLine({ generator, template, revision, digest }, syntax)` and `parseMarker(text)`.
- `contentDigest(text)`: drop the marker line, normalize CRLF, replace each
  `owner/name@<40-hex>( # tag)?` with `owner/name@<pin>` and each `image@sha256:<hex>` with
  `image@<pin>`, then SHA-256.
- `stampMarker(file, generator)` adds or replaces the first-line marker. YAML and shell use `#`;
  `.mjs`/`.js` use `//`. A file whose first line is a shebang keeps it and takes the marker second.
- `classifyCopy(existing, rendered)` → `recognized | edited | unknown | newer`:
  - marker present, digest matches the content → `recognized` (or `newer` when its generator is
    a higher version than the running one);
  - marker present, digest differs → `edited`;
  - no marker: `recognized` when `contentDigest(existing)` equals `contentDigest(rendered)` after
    pin carry, else `unknown`.
- `TEMPLATE_REVISIONS`: template id → integer, e.g. `gha-deploy`, `gha-preview`, `gha-check`,
  `gha-outside-check`, `gha-portainer`, `gha-cloudflare-workers`, `gha-pages`, `gha-hosting`,
  `gha-sftp`, `gitlab-deploy`, `forgejo-gitea-deploy`, `azure-pipelines-deploy`, `deploy-steps`,
  `check-script`. The deploy steps and the check script share one id each, since they render
  together with their workflow.

### 2. Renderers say which template they are

- `RenderedFile` gains optional `template?: { id: string; revision: number }`. Each renderer in R1
  sets it from `TEMPLATE_REVISIONS`. Renderers don't stamp: stamping needs the CLI's version, which
  only agents have.
- The guard test renders a fixed fixture set of every template and compares each output's
  `contentDigest` with a recorded table `{ id, revision, digest }`. A changed digest with an
  unchanged revision fails with "bump TEMPLATE_REVISIONS.<id>". A pin refresh changes no digest.

### 3. The write path (agents, `shared/files.ts`)

- `approveAndWriteRenderedFiles` stamps every file with a `template` using `deps.version`, carries
  pins as today, then classifies the existing copies:
  - created and recognized files go into the one `repo-write` approval as today;
  - each edited, unknown or newer file gets its own `repo-write` approval whose details carry the
    unified diff (a small line diff; no dependency) and the state; declining keeps the file and the
    run goes on.
- The approvals carry `artifacts` (design 5) for the files they write.
- `diffRenderedFiles` (preview and drift) uses the same classification, so drift says
  "edited by hand" instead of "changed".

### 4. Managed clouds

- `ManagedCloudProviderDefinition` gains optional `workflowTemplate?: { id; revision }`; AWS, Azure
  and Google Cloud set it (`aws-deploy`, `azure-deploy`, `gcp-deploy`) with their own guard test.
- `aws/provision.ts`, `azure/provision.ts` and `gcp/provision.ts` hand the rendered workflow to
  `approveAndWriteRenderedFiles` instead of `writeFile`; the workflow reaches the repository through
  the same deploy-setup pull request as the server targets.
- Their actions are pinned `owner/name@<commit> # vX.Y.Z`. A test in agents fails when any provider
  pins an action that `ACTIONS` also pins to a different commit.

### 5. Approvals and the audit (contracts, core)

- `ApprovalRequest` and `ApprovalRecord` gain optional
  `artifacts?: readonly { path: string; digest: string; template?: string; revision?: number }[]`.
  `ApprovalGate.request` copies them into the record.
- The `git` commit audit entry gains the same list and `approvalId` (optional `AuditEntry` fields).
- opscrew-control-plane (hosted approvals) reads the same fields; the lead tells it when they land.

### 6. Checking what runs

- `workflowDigestAt` moves from `provision/postgres-rebuild-workflow.ts` to `shared/` unchanged.
- `checkWorkflowMatches` in verify, and a drift section, read each marked workflow at the deploy
  branch's tip through `github.api.fileText`, compute `contentDigest` and compare it with the
  marker. A mismatch is a finding naming the file; a fetch failure is "not checked" with the reason.
  Other platforms: "not checked".

### 7. `opscrew workflows check`

- A CLI command that finds the generated files of the checkout's apps (their known paths from the
  plan, plus any file with a marker), classifies each against its own marker (offline: no render),
  and prints a table: path, state, template@revision, generator.
- `AFFECTED_REVISIONS` (iac-templates, empty at first): `{ id, template, revisions, fixedIn,
  summary }[]`. An affected file is flagged with the fix: "run `npx opscrew provision` with OpsCrew
  <fixedIn> or later". Exit 1 when any file is affected or edited past an affected revision.
- `--json` for scripts. No `--fix`: provision is the repair (smaller than research Q7).
- No MCP tool: the MCP tool list is near its size limit, and the check is a read the CLI covers.

### 8. Core's own pins

- `.github/workflows/opscrew-template-pins.yml`: `on: workflow_dispatch`, one job with
  `if: false` and a step per `ACTIONS` entry (`uses: <pin>`), never run.
- `.github/dependabot.yml`: the `github-actions` ecosystem, weekly, grouped.
- A test in iac-templates parses that file and fails unless its pins equal `ACTIONS`;
  `scripts/update-pins.mjs` gains `--from-workflow` to copy a merged Dependabot bump into
  `pins.ts` (the release steps run it).

## Waves

1. Lead: contracts (design 5), the dormant pins workflow and Dependabot (design 8's files).
   Agents: the marker module and revision table (design 1).
2. Renderers' `template` and the guard test (design 2); the pins test and `--from-workflow`
   (design 8).
3. The write path (design 3); the managed clouds (design 4).
4. Verify and drift (design 6); `workflows check` (design 7).
5. Docs, the release steps, review and `/simplify`.

## Decisions

- **Plan 1.** The marker goes on line one, or line two after a shebang: Dependabot and editors keep
  it, and the check finds it without parsing YAML.
- **Plan 2.** No `--fix` and no `.opscrew-new` files: provision with its diff approvals is the one
  repair path.
- **Plan 3.** Legacy copies are matched only against the current render: older renderers are not
  kept.
