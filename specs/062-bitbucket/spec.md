# Feature Specification: Bitbucket Git Platform Adapter (062)

**Feature Branch:** `feat/062-bitbucket-git-platform`  
**Issue:** [#125](https://github.com/opscrew-hub/opscrew/issues/125)  
**Status:** Draft (Wave 1: Bitbucket Cloud)  
**Input:** `specs/roadmap.md` (`062`), Issue `#125`, and `specs/062-bitbucket/research.md`.

## Summary

Adds **Bitbucket Cloud** (`bitbucket.org`) as a first-class git hosting and CI/CD platform behind OpsCrew's ADR 0039 `GitPlatformDefinition` / `GitPlatformClient` contract (`@opscrew/git-bitbucket`), alongside GitHub, GitLab, Forgejo, Gitea, and Azure DevOps. Bitbucket Data Center is documented as out-of-scope for v1 because it has no native Pipelines engine (research R6).

## User Scenarios & Testing

### US1 — Remote detection & credential verification (`opscrew init`)
A user with an `origin` remote on `bitbucket.org` (`https://bitbucket.org/{workspace}/{repo}.git` or `git@bitbucket.org:{workspace}/{repo}.git`, including `https://x-token-auth@bitbucket.org/...`) runs `opscrew init`. OpsCrew detects Bitbucket Cloud, checks `BITBUCKET_TOKEN` (Bearer auth for `ATCTT…` repository/workspace access tokens; Basic auth with `BITBUCKET_EMAIL` for Atlassian user API tokens), and reports the signed-in identity or repo access with exact minimum scopes.

### US2 — Deployment environments, secured variables, and change requests (`opscrew provision`)
During `opscrew provision`, OpsCrew:
1. Gates secret writes behind the existing `github-secrets` approval listing only secret names.
2. Ensures the target Bitbucket deployment environment (`production`, `staging`, or `<app>-<env>`) exists via `GET/POST /2.0/repositories/{workspace}/{repo}/environments`.
3. Stores every deploy secret as a **secured** deployment variable (`secured: true`, never readable back via UI/API) — including `OPSCREW_REGISTRY_USER` / `OPSCREW_REGISTRY_TOKEN` when targeting an external registry (`ghcr`, `docker-hub`, `acr`), or using built-in `BITBUCKET_PACKAGES_USERNAME` / `BITBUCKET_PACKAGES_TOKEN` when targeting `bitbucket-packages` (`crg.apkg.io`).
4. Renders `bitbucket-pipelines.yml` (with hardened shell guards on every input, Docker build/push, SSH deploy, and optional `runs-on: ['self.hosted', 'linux', ...]` matching an existing self-hosted runner).
5. Pushes the setup branch and opens/updates a Bitbucket pull request behind `git-push` and `pull-request` approvals.

### US3 — Existing self-hosted runners & PR previews
When a plan configures Bitbucket self-hosted runner labels (`runs-on`), the generated `bitbucket-pipelines.yml` routes steps to `['self.hosted', 'linux', ...labels]` (consuming 0 cloud build minutes). When pull-request previews are enabled, the `pull-requests:` pipeline uses only a preview-scoped SSH key with ADR 0026's standing approval enforced on the preview server, keeping production secrets isolated in production deployment environments.

## Functional Requirements

- **FR-6201 (Remote parser):** Parse `bitbucket.org` HTTPS, SSH (`git@bitbucket.org:`), `ssh://git@bitbucket.org/`, and `x-token-auth@bitbucket.org` remotes into `{ host: "bitbucket.org", owner: workspace, repo: repoSlug, fullPath: "${workspace}/${repoSlug}" }`.
- **FR-6202 (Auth & redaction):** Support Bearer auth for `ATCTT…` access tokens (default when `BITBUCKET_EMAIL` is unset) and Basic auth (`email:token`) for Atlassian user API tokens when `BITBUCKET_EMAIL` is set and the token is not `ATCTT…`. Never use legacy App Passwords. Register tokens and every secret value with `redactor` immediately.
- **FR-6203 (Contract conformance):** Implement `GitPlatformDefinition` and `GitPlatformClient` (`@opscrew/git-bitbucket`) passing `@opscrew/git-platforms` conformance & validation tests with zero changes to `@opscrew/contracts`.
- **FR-6204 (Environments & secured variables):** Map `ensureEnvironment`, `deleteEnvironment`, `setSecret`, `secretExists`, `deleteSecret` to Bitbucket Cloud REST API 2.0 `/environments`, `/deployments_config/environments/{uuid}/variables`, and `/pipelines_config/variables/` with `secured: true` on every secret.
- **FR-6205 (Pipelines & runners):** Support `triggerPipeline`, `listPipelineRuns`, `getPipelineRun`, `retryPipelineRun`, `listRunners`, `createRunnerToken`, and `deleteRunner` against Bitbucket Cloud REST API 2.0.
- **FR-6206 (Pipeline renderer):** Render `bitbucket-pipelines.yml` with branch deploy, custom rollback/operate triggers, hardened shell value validation, registry login (`bitbucket-packages` via `crg.apkg.io`, or `ghcr`/`docker-hub`/`acr`), optional OIDC (`oidc: true`), optional `runs-on` self-hosted runner labels, and optional PR previews.
- **FR-6207 (Documentation & live-check runbook):** Document Bitbucket Cloud setup, access token scopes, Bitbucket Packages vs. external registries, self-hosted runners, OIDC, and Data Center limitations in `docs/guide/bitbucket.md`.

## Success Criteria

- **SC-6201:** `@opscrew/git-bitbucket` passes unit tests (remote parsing, Bearer vs. Basic auth, PRs, environments, secured variables, pipelines, runners, error redaction) and `@opscrew/git-platforms` conformance tests.
- **SC-6202:** Rendered `bitbucket-pipelines.yml` passes shell syntax/guard tests and contains zero plaintext secrets.
- **SC-6203:** All verification checks (`biome`, `tsc --noEmit`, Vitest, CLI build) pass cleanly with zero regressions.
