# Tasks: Bitbucket Git Platform Adapter (Feature 062)

- [x] **T6201** Research Bitbucket Cloud REST API 2.0 (tokens, variables, deployment environments, deploy keys, pipelines, self-hosted runners, OIDC, Bitbucket Packages) and Bitbucket Data Center CI/lifecycle in `specs/062-bitbucket/research.md`.
- [x] **T6202** Write `spec.md`, `plan.md`, and `tasks.md` under `specs/062-bitbucket/` and post the shared-file proposal on Issue `#125`.
- [x] **T6203** Build `@opscrew/git-bitbucket` (`packages/git-platforms/bitbucket/`): remote parser, Bitbucket Cloud REST API 2.0 client (Bearer + Basic auth, PRs, environments, secured deployment & repository variables, deploy keys, pipelines, self-hosted runners, redaction), platform definition, and unit tests.
- [x] **T6204** Wire shared additions (additive per #125): `bitbucket-token` in `@opscrew/core`, `bitbucket-pipelines` & `bitbucket-packages` in `@opscrew/plan-schema`, registry registration + conformance tests in `@opscrew/git-platforms`.
- [x] **T6205** Render `bitbucket-pipelines.yml` (branch deploy, rollback/custom triggers, shell guards, Bitbucket Packages + external registries, OIDC, self-hosted `runs-on` labels, PR previews) in `@opscrew/iac-templates` and wire `provision`/`agents`.
- [x] **T6206** Write `docs/guide/bitbucket.md`, run Biome, `tsc`, Vitest, and CLI build; push and open PR referencing `#125`.
