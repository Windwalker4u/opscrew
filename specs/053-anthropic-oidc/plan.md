# Implementation Plan: Keyless Model API Authentication in GitHub Actions (Feature 053)

**Issue:** `#79` | **Zero new dependencies** (`@anthropic-ai/sdk` `0.133.0`, `openai` `7.64.0`, `@google/genai` `3.6.1` are already installed).

## Architecture Overview

### 1. `@opscrew/core` — Shared GitHub Actions OIDC client, env hardening, and tool policy
- **`packages/core/src/oidc.ts`** (exported from `packages/core/src/index.ts`):
  - `ANTHROPIC_OIDC_AUDIENCE` (`https://api.anthropic.com`), `DEFAULT_OIDC_FETCH_TIMEOUT_MS`
  - `hasAnthropicOidcConfig(env)` (true only when both `ANTHROPIC_FEDERATION_RULE_ID` and `ANTHROPIC_ORGANIZATION_ID` are set, matching Claude Code), `resolveAnthropicOidcConfig(env)` -> `"disabled" | "incomplete" | "ready"`
  - `hasOpenAIOidcConfig(env)`, `resolveOpenAIOidcConfig(env)` -> `"disabled" | "incomplete" | "ready"` (requires `OPENAI_IDENTITY_PROVIDER_ID`, `OPENAI_SERVICE_ACCOUNT_ID`, and `OPENAI_WIF_AUDIENCE` with no default)
  - `requireSecureEndpointUrl(rawUrl, label)` -> enforces HTTPS (loopback HTTP allowed only for local tests) and rejects embedded userinfo
  - `fetchGitHubOidcToken(options)` -> fetches from `ACTIONS_ID_TOKEN_REQUEST_URL` via `fetchText` with timeout and `redirect: "manual"`, immediately registers `ACTIONS_ID_TOKEN_REQUEST_TOKEN` and returned JWT via `onSecret`, validates `{ value }` with Zod (identity scoping is enforced by the vendor's federation rule or service-account mapping, not unverified client-side JWT claim checks)
- **`packages/core/src/env.ts`**:
  - Add `ACTIONS_ID_TOKEN_REQUEST_URL` and `GOOGLE_GHA_CREDS_PATH` to `CREDENTIAL_PARTS`.
  - Keep `ANTHROPIC_IDENTITY_TOKEN_FILE` in `MODEL_CREDENTIALS` so the Claude Agent SDK subprocess receives it while `sanitizeBashToolEnv` strips it from child shell tools.
- **`packages/core/src/policy.ts` & `packages/core/src/agent-tools.ts`**:
  - Deny reading/writing/editing/globbing/grepping `ANTHROPIC_IDENTITY_TOKEN_FILE` and `opscrew-anthropic-oidc-*` files in `agent-tools` and `isSecretPath`, and strip `ANTHROPIC_IDENTITY_TOKEN_FILE` + Anthropic federation IDs from `Bash` tool subprocesses.

### 2. `@opscrew/runtime-claude` — Claude Code native federation (`ANTHROPIC_IDENTITY_TOKEN_FILE`)
- **Decision (Constitution IV compliant):** Rather than minting a fixed `ANTHROPIC_AUTH_TOKEN` once per phase (which Anthropic caps at twice the ~5-minute GitHub JWT lifetime and would expire ~10 minutes into long `adapt` or approval-waiting phases), OpsCrew uses Claude Code's native federation:
  - Leaves `ANTHROPIC_AUTH_TOKEN` and `ANTHROPIC_API_KEY` unset and passes `ANTHROPIC_FEDERATION_RULE_ID`, `ANTHROPIC_ORGANIZATION_ID`, and optional `ANTHROPIC_SERVICE_ACCOUNT_ID` / `ANTHROPIC_WORKSPACE_ID` through.
  - Writes a fresh GitHub OIDC JWT (audience `https://api.anthropic.com`) atomically with `0600` permissions to a unique file under `$RUNNER_TEMP` (never inside `projectRoot`), passed via `ANTHROPIC_IDENTITY_TOKEN_FILE`.
  - Refreshes the file every 2 minutes while the phase runs so Claude Code can mint and renew its own short-lived Anthropic access tokens indefinitely, and deletes the file in `finally` when the phase ends, aborts, or fails.
  - Consistent with Constitution IV: a short-lived, single-use, audience-bound runtime credential on an ephemeral runner outside the repo, never a generated file or committed to history, and denied to all agent tools.
- **`packages/runtime-claude/src/oidc.ts`**: `startAnthropicOidcTokenFile(...)`.
- **`packages/runtime-claude/src/runtime.ts`**: wires `startAnthropicOidcTokenFile`, cleans up in `finally`, and denies any tool call targeting the active token file path in `#decide`.

### 3. `@opscrew/runtime-openai` — Native `openai` SDK Workload Identity Federation
- **`packages/runtime-openai/src/oidc.ts`**:
  - `createOpenAIOidcClientOptions(...)`: builds `openai/auth` `WorkloadIdentity` using `fetchGitHubOidcToken` as `SubjectTokenProvider` (`tokenType: "jwt"`), and `wrapOpenAIOidcFetch` (preserving `Request` method/headers/body and enforcing a timeout on the token endpoint) to intercept `https://auth.openai.com/oauth/token` responses and register `access_token` via `onSecret`.
- **`packages/runtime-openai/src/runtime.ts`**:
  - Refuses OpenAI OIDC federation unless `OPENAI_BASE_URL` is unset or `https://api.openai.com` so federated tokens are never sent to a third-party gateway.
  - Constructs `new OpenAI({ apiKey: null, workloadIdentity, fetch: wrappedFetch, maxRetries: 2 })` when OIDC mode is active, leaving the API-key path unchanged.
  - Formats `OAuthError` / `SubjectTokenProviderError` / auth rejections cleanly.

### 4. CLI & `opscrew init` wiring
- **`packages/cli/src/deps.ts`**:
  - Selects Claude for OIDC only when both `ANTHROPIC_FEDERATION_RULE_ID` and `ANTHROPIC_ORGANIZATION_ID` are set; selects OpenAI when OpenAI WIF variables are set.
  - Passes `fetch` and `onSecret` into `ClaudeAgentRuntime` and `OpenAIAgentRuntime`.
- **`packages/agents/src/init/checks.ts`**:
  - Recognizes complete Anthropic & OpenAI OIDC configs in `checkModel`, surfacing incomplete OIDC configs as warnings with actionable fix hints.

### 5. Documentation & Verification
- **`docs/guide/ai-models.md`**: Documents keyless GitHub Actions OIDC for Anthropic, OpenAI, and federated cloud identities (Bedrock, Vertex AI, Foundry).
- **Tests (all fake-based, zero live network calls):**
  - `packages/core/src/oidc.test.ts`, `env.test.ts`, `agent-tools.test.ts`
  - `packages/runtime-claude/src/oidc.test.ts` (including a fake-clock test spanning >10 minutes with multiple 2-minute refreshes, `0600` outside checkout, cleanup on failure, and agent-tool read denial)
  - `packages/runtime-openai/src/oidc.test.ts` (including `OPENAI_WIF_AUDIENCE` requirement, `OPENAI_BASE_URL` gateway refusal, `Request` preservation in `wrapOpenAIOidcFetch`, and redaction)
  - `packages/cli/src/deps.test.ts`, `packages/agents/src/init/init.test.ts`, `packages/cli/src/shared-prose.test.ts`.
