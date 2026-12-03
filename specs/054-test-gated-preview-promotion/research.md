# Research: Test-Gated Preview Promotion (054)

## 1. Publishing Preview URLs to Downstream E2E Workflows

### GitHub Actions (`actions/upload-artifact` + `workflow_run`)
- **Official sources:**
  - GitHub Docs — [Events that trigger workflows: `workflow_run`](https://docs.github.com/en/actions/writing-workflows/choosing-when-your-workflow-runs/events-that-trigger-workflows#workflow_run)
  - GitHub Docs — [Storing and sharing data from a workflow](https://docs.github.com/en/actions/writing-workflows/choosing-what-your-workflow-does/storing-and-sharing-data-from-a-workflow)
  - `actions/upload-artifact` (already pinned in `packages/iac-templates/src/pins.ts` as `ACTIONS.uploadArtifact` at `cf430e030ddbb5b0abf93d22962f4752f3646cd9 # v7.0.2`).
- **Findings:**
  - OpsCrew's preview workflow (`.github/workflows/opscrew-preview[-<app>].yml`) currently computes `url="https://$detail"` inside `deploy`'s `up` step and passes it to `environment.url`, but does not export `url` in `jobs.deploy.outputs` and does not upload a machine-readable artifact.
  - Exposing `url: ${{ steps.up.outputs.url }}` on `jobs.deploy.outputs` lets jobs within the same workflow read `needs.deploy.outputs.url`.
  - Uploading a small JSON file (`opscrew-preview.json`, written in `$RUNNER_TEMP` using `node -e` with `JSON.stringify` to avoid shell-quoting bugs) as an artifact named `opscrew-preview-url` (or `opscrew-preview-url-<appKey>` for a further app) with `retention-days: <previews.lifetimeDays>` lets any downstream E2E workflow triggered via `workflow_run` (or another job) download the artifact and read `url`, `state`, `pr`, `commit`, and `app` cleanly without scraping PR comments.
  - Uploading the artifact requires no extra workflow permissions beyond `contents: read` and `packages: read` already on `deploy`, and runs only after `Stop unless the preview runs` when `steps.up.outputs.url != ''`.

### GitLab CI (`artifacts.reports.dotenv` + `opscrew-preview.json`)
- **Official source:** GitLab Docs — [`artifacts:reports:dotenv`](https://docs.gitlab.com/ci/yaml/artifacts_reports/#artifactsreportsdotenv).
- **Findings:**
  - Capturing the server's `opscrew-preview: running <host>` / `seed-failed <host>` answer in `preview_up` and exporting `PREVIEW_URL=https://<host>` via `preview.env` (`artifacts.reports.dotenv`) plus `opscrew-preview.json` (`artifacts.paths`) makes `$PREVIEW_URL` available directly to downstream E2E jobs in the same MR pipeline.

## 2. Reading Check Run Status Before Promotion

### GitHub REST API — List Check Runs for a Git Reference
- **Official source:** GitHub REST API Docs (`2022-11-28`) — [List check runs for a Git reference](https://docs.github.com/en/rest/checks/runs#list-check-runs-for-a-git-reference).
- **Endpoint:** `GET /repos/{owner}/{repo}/commits/{ref}/check-runs`
- **Query parameters:**
  - `filter=latest` — returns only the most recent check run per name/check suite, preventing an earlier failed attempt from blocking promotion after a successful retry.
  - `check_name=<name>` (optional) — filters to check runs matching that exact name.
  - `per_page=100` — up to 100 check runs per page.
- **Permissions:**
  - Fine-grained PAT / GitHub App: **`Checks: Read`** (`checks=read`).
  - Classic PAT: `repo` scope for private repositories (public repositories readable without extra scopes).
- **Response fields used:**
  - `check_runs[].id` (number)
  - `check_runs[].name` (string)
  - `check_runs[].status` (`queued` | `in_progress` | `completed` | `waiting` | `requested` | `pending`)
  - `check_runs[].conclusion` (`success` | `failure` | `neutral` | `cancelled` | `skipped` | `timed_out` | `action_required` | `stale` | `null`)
  - `check_runs[].html_url` (string | null)
  - `check_runs[].completed_at` (string | null)
- **Passing rule:** A required check passes **only** when the latest check run matching its exact name has `status === "completed"` and `conclusion === "success"`. Missing check runs, non-completed runs (`queued`, `in_progress`, `waiting`, etc.), and any other conclusion (`failure`, `cancelled`, `timed_out`, `skipped`, `neutral`, `action_required`, `stale`, `null`) refuse promotion.

## 3. Safety & Approval Alignment (Constitution Principles I & IV)
- The check gate runs **before** the hash-bound `promote` approval and **before** any workflow dispatch.
- Rollbacks (`--digest <previous>` on servers; `--version` on Cloudflare Workers / GitHub Pages) are **not** blocked by the check gate so emergency rollbacks always remain unblocked.
- Overriding a failing, pending, or missing check (`--override-check` / `overrideCheck: true`) **never** skips the `promote` approval:
  - The overridden check names and states are shown in the promotion approval details.
  - The sorted overridden check names are bound into the promotion hash (`promotionHash` / `buildPromotionHash`), so an approval for a passing promotion cannot be replayed with an override.
  - The override is recorded explicitly in the audit log (`kind: "approval"`, `action: "promote check-gate override"`).
