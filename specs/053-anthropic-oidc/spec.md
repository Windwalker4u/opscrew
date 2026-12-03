# Specification: Keyless Model API Authentication in GitHub Actions (Feature 053)

**Status:** Ready for Implementation | **Issue:** `#79`

## Problem Statement

When OpsCrew runs AI phases (`opscrew analyze`, `opscrew adapt`) inside a user's GitHub Actions workflow (Feature 041), storing a long-lived `ANTHROPIC_API_KEY` or `OPENAI_API_KEY` in repository secrets expands the blast radius of secret compromise and requires manual key rotation. Both Anthropic (via Claude Code's native federation) and OpenAI support Workload Identity Federation (WIF) from GitHub Actions OIDC tokens, and Amazon Bedrock, Google Cloud Vertex AI, and Microsoft Foundry support federated cloud identities from GitHub Actions.

## User Stories

### US-1: Keyless Anthropic (Claude) authentication via GitHub Actions OIDC
As a user running OpsCrew in GitHub Actions, I can configure `ANTHROPIC_ORGANIZATION_ID` and `ANTHROPIC_FEDERATION_RULE_ID` (and optional `ANTHROPIC_SERVICE_ACCOUNT_ID`, `ANTHROPIC_WORKSPACE_ID`) with `permissions: { id-token: write }` instead of storing `ANTHROPIC_API_KEY`, so OpsCrew supplies a refreshed GitHub OIDC identity token file to Claude Code's native federation without expiring mid-phase.

### US-2: Keyless OpenAI authentication via GitHub Actions OIDC
As a user running OpsCrew in GitHub Actions, I can configure `OPENAI_IDENTITY_PROVIDER_ID`, `OPENAI_SERVICE_ACCOUNT_ID`, and `OPENAI_WIF_AUDIENCE` with `permissions: { id-token: write }` instead of storing `OPENAI_API_KEY`, so OpsCrew authenticates via OpenAI's Workload Identity Federation (`openai` SDK `workloadIdentity`) with automatic short-lived token refresh.

### US-3: Complete redaction, subprocess isolation, and gateway protection
As a security-conscious operator, I want OpsCrew to strip GitHub OIDC variables from agent subprocesses, deny agent tools from reading `ANTHROPIC_IDENTITY_TOKEN_FILE`, delete the temporary token file on phase exit or failure, refuse sending federated OpenAI tokens to third-party `OPENAI_BASE_URL` gateways, and redact both the GitHub OIDC JWT and any minted provider access token from all logs, errors, prompts, tool outputs, and audit records.

### US-4: Existing static keys and cloud federated identities remain supported
As a user with an existing `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`, or cloud-federated Bedrock / Vertex AI / Foundry setup, my existing configuration continues working unchanged, and `docs/guide/ai-models.md` clearly documents both direct OIDC federation and cloud-federated GitHub Actions setups.

## Functional Requirements

- **FR-5301 (Opt-in Anthropic OIDC via Claude Code native federation):** Select Anthropic OIDC only when both `ANTHROPIC_FEDERATION_RULE_ID` and `ANTHROPIC_ORGANIZATION_ID` are set and static `ANTHROPIC_API_KEY`/`ANTHROPIC_AUTH_TOKEN` and Bedrock/Vertex/Foundry flags are not set. Write a fresh GitHub OIDC JWT (fixed audience `https://api.anthropic.com`) to a `0600` file in `$RUNNER_TEMP` (never inside the checkout), refresh it every 2 minutes while the phase runs, pass `ANTHROPIC_IDENTITY_TOKEN_FILE` with `ANTHROPIC_AUTH_TOKEN` unset, and delete the file on exit or failure.
- **FR-5302 (Opt-in OpenAI OIDC):** Activate OpenAI OIDC only when OpenAI WIF variables (`OPENAI_IDENTITY_PROVIDER_ID`, `OPENAI_SERVICE_ACCOUNT_ID`, `OPENAI_WIF_AUDIENCE`) are set and static `OPENAI_API_KEY` is not set. Use `openai` SDK's native `workloadIdentity` with `apiKey: null`, and refuse federation unless `OPENAI_BASE_URL` is unset or `https://api.openai.com`.
- **FR-5303 (Fail-closed partial config):** If required OIDC variables or `ACTIONS_ID_TOKEN_REQUEST_URL` / `ACTIONS_ID_TOKEN_REQUEST_TOKEN` are missing, report a clear plain-English configuration error and never silently fall back or leak tokens.
- **FR-5304 (Safe OIDC fetch):** Enforce HTTPS-only endpoints (loopback HTTP allowed for local tests only), `redirect: "manual"`, timeouts via core's `http.ts`, and Zod validation of `{ value }`. Scope enforcement is configured on the Anthropic federation rule or OpenAI service-account mapping.
- **FR-5305 (Complete redaction & isolation):** Register `ACTIONS_ID_TOKEN_REQUEST_TOKEN`, each GitHub OIDC JWT, and any exchanged access token with `Redactor` (`addLiteral`) as soon as they are seen. Strip `ACTIONS_ID_TOKEN_REQUEST_URL` and `ACTIONS_ID_TOKEN_REQUEST_TOKEN` from `sanitizeAgentEnv`, and deny agent tools from reading `ANTHROPIC_IDENTITY_TOKEN_FILE`.
- **FR-5306 (Runtime selection & `opscrew init`):** `createPhaseDeps` selects Claude only when both Anthropic federation IDs are present (never on a stray `ANTHROPIC_ORGANIZATION_ID`) and selects OpenAI when OpenAI WIF variables are present; `opscrew init` recognizes OIDC credentials and surfaces incomplete OIDC states cleanly.
- **FR-5307 (Cloud federated identity verification & docs):** Verify credential forwarding through `sanitizeAgentEnv` for AWS Bedrock, Google Vertex AI, and Microsoft Foundry, and document all keyless GitHub Actions setups in `docs/guide/ai-models.md`.

## Non-Goals

- Live calls against Anthropic, OpenAI, AWS, GCP, or Azure APIs in automated tests (all tests use injected fakes).
- Hosted dashboard / control-plane federation orchestration (tracked separately by the dashboard).
- Changes to `plan.yaml`, `packages/contracts`, or approval gates.
