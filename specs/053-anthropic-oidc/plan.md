# Implementation Plan: Keyless Model API Authentication in GitHub Actions (Feature 053)

**Issue:** `#79` | **Zero new dependencies** (`@anthropic-ai/sdk` `0.133.0`, `openai` `7.64.0`, `@google/genai` `3.6.1` are already installed).

## Architecture Overview

### 1. `@opscrew/core` — Shared GitHub Actions OIDC client, claim verifier, and env hardening
- **`packages/core/src/oidc.ts`** (exported from `packages/core/src/index.ts`):
  - `GITHUB_OIDC_ISSUER`, `DEFAULT_ANTHROPIC_OIDC_AUDIENCE`, `DEFAULT_OPENAI_OIDC_AUDIENCE`
  - `hasAnthropicOidcConfig(env)`, `resolveAnthropicOidcConfig(env)` -> `"disabled" | "incomplete" | "ready"`
  - `hasOpenAIOidcConfig(env)`, `resolveOpenAIOidcConfig(env)` -> `"disabled" | "incomplete" | "ready"`
  - `requireSecureEndpointUrl(rawUrl, label)` -> enforces HTTPS (loopback HTTP allowed only for local tests) and rejects embedded userinfo
  - `resolveExpectedGitHubOidcScope(env)` -> resolves required `repository` + scope (`environment` / `ref` / `workflowRef`), failing closed if repository or scope is missing
  - `verifyGitHubOidcJwt(token, expected)` -> Zod-validated base64url JWT payload verification (issuer, audience, expiry/nbf, repository + subject, environment / ref / workflow_ref) with no raw token in error messages
  - `fetchGitHubOidcToken(options)` -> fetches from `ACTIONS_ID_TOKEN_REQUEST_URL` with `redirect: "manual"`, immediately registers `ACTIONS_ID_TOKEN_REQUEST_TOKEN` and returned JWT via `onSecret`, validates fail-closed via `verifyGitHubOidcJwt`
- **`packages/core/src/env.ts`**:
  - Add `ACTIONS_ID_TOKEN_REQUEST_URL` to `CREDENTIAL_PARTS` so agent subprocesses never see the OIDC request URL (`ACTIONS_ID_TOKEN_REQUEST_TOKEN` is already stripped by `_TOKEN`).

### 2. `@opscrew/runtime-claude` — Direct Anthropic OIDC exchange
- **`packages/runtime-claude/src/oidc.ts`**:
  - `exchangeAnthropicOidcToken(...)`: acquires & validates GitHub OIDC JWT via `fetchGitHubOidcToken`, enforces HTTPS on `ANTHROPIC_BASE_URL` (default `https://api.anthropic.com`) and 16 KiB assertion cap, sends RFC 7523 `jwt-bearer` POST to `/v1/oauth/token` with `anthropic-beta: oauth-2025-04-20,oidc-federation-2026-04-01` and `redirect: "manual"`, validates JSON response (`access_token`, `Bearer`, `expires_in`), immediately registers `access_token` with `onSecret`, redacts any error body, returns `{ accessToken, expiresAt }`.
- **`packages/runtime-claude/src/runtime.ts`**:
  - Add optional `fetch?: FetchLike`, `onSecret?: (value: string, label?: string) => void`, `now?: () => Date` to `ClaudeAgentRuntimeOptions`.
  - Update `isConfigured()` to check static creds / cloud routing flags first, then Anthropic OIDC config + expected GitHub OIDC scope.
  - Update `PhaseRun.run()` to perform the Anthropic OIDC exchange when OIDC mode is active and inject `ANTHROPIC_AUTH_TOKEN: accessToken` into the sanitized agent env passed to `query()`.

### 3. `@opscrew/runtime-openai` — Native `openai` SDK Workload Identity Federation
- **`packages/runtime-openai/src/oidc.ts`**:
  - `createOpenAIOidcClientOptions(...)`: builds `openai/auth` `WorkloadIdentity` using `fetchGitHubOidcToken` as `SubjectTokenProvider` (`tokenType: "jwt"`), and wraps `fetch` to intercept `https://auth.openai.com/oauth/token` responses and register `access_token` via `onSecret` before `WorkloadIdentityAuth` caches/refreshes it.
- **`packages/runtime-openai/src/runtime.ts`**:
  - Add optional `onSecret?: (value: string, label?: string) => void` and `now?: () => Date` to `OpenAIAgentRuntimeOptions`.
  - Update `isConfigured()` to check `OPENAI_API_KEY` first, then OpenAI OIDC config + expected GitHub OIDC scope.
  - Update `#resolveTransport()` to construct `new OpenAI({ apiKey: null, workloadIdentity, organization, project, baseURL, fetch: wrappedFetch, maxRetries: 2 })` when OIDC mode is active.
  - Update `#formatApiError()` to handle `OAuthError` / `SubjectTokenProviderError` / auth rejections cleanly without blaming `OPENAI_API_KEY` when using OIDC.

### 4. CLI & `opscrew init` wiring
- **`packages/cli/src/deps.ts`**:
  - Detect Anthropic & OpenAI OIDC configs in `claudeConfigured` / `openaiConfigured`.
  - Pass `fetch: deps.fetch` and `onSecret: (value, label) => ctx.redactor.addLiteral(value, label)` into `ClaudeAgentRuntime` and `OpenAIAgentRuntime`.
  - Update `MODEL_SETUP_HINT`.
- **`packages/agents/src/init/checks.ts`**:
  - Recognize Anthropic & OpenAI OIDC configs in `checkModel`, surfacing incomplete/unscoped OIDC configs as clear warnings with actionable fix hints.

### 5. Documentation & Verification
- **`docs/guide/ai-models.md`**: Add "Keyless authentication in GitHub Actions (OIDC)" section covering Anthropic WIF, OpenAI WIF, and federated cloud identities (Bedrock, Vertex AI for Claude/Gemini, Foundry).
- **Tests (all fake-based, zero live network calls):**
  - `packages/core/src/oidc.test.ts` (JWT parsing, issuer/audience/expiry/repo/immutable-sub/environment/ref/workflowRef matching, HTTPS & redirect enforcement, redaction callbacks, partial configs).
  - `packages/core/src/env.test.ts` (verify `ACTIONS_ID_TOKEN_REQUEST_URL`/`TOKEN` stripping and Bedrock/Vertex/Foundry federated credential forwarding).
  - `packages/runtime-claude/src/oidc.test.ts` (full exchange, beta headers, 401 hints, token redaction, subprocess isolation, mismatched-identity fail-closed, static-key precedence).
  - `packages/runtime-openai/src/oidc.test.ts` (full `openai` SDK `WorkloadIdentityAuth` exchange through injected `fetch`, `apiKey: null` isolation, token redaction for both JWT and access token, `OAuthError` handling, mismatched-identity fail-closed, static-key precedence).
  - `packages/runtime-gemini/src/runtime.test.ts` (verify Vertex AI ADC credential forwarding with `GOOGLE_APPLICATION_CREDENTIALS`).
  - `packages/cli/src/deps.test.ts` & `packages/agents/src/init/init.test.ts` (runtime selection, `onSecret` wiring, `init` model check for OIDC and partial configs).
  - `packages/cli/src/shared-prose.test.ts` (docs check).
