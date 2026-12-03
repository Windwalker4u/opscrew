# Plan: Test-Gated Preview Promotion (054)

## Design Decisions

1. **Preview artifact contract (`opscrew-preview-url[-<appKey>]` → `opscrew-preview.json`):**
   - `previewArtifactName(appKey?: string)` returns `"opscrew-preview-url"` for the first app and `"opscrew-preview-url-<appKey>"` for a further app.
   - `jobs.deploy.outputs` exposes `url: ${{ steps.up.outputs.url }}` alongside `state` and `detail`.
   - `opscrew-preview.json` is written to `$RUNNER_TEMP/opscrew-preview.json` with `node -e` (`JSON.stringify`) containing `{ url, state, pr, commit, app }`, and uploaded via pinned `ACTIONS.uploadArtifact` with `retention-days: ${previews.lifetimeDays}` only after `Stop unless the preview runs` and when `steps.up.outputs.url != ''`.
   - In GitLab CI (`gitlab.ts`), `preview_up` captures `opscrew-preview: (running|seed-failed) <host>`, writes `PREVIEW_URL=https://<host>` to `preview.env` (`artifacts.reports.dotenv`) and `opscrew-preview.json` (`artifacts.paths`), and fails cleanly when the preview does not start.

2. **Schema addition (`packages/plan-schema/src/plan.ts`):**
   - Add optional `requiredChecks: z.array(z.string().trim().min(1).max(200)).min(1).max(20).optional()` on the `from: "promote"` branch of `EnvironmentSchema.deploySource`.
   - Purely additive and backwards-compatible with all existing plans. Regenerate `packages/plan-schema/schemas/plan.schema.json`.

3. **GitHub Check Runs adapter (`packages/connectors/github/src/github.ts`):**
   - Add `CheckRun` interface (`id`, `name`, `status`, `conclusion`, `htmlUrl?`, `completedAt?`) and `listCheckRuns(owner, repo, ref, checkName?)` calling `GET /repos/{owner}/{repo}/commits/{ref}/check-runs?filter=latest&per_page=100` (plus `&check_name=...` when provided).
   - Pass `permission: CHECKS_READ` (`"Checks: Read"`) so missing token permissions report an actionable hint.

4. **Check-gate module (`packages/agents/src/promote/checks.ts`):**
   - Pure evaluation helper + async `enforceRequiredChecks(...)` shared by both server image promotion (`run.ts`) and Cloudflare Workers build promotion (`site.ts`).
   - Resolves effective required checks from `plan.environment?.deploySource` (`requiredChecks`) + `options.requireChecks` (trimmed, deduplicated).
   - Picks the latest check run (highest `id`) per required name; passes strictly on `status === "completed" && conclusion === "success"`.
   - Without `overrideCheck`: throws `OpsCrewError("PHASE_PRECONDITION", ...)` listing each missing/pending/failed check and commit before approval.
   - With `overrideCheck`: returns the overridden check summary so `promote` includes it in `promotionDetails`, binds sorted `overriddenChecks` into `promotionHash` / `buildPromotionHash`, and writes an explicit audit entry (`action: "promote check-gate override"`) once approved.

5. **CLI & MCP surface:**
   - CLI (`opscrew promote`): repeatable `--require-check <name>` and boolean `--override-check` (also repeated in `--approve` hints when used).
   - MCP (`opscrew_promote`): optional `requireChecks` (`string[]`) and `overrideCheck` (`boolean`) with concise descriptions so `tools/list` stays within the 40,000-character budget.

## Verification Plan

- `pnpm --filter @opscrew/plan-schema gen:schemas` + `vitest run`
- `pnpm --filter @opscrew/iac-templates exec vitest run src/workflow/preview.test.ts src/workflow/gitlab.test.ts` (update `preview.test.ts` snapshot)
- `pnpm --filter @opscrew/connector-github exec vitest run`
- `pnpm --filter @opscrew/agents exec vitest run src/promote/`
- `pnpm --filter @opscrew/mcp-server exec vitest run src/tools/environments.test.ts src/tool-list-size.test.ts`
- `pnpm --filter opscrew exec vitest run src/commands/promote.test.ts`
- `pnpm exec biome check` on all touched files
- `pnpm turbo run typecheck`
