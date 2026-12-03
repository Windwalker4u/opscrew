# Specification: Test-Gated Preview Promotion (054)

## Goal

Enable automated end-to-end (E2E) verification against pull request previews and gate `opscrew promote` on named GitHub Actions check runs for the commit being promoted, with an explicit, hash-bound, audit-logged override path.

## Requirements

1. **Machine-readable preview URL output and artifact (`@opscrew/iac-templates`):**
   - In GitHub Actions preview workflows (`.github/workflows/opscrew-preview[-<app>].yml`), expose `url: ${{ steps.up.outputs.url }}` in `jobs.deploy.outputs`.
   - When the preview is running (`running` or `seed-failed`) and has a non-empty URL, write `$RUNNER_TEMP/opscrew-preview.json` containing `{ url, state, pr, commit, app }` and upload it using pinned `ACTIONS.uploadArtifact` as artifact `opscrew-preview-url` (or `opscrew-preview-url-<appKey>` for a further app) with `retention-days: <previews.lifetimeDays>`.
   - In GitLab CI preview jobs (`preview_up`), capture the server's `opscrew-preview:` response, write `PREVIEW_URL=https://<host>` into `preview.env` (`artifacts.reports.dotenv`) and `opscrew-preview.json` (`artifacts.paths`) with `expire_in: "<lifetimeDays> days"`, failing if the preview did not start.

2. **Optional check gate in `opscrew/plan.yaml` (`@opscrew/plan-schema`):**
   - Extend `EnvironmentSchema.deploySource` (`from: "promote"`) with optional `requiredChecks`: non-empty list of 1–20 trimmed check-run names (1–200 chars each).
   - Regenerate `packages/plan-schema/schemas/plan.schema.json`.
   - Preserve `requiredChecks` in `withDeploySource` when updating a promoted environment's source.

3. **GitHub Check Runs read API (`@opscrew/connector-github`):**
   - Add `CheckRun` type and `GitHubClient.listCheckRuns(owner, repo, ref, checkName?)` calling `GET /repos/{owner}/{repo}/commits/{ref}/check-runs?filter=latest&per_page=100` (with optional `check_name`), passing `Checks: Read` as the permission hint on 403.
   - Document `Checks: Read (optional, for test-gated opscrew promote)` in `GITHUB_TOKEN_PERMISSIONS`.

4. **Check-run gating and audited override in `opscrew promote` (`@opscrew/agents`, `opscrew` CLI, `@opscrew/mcp-server`):**
   - Combine `deploySource.requiredChecks` from `plan.yaml` with optional per-invocation `requireChecks` (`--require-check <name>` in CLI, `requireChecks` in `opscrew_promote` MCP tool).
   - Apply the gate on forward promotions (both server images in `run.ts` using SLSA-verified `build.commit`, and Cloudflare Workers builds in `site.ts` using `workflowRun.headSha`), and **never** on rollbacks (`--digest <previous>` or `--version`).
   - Refuse (`PHASE_PRECONDITION`, nothing deployed, before approval/dispatch) when any required check is missing, pending (`status !== "completed"`), or non-success (`conclusion !== "success"`), naming every failing check, its status/conclusion, URL if available, and the commit SHA.
   - Support explicit override (`--override-check` in CLI, `overrideCheck: true` in `opscrew_promote` MCP tool):
     - When no required checks are configured or all already passed, print a one-line notice that `--override-check` had no effect; when any required check did not pass, warn and bind overridden checks into `promotionHash` / `buildPromotionHash`.
     - Always still require full hash-bound `promote` approval showing the overridden checks in the approval details.
     - Record an audit log entry (`kind: "approval"`, `action: "promote check-gate override"`) naming the target, commit, overridden checks, and promotion hash.

5. **Tests & Documentation:**
   - Unit tests for preview workflow output/artifact (GitHub Actions + GitLab CI), `plan-schema` `requiredChecks` validation + JSON Schema export, `GitHubClient.listCheckRuns`, `promote` check gate (pass, missing, pending, failed, multiple checks, rollback exempt, Cloudflare Workers build promotion, audited override + hash binding), CLI `--require-check` / `--override-check`, and MCP `opscrew_promote` (staying under the 40,000-char `tools/list` budget).
   - Update `docs/guide/previews.md` documenting the preview URL output/artifact, E2E workflow consumption, `requiredChecks` in `plan.yaml`, `--require-check`, and audited `--override-check`.
