# Implementation Plan: Bitbucket Git Platform Adapter (062)

**Branch:** `feat/062-bitbucket-git-platform`  
**Spec:** [spec.md](spec.md) | **Research:** [research.md](research.md) | **Issue:** [#125](https://github.com/opscrew-hub/opscrew/issues/125)

## Summary

Implement `@opscrew/git-bitbucket` behind ADR 0039's existing `GitPlatformDefinition` / `GitPlatformClient` contract (zero changes to `@opscrew/contracts`), plus a Bitbucket Pipelines YAML renderer (`packages/iac-templates/src/workflow/bitbucket.ts`) and user guide (`docs/guide/bitbucket.md`).

Delivered in two clean waves so shared-file wiring respects `AGENTS.md`:
- **Wave 1 (unblocked, zero shared-file edits):** `specs/062-bitbucket/` (`research.md`, `spec.md`, `plan.md`, `tasks.md`) + `packages/git-platforms/bitbucket/` (remote parser, Bitbucket Cloud REST API 2.0 client, definition, comprehensive unit tests against `fakeFetch`).
- **Wave 2 (additive shared wiring after lead confirmation on #125):** `@opscrew/core` token rule (`bitbucket-token`), `@opscrew/plan-schema` (`cicd.provider: "bitbucket-pipelines"`, `cicd.registry: "bitbucket-packages"` + existing `ghcr`/`docker-hub`/`acr`, `workflowPath: "bitbucket-pipelines.yml"`), `@opscrew/git-platforms` registry registration + conformance tests, `@opscrew/iac-templates` `bitbucket-pipelines.yml` renderer, `@opscrew/agents` wiring, and `docs/guide/bitbucket.md`.

## Decisions

- **D1. Bitbucket Cloud first; Data Center deferred.** Bitbucket Data Center has no native Pipelines (research R6); v1 targets `bitbucket.org` and documents the Data Center hybrid/external-CI path.
- **D2. Modern tokens only (no App Passwords).** Repository/Workspace Access Tokens (`ATCTT…`) use Bearer auth; Atlassian User API Tokens use Basic auth when `BITBUCKET_EMAIL` is set. Legacy App Passwords are never recommended.
- **D3. Secured variables everywhere.** Every `setSecret` call sets `secured: true`, using `/deployments_config/environments/{uuid}/variables` when `options.environment` is provided and `/pipelines_config/variables/` when repository-scoped (e.g., `OPSCREW_RECOVERY_KEY` in Actions-style runs).
- **D4. Environment type mapping.** Map environment names containing `prod` -> `"Production"`, `stag` -> `"Staging"`, all others -> `"Test"` when creating Bitbucket deployment environments.
- **D5. Registry support.** Support native Bitbucket Packages (`crg.apkg.io/{workspace}/{image}`, built-in short-lived pipeline credentials) on Standard/Premium workspaces AND external registries (`ghcr`, `docker-hub`, `acr`) via `OPSCREW_REGISTRY_USER` + `OPSCREW_REGISTRY_TOKEN` (reusing 059's `registryLoginSecrets`).
- **D6. Zero contract changes.** All methods map cleanly onto existing `GitPlatformClient` in `@opscrew/contracts`.
