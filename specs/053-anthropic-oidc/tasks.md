# Tasks: Keyless Model API Authentication in GitHub Actions (Feature 053)

- [x] **T5301** Research Anthropic WIF, OpenAI WIF, installed SDK credential support (`@anthropic-ai/sdk` `0.133.0`, `openai` `7.64.0`, `@google/genai` `3.6.1`), and federated cloud identity forwarding (Bedrock, Vertex AI, Foundry) in `specs/053-anthropic-oidc/research.md`.
- [x] **T5302** Write `spec.md`, `plan.md`, and `tasks.md` under `specs/053-anthropic-oidc/`.
- [x] **T5303** Implement `@opscrew/core` GitHub Actions OIDC token fetcher, fail-closed JWT claim validator, and provider OIDC config resolvers (`packages/core/src/oidc.ts` + `oidc.test.ts`), and harden `sanitizeAgentEnv` (`packages/core/src/env.ts` + `env.test.ts`) for `ACTIONS_ID_TOKEN_REQUEST_URL` and cloud federated variables.
- [x] **T5304** Implement Anthropic OIDC token exchange in `@opscrew/runtime-claude` (`packages/runtime-claude/src/oidc.ts`, `runtime.ts`, `oidc.test.ts`).
- [x] **T5305** Implement OpenAI Workload Identity Federation in `@opscrew/runtime-openai` using `openai` `7.64.0` native `workloadIdentity` (`packages/runtime-openai/src/oidc.ts`, `runtime.ts`, `oidc.test.ts`) and verify Gemini Vertex AI ADC forwarding in `packages/runtime-gemini/src/runtime.test.ts`.
- [x] **T5306** Wire runtime selection, `fetch`/`onSecret` redaction hooks, and model checks in `packages/cli/src/deps.ts`, `packages/agents/src/init/checks.ts`, and tests.
- [x] **T5307** Document keyless GitHub Actions OIDC (Anthropic, OpenAI, Bedrock, Vertex AI, Foundry) in `docs/guide/ai-models.md` and run `shared-prose.test.ts`.
- [x] **T5308** Run Biome (`format` + `lint`), all affected Vitest test suites, full monorepo `typecheck`, and `opscrew` build; commit, push, and open PR resolving `#79`.
