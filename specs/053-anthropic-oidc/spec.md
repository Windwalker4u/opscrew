# Specification: Keyless Model API Authentication in GitHub Actions (Feature 053)

**Status:** Draft -> Ready for Implementation | **Issue:** `#79`

## Problem Statement

When OpsCrew runs AI phases (`opscrew analyze`, `opscrew adapt`) inside a user's GitHub Actions workflow (Feature 041), storing a long-lived `ANTHROPIC_API_KEY` or `OPENAI_API_KEY` in repository secrets expands the blast radius of secret compromise and requires manual key rotation. Both Anthropic and OpenAI support direct Workload Identity Federation (WIF) from GitHub Actions OIDC tokens, and Amazon Bedrock, Google Cloud Vertex AI, and Microsoft Foundry support federated cloud identities from GitHub Actions.

## User Stories

### US-1: Keyless Anthropic (Claude) authentication via GitHub Actions OIDC
As a user running OpsCrew in GitHub Actions, I can configure `ANTHROPIC_ORGANIZATION_ID` and `ANTHROPIC_FEDERATION_RULE_ID` (and optional `ANTHROPIC_SERVICE_ACCOUNT_ID`, `ANTHROPIC_WORKSPACE_ID`, `ANTHROPIC_OIDC_AUDIENCE`) with `permissions: { id-token: write }` instead of storing `ANTHROPIC_API_KEY`, so OpsCrew exchanges a short-lived GitHub OIDC token for a short-lived Anthropic bearer token.

### US-2: Keyless OpenAI authentication via GitHub Actions OIDC
As a user running OpsCrew in GitHub Actions, I can configure `OPENAI_IDENTITY_PROVIDER_ID` and `OPENAI_SERVICE_ACCOUNT_ID` (and optional `OPENAI_OIDC_AUDIENCE`, `OPENAI_OIDC_CLIENT_ID`) with `permissions: { id-token: write }` instead of storing `OPENAI_API_KEY`, so OpsCrew authenticates via OpenAI's Workload Identity Federation (`openai` SDK `workloadIdentity`) with automatic short-lived token refresh.

### US-3: Fail-closed identity verification and full redaction
As a security-conscious operator, I want OpsCrew to verify the GitHub OIDC JWT's issuer, audience, expiry, repository, and environment or workflow/ref **before** exchanging it, fail closed on any mismatch or incomplete configuration, strip GitHub OIDC variables from agent subprocesses, and redact both the GitHub OIDC JWT and the minted provider access token from all logs, errors, prompts, tool outputs, and audit records.

### US-4: Existing static keys and cloud federated identities remain supported
As a user with an existing `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`, or cloud-federated Bedrock / Vertex AI / Foundry setup, my existing configuration continues working unchanged, and `docs/guide/ai-models.md` clearly documents both direct OIDC exchanges and cloud-federated GitHub Actions setups.

## Functional Requirements

- **FR-5301 (Opt-in Anthropic OIDC):** Activate Anthropic OIDC only when Anthropic OIDC federation variables are set and static `ANTHROPIC_API_KEY`/`ANTHROPIC_AUTH_TOKEN` and Bedrock/Vertex/Foundry flags are not set. Keep static keys working as a separate choice.
- **FR-5302 (Opt-in OpenAI OIDC):** Activate OpenAI OIDC only when OpenAI WIF variables are set and static `OPENAI_API_KEY` is not set. Use `openai` SDK's native `workloadIdentity` with `apiKey: null` so returned token expiries and refreshes are honoured.
- **FR-5303 (Fail-closed partial config):** If some OIDC variables for a provider are set without the required companion variables (or without `ACTIONS_ID_TOKEN_REQUEST_URL` / `ACTIONS_ID_TOKEN_REQUEST_TOKEN`), report a clear plain-English configuration error and never silently fall back or leak tokens.
- **FR-5304 (Fail-closed JWT claim checks):** Before sending a GitHub OIDC JWT to Anthropic or OpenAI, decode and validate:
  - HTTPS-only endpoints (loopback HTTP allowed for tests only) with `redirect: "manual"`;
  - `iss === "https://token.actions.githubusercontent.com"`;
  - `aud` contains the requested audience;
  - `exp` is in the future (and `nbf`, if present, is not in the future beyond 60 s skew);
  - `repository` matches expected repository (`OPSCREW_OIDC_REPOSITORY` or `GITHUB_REPOSITORY`, case-insensitive) and `sub` begins with that repository (supporting standard and immutable `owner@id/repo@id` subjects);
  - at least one scope constraint (`OPSCREW_OIDC_ENVIRONMENT`, `OPSCREW_OIDC_REF`, `OPSCREW_OIDC_WORKFLOW_REF`, or fallback `GITHUB_REF` / `GITHUB_WORKFLOW_REF`) is present and matches the JWT's `environment` (and `:environment:<env>` in `sub`), `ref`, or `job_workflow_ref`/`workflow_ref`.
- **FR-5305 (Complete redaction & subprocess isolation):** Register `ACTIONS_ID_TOKEN_REQUEST_TOKEN`, the GitHub OIDC JWT, and the exchanged access token with `Redactor` (`addLiteral`) as soon as they are seen. Strip `ACTIONS_ID_TOKEN_REQUEST_URL` and `ACTIONS_ID_TOKEN_REQUEST_TOKEN` from `sanitizeAgentEnv`.
- **FR-5306 (Runtime selection & `opscrew init`):** `createPhaseDeps` selects Claude or OpenAI when their OIDC variables are present; `opscrew init` recognizes OIDC credentials and surfaces incomplete/misconfigured OIDC states cleanly.
- **FR-5307 (Cloud federated identity verification & docs):** Verify credential forwarding through `sanitizeAgentEnv` and runtimes for AWS Bedrock (`CLAUDE_CODE_USE_BEDROCK=1`), Google Vertex AI (`CLAUDE_CODE_USE_VERTEX=1` and `GOOGLE_GENAI_USE_VERTEXAI=true`), and Microsoft Foundry (`CLAUDE_CODE_USE_FOUNDRY=1`), and document all keyless GitHub Actions setups in `docs/guide/ai-models.md`.

## Non-Goals

- Live calls against Anthropic, OpenAI, AWS, GCP, or Azure APIs in automated tests (all tests use injected fakes).
- Hosted dashboard / control-plane federation orchestration (tracked separately by the dashboard).
- Changes to `plan.yaml`, `packages/contracts`, or approval gates.
