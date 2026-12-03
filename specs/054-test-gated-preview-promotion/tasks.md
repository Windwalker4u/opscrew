# Tasks: Test-Gated Preview Promotion (054)

- [x] T5401 Research GitHub Checks API (`commits/{ref}/check-runs`), preview workflow artifact contract, and GitLab dotenv reporting (`specs/054-test-gated-preview-promotion/research.md`, `spec.md`, `plan.md`, `tasks.md`).
- [x] T5402 Expose `url` output and upload `opscrew-preview.json` artifact (`opscrew-preview-url[-<app>]`) in `packages/iac-templates/src/workflow/preview.ts`, plus `preview.env` / `opscrew-preview.json` in `packages/iac-templates/src/workflow/gitlab.ts`.
- [x] T5403 Add optional `requiredChecks` on promoted `deploySource` in `packages/plan-schema/src/plan.ts`, regenerate `schemas/plan.schema.json`, and preserve it in `packages/agents/src/environments/source.ts`.
- [x] T5404 Add `CheckRun` and `GitHubClient.listCheckRuns` in `packages/connectors/github/src/github.ts` with unit tests.
- [x] T5405 Implement `packages/agents/src/promote/checks.ts` and integrate check-run gating + hash-bound audited override in `run.ts`, `site.ts`, `record.ts`, and `types.ts`.
- [x] T5406 Wire `--require-check` and `--override-check` in `packages/cli/src/commands/promote.ts` and `requireChecks` / `overrideCheck` in `packages/mcp-server/src/tools/environments.ts`.
- [x] T5407 Write unit tests across `iac-templates`, `plan-schema`, `connector-github`, `agents/promote`, `cli/promote`, and `mcp-server/environments` + `tool-list-size`.
- [x] T5408 Update `docs/guide/previews.md` with E2E preview URL consumption and test-gated promotion documentation.
- [x] T5409 Verify with Biome, Vitest across all touched packages, and monorepo `typecheck`.
