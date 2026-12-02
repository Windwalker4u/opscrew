# Research: Keyless Model API Authentication in GitHub Actions (Feature 053)

**Date:** 2026-12-02 | **Issue:** `#79` | **Scope:** Official-source research and installed-SDK verification for keyless GitHub Actions OIDC authentication across Anthropic (Claude), OpenAI, Amazon Bedrock, Google Cloud Vertex AI (Claude and Gemini), and Microsoft Foundry.
**Honesty rule:** Every protocol detail is verified against official vendor documentation and/or the exact SDK packages installed in this repository (`@anthropic-ai/sdk` `0.133.0`, `@anthropic-ai/claude-agent-sdk` `0.3.296`, `openai` `7.64.0`, `@google/genai` `3.6.1`). Anything not directly confirmed in an official source is marked **unverified**.

---

## R1. GitHub Actions OIDC Token Endpoint & Claims

### How a GitHub Actions job mints an OIDC JWT
When a workflow or job declares:
```yaml
permissions:
  id-token: write
  contents: read
```
GitHub injects two environment variables into the job:
- `ACTIONS_ID_TOKEN_REQUEST_URL` — HTTPS endpoint for requesting a signed OIDC JWT for the current job;
- `ACTIONS_ID_TOKEN_REQUEST_TOKEN` — bearer token authenticating the job to that endpoint.

A client requests a token scoped to an audience (`aud`) with:
```http
GET <ACTIONS_ID_TOKEN_REQUEST_URL>&audience=<url-encoded-audience>
Authorization: Bearer <ACTIONS_ID_TOKEN_REQUEST_TOKEN>
Accept: application/json; api-version=2.0
```
GitHub responds with `200 OK` JSON `{ "value": "<jwt>" }`.

### Standard claims for fail-closed scoping
- `iss`: `"https://token.actions.githubusercontent.com"`
- `aud`: requested audience string (or array containing it)
- `sub`: repository + scope claim, e.g.:
  - Environment-scoped: `repo:<owner>/<repo>:environment:<env>`
  - Ref-scoped: `repo:<owner>/<repo>:ref:refs/heads/<branch>`
  - Immutable IDs (repos created on/after 2026-07-15): `repo:<owner>@<owner_id>/<repo>@<repo_id>:environment:<env>` or `...:ref:...`
- `repository`: `<owner>/<repo>`
- `environment`: GitHub Environment name (present when the job targets an environment)
- `ref`: Git ref (e.g. `refs/heads/main`)
- `job_workflow_ref`: `<owner>/<repo>/<workflow-path>@<ref>` (exact reusable/calling workflow ref)
- `exp` / `nbf`: Unix timestamps (seconds)

### Security invariants for OpsCrew
1. Require `https:` for `ACTIONS_ID_TOKEN_REQUEST_URL` (allow `http:` only on loopback `localhost`/`127.0.0.1`/`::1` for local tests) and disable redirects (`redirect: "manual"`) so bearer tokens cannot be redirected off-origin.
2. Register `ACTIONS_ID_TOKEN_REQUEST_TOKEN` and the returned JWT with `@opscrew/core`'s `Redactor` immediately before any validation or error formatting.
3. Strip `ACTIONS_ID_TOKEN_REQUEST_URL` and `ACTIONS_ID_TOKEN_REQUEST_TOKEN` from agent subprocesses (`sanitizeAgentEnv`) so a model tool call can never mint its own OIDC tokens.
4. Fail closed before exchanging the JWT if:
   - `iss !== "https://token.actions.githubusercontent.com"`,
   - `aud` does not match the requested audience,
   - `exp` is missing or expired (or `nbf` is in the future),
   - `repository` is missing or disagrees with expected repository (`OPSCREW_OIDC_REPOSITORY` or `GITHUB_REPOSITORY`), or `sub` does not match that repository,
   - no scope (`environment`, `ref`, or `workflow_ref`) is configured/available, or the JWT's `environment` / `ref` / `job_workflow_ref` disagrees with the expected scope.

### Citations (R1)
- GitHub Docs — OpenID Connect in GitHub Actions: https://docs.github.com/en/actions/security-for-github-actions/security-hardening-your-deployments/about-security-hardening-with-openid-connect (checked 2026-12-02)

---

## R2. Anthropic (Claude) Workload Identity Federation

### Official Console prerequisites
In Claude Console (`https://platform.claude.com`, **Settings -> Workload identity**):
1. Register an OIDC Issuer with Issuer URL `https://token.actions.githubusercontent.com` (JWKS discovery).
2. Create a non-human **Service Account** (`svac_...`) assigned to the target workspace (`wrkspc_...`).
3. Create a **Federation Rule** (`fdrl_...`) matching incoming JWT claims (`subject_prefix`, exact `claims`, or CEL expressions) scoped to the repository and intended environment (e.g. `repo:<owner>/<repo>:environment:<env>`) or branch/workflow (`repo:<owner>/<repo>:ref:refs/heads/main`).
4. Note organization UUID (`ANTHROPIC_ORGANIZATION_ID`), federation rule ID (`ANTHROPIC_FEDERATION_RULE_ID`), and optionally service account ID (`ANTHROPIC_SERVICE_ACCOUNT_ID`) and workspace ID (`ANTHROPIC_WORKSPACE_ID`).

### Verified installed-SDK protocol (`@anthropic-ai/sdk` `0.133.0`, `@anthropic-ai/claude-agent-sdk` `0.3.296`)
Inspected directly in `packages/runtime-claude/node_modules/@anthropic-ai/sdk/lib/credentials/oidc-federation.mjs` and `types.mjs`:
- **Endpoint:** `POST <baseURL>/v1/oauth/token` (default `baseURL = "https://api.anthropic.com"`; HTTPS enforced except loopback).
- **Required headers:**
  - `Content-Type: application/json`
  - `anthropic-beta: oauth-2025-04-20,oidc-federation-2026-04-01`
- **Request body (RFC 7523 `jwt-bearer`):**
  ```json
  {
    "grant_type": "urn:ietf:params:oauth:grant-type:jwt-bearer",
    "assertion": "<github-oidc-jwt>",
    "federation_rule_id": "fdrl_...",
    "organization_id": "<org-uuid>",
    "service_account_id": "svac_...",
    "workspace_id": "wrkspc_..."
  }
  ```
  (`service_account_id` and `workspace_id` are included when configured; assertion length must not exceed 16 KiB.)
- **Default GitHub OIDC audience:** `https://api.anthropic.com` (overridable via `ANTHROPIC_OIDC_AUDIENCE`).
- **Response:** `{ "access_token": "sk-ant-oat01-...", "token_type": "Bearer", "expires_in": <seconds> }`.
- **Single-use assertion:** Each GitHub OIDC JWT can be exchanged once (`jti` replay is rejected); re-exchanges must mint a fresh GitHub JWT.
- **How `ClaudeAgentRuntime` delivers the minted token:** `@anthropic-ai/claude-agent-sdk` spawns the Claude Code subprocess and accepts OAuth bearer tokens via `ANTHROPIC_AUTH_TOKEN` (already preserved by `sanitizeAgentEnv`). OpsCrew performs the OIDC fetch + fail-closed claim verification + RFC 7523 exchange in-process using injected `fetch`, registers both the GitHub JWT and the minted `access_token` with `Redactor`, and passes only the short-lived `ANTHROPIC_AUTH_TOKEN` into the sanitized subprocess environment.
- **Precedence:** Static `ANTHROPIC_API_KEY` or `ANTHROPIC_AUTH_TOKEN` stays a separate choice and takes precedence when set (matching Anthropic's documented behavior).
- **Eligibility / separate federation charges:** API token usage bills to the bound workspace/service account; whether any plan-tier restriction or separate federation surcharge applies is **unverified**.

### Citations (R2)
- Anthropic Platform Docs — Workload Identity Federation: https://platform.claude.com/docs/en/manage-claude/workload-identity-federation (checked 2026-12-02)
- Installed `@anthropic-ai/sdk` `0.133.0`: `lib/credentials/oidc-federation.mjs`, `lib/credentials/types.mjs`, `lib/credentials/credential-chain.mjs` (verified 2026-12-02)

---

## R3. OpenAI API Workload Identity Federation

### Official Platform prerequisites
In OpenAI Platform (**Organization Settings -> Security -> Workload Identity Provider**):
1. Register an OIDC Workload Identity Provider with Issuer URL `https://token.actions.githubusercontent.com` and expected audience (default `https://api.openai.com/v1`, overridable via `OPENAI_OIDC_AUDIENCE`).
2. Create a project **Service Account** with only the permissions the run needs and define a **Service Account Mapping** matching the repository and intended environment or workflow/ref.
3. Note the identity provider ID (`OPENAI_IDENTITY_PROVIDER_ID`) and service account ID (`OPENAI_SERVICE_ACCOUNT_ID`).

### Verified installed-SDK support (`openai` `7.64.0`)
Inspected directly in `packages/runtime-openai/node_modules/openai/auth/types.d.ts`, `workload-identity-auth.mjs`, and `client.mjs`:
- `openai` `7.64.0` ships **first-class** `WorkloadIdentity` and `WorkloadIdentityAuth` support directly on `new OpenAI({ apiKey: null, workloadIdentity, fetch })`!
- **Endpoint:** `POST https://auth.openai.com/oauth/token` (`redirect: "manual"`).
- **Request body (RFC 8693 `token-exchange`):**
  ```json
  {
    "grant_type": "urn:ietf:params:oauth:grant-type:token-exchange",
    "subject_token_type": "urn:ietf:params:oauth:token-type:jwt",
    "subject_token": "<github-oidc-jwt>",
    "identity_provider_id": "<idp-id>",
    "service_account_id": "<sa-id>"
  }
  ```
  (Optional `client_id` forwarded when `OPENAI_OIDC_CLIENT_ID` is set.)
- **Response:** `{ "access_token": "...", "issued_token_type": "urn:ietf:params:oauth:token-type:access_token", "token_type": "Bearer", "expires_in": 3600 }`.
- **Expiry & refresh:** `WorkloadIdentityAuth` parses the returned `expires_in`, caps its refresh buffer at 50% of actual token lifetime, caches the token across turns, and calls `provider.getToken()` again to mint a fresh GitHub OIDC JWT before expiry.
- **Important constructor nuance verified in `client.mjs`:** `new OpenAI(...)` defaults `apiKey` to `process.env.OPENAI_API_KEY` unless `apiKey: null` is explicitly passed; when running with `workloadIdentity`, OpsCrew passes `apiKey: null` so host environment keys never conflict or leak.
- **Redaction of both tokens:** OpsCrew supplies a custom `SubjectTokenProvider` calling `@opscrew/core`'s fail-closed `fetchGitHubOidcToken(...)` (registering the GitHub JWT with `Redactor`) and wraps the `fetch` passed to `new OpenAI(...)` so any `access_token` returned from `https://auth.openai.com/oauth/token` is also immediately registered with `Redactor`.
- **Eligibility / separate federation charges:** Availability across all OpenAI organization tiers and any separate federation surcharge are **unverified**.

### Citations (R3)
- OpenAI Developer Docs — Workload Identity Federation with GitHub Actions: https://developers.openai.com/api/docs/guides/workload-identity-federation/github-actions (checked 2026-12-02)
- OpenAI API Reference — Workload Identity Federation: https://developers.openai.com/api/reference/workload-identity-federation (checked 2026-12-02)
- Installed `openai` `7.64.0`: `auth/types.d.ts`, `auth/workload-identity-auth.mjs`, `client.mjs` (verified 2026-12-02)

---

## R4. Federated Cloud Identities for Model Endpoints (Bedrock, Vertex AI, Foundry)

All three cloud-routed paths already work with GitHub Actions OIDC when the workflow authenticates to the cloud first using the cloud vendor's official OIDC action; OpsCrew verifies and preserves the exact credential-forwarding environment variables:

1. **Amazon Bedrock (Claude via `CLAUDE_CODE_USE_BEDROCK=1`):**
   - Workflow step `aws-actions/configure-aws-credentials` exchanges GitHub OIDC for temporary STS credentials (`AWS_ACCESS_KEY_ID` starting with `ASIA...`, `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN`, `AWS_REGION`, or web identity `AWS_ROLE_ARN` + `AWS_WEB_IDENTITY_TOKEN_FILE`).
   - Verified in `packages/core/src/env.ts`: `sanitizeAgentEnv` keeps all `AWS_*` variables **only** when `CLAUDE_CODE_USE_BEDROCK=1`, and strips them otherwise (and strips them from Bash tool subprocesses in non-Claude runtimes). `Redactor` masks `ASIA...` keys (`aws-access-key-id`), `AWS_SECRET_ACCESS_KEY`, and `AWS_SESSION_TOKEN` (`_TOKEN`).
2. **Google Cloud Vertex AI (Claude via `CLAUDE_CODE_USE_VERTEX=1`; Gemini via `GOOGLE_GENAI_USE_VERTEXAI=true` or `GOOGLE_GENAI_USE_ENTERPRISE=true`):**
   - Workflow step `google-github-actions/auth` with Workload Identity Federation writes an external-account Application Default Credentials (ADC) JSON file and sets `GOOGLE_APPLICATION_CREDENTIALS` (plus `GOOGLE_CLOUD_PROJECT` and `GOOGLE_CLOUD_LOCATION`).
   - Verified in `packages/core/src/env.ts`: `sanitizeAgentEnv` keeps `GOOGLE_APPLICATION_CREDENTIALS`, `GOOGLE_CREDENTIALS`, `GOOGLE_CLOUD_PROJECT`, `GOOGLE_CLOUD_LOCATION`, and `CLOUDSDK_*` **only** when `CLAUDE_CODE_USE_VERTEX=1`.
   - Verified in `packages/runtime-gemini/src/runtime.ts`: `GeminiAgentRuntime` runs in-process and instantiates `new GoogleGenAI({ vertexai: true, project, location })` (`@google/genai` `3.6.1`), which delegates directly to Google Application Default Credentials (`GOOGLE_APPLICATION_CREDENTIALS`) without OpsCrew reading or storing static keys.
3. **Microsoft Foundry (Claude via `CLAUDE_CODE_USE_FOUNDRY=1`):**
   - Workflow step `azure/login` (with OIDC federated identity credentials) or Azure Workload Identity provides Microsoft Entra credentials (`AZURE_CLIENT_ID`, `AZURE_TENANT_ID`, `AZURE_FEDERATED_TOKEN_FILE`, `AZURE_AUTHORITY_HOST`) alongside `ANTHROPIC_FOUNDRY_RESOURCE` or `ANTHROPIC_FOUNDRY_BASE_URL`.
   - Verified in `packages/core/src/env.ts`: `sanitizeAgentEnv` keeps all `AZURE_*` variables and `ANTHROPIC_FOUNDRY_API_KEY` **only** when `CLAUDE_CODE_USE_FOUNDRY=1` (and strips them otherwise).

### Citations (R4)
- AWS Docs — GitHub Actions OIDC for AWS / Bedrock: https://docs.aws.amazon.com/AmazonCloudWatch/latest/monitoring/Service-Application-Observability-for-AWS-GitHub-Action.html (checked 2026-12-02)
- Google Cloud Docs — Workload Identity Federation with Deployment Pipelines: https://docs.cloud.google.com/iam/docs/workload-identity-federation-with-deployment-pipelines (checked 2026-12-02)
- Google Cloud Docs — Application Default Credentials: https://docs.cloud.google.com/docs/authentication/application-default-credentials (checked 2026-12-02)
- Microsoft Learn — Microsoft Entra Workload Identity Federation: https://learn.microsoft.com/en-us/entra/workload-id/workload-identity-federation (checked 2026-12-02)
- Microsoft Learn — Authentication and Authorization for Foundry: https://learn.microsoft.com/en-us/azure/foundry/concepts/authentication-authorization-foundry (checked 2026-12-02)
