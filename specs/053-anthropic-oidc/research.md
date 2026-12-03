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
2. Register `ACTIONS_ID_TOKEN_REQUEST_TOKEN` and the returned JWT with `@opscrew/core`'s `Redactor` immediately before any further use or error formatting.
3. Strip `ACTIONS_ID_TOKEN_REQUEST_URL` and `ACTIONS_ID_TOKEN_REQUEST_TOKEN` from agent subprocesses (`sanitizeAgentEnv`) so a model tool call can never mint its own OIDC tokens.
4. Rely on the vendor's federation rule / Workload Identity Provider policy (scoped to repository + environment/branch, or numeric `assertion.repository_id` on Google Cloud) to validate token claims cryptographically against GitHub's JWKS; OpsCrew fails closed if required federation variables or `ACTIONS_ID_TOKEN_REQUEST_*` are missing, or if `ANTHROPIC_BASE_URL` / `OPENAI_BASE_URL` points off the vendor's official HTTPS host and default port.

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
Inspected directly in `packages/runtime-claude/node_modules/@anthropic-ai/sdk/lib/credentials/oidc-federation.mjs` and `types.mjs`, and Claude Code's native federation support:
- **Audience:** Fixed GitHub Actions OIDC audience `https://api.anthropic.com`.
- **Token exchange:** Claude Code exchanges the OIDC JWT natively against `POST https://api.anthropic.com/v1/oauth/token` (`grant_type: urn:ietf:params:oauth:grant-type:jwt-bearer`) using `ANTHROPIC_IDENTITY_TOKEN_FILE`, `ANTHROPIC_FEDERATION_RULE_ID`, `ANTHROPIC_ORGANIZATION_ID`, and optional `ANTHROPIC_SERVICE_ACCOUNT_ID` / `ANTHROPIC_WORKSPACE_ID`.
- **Single-use assertion & long phases:** Each GitHub OIDC JWT can be exchanged once (`jti` replay is rejected) and minted Anthropic access tokens expire quickly (~10 minutes). Because Claude Code reads `ANTHROPIC_IDENTITY_TOKEN_FILE` whenever it mints or renews its short-lived access token, OpsCrew writes a fresh GitHub OIDC JWT to a `0600` file under `$RUNNER_TEMP` (outside the project checkout), sets a per-phase `0700` `CLAUDE_CODE_FEDERATION_CACHE_DIR` beside it, refreshes the JWT file every two minutes while the phase runs, and removes both the token file and cache directory in `finally` when the phase ends or fails.
- **Gateway guard & isolation:** OpsCrew leaves `ANTHROPIC_API_KEY` and `ANTHROPIC_AUTH_TOKEN` unset in federated runs, refuses federation if `ANTHROPIC_BASE_URL` points anywhere other than `https://api.anthropic.com` (default HTTPS port, no embedded credentials), denies agent tool access to both `ANTHROPIC_IDENTITY_TOKEN_FILE` and `CLAUDE_CODE_FEDERATION_CACHE_DIR`, and strips both variables from non-Claude Bash tool subprocesses.
- **Precedence:** Static `ANTHROPIC_API_KEY` or `ANTHROPIC_AUTH_TOKEN` (and cloud-routing flags `CLAUDE_CODE_USE_BEDROCK`/`VERTEX`/`FOUNDRY`) stay separate choices and take precedence when set.
- **Eligibility / separate federation charges:** API token usage bills to the bound workspace/service account; whether any plan-tier restriction or separate federation surcharge applies is **unverified**.

### Citations (R2)
- Anthropic Platform Docs — Workload Identity Federation: https://platform.claude.com/docs/en/manage-claude/workload-identity-federation (checked 2026-12-02)
- Installed `@anthropic-ai/sdk` `0.133.0`: `lib/credentials/oidc-federation.mjs`, `lib/credentials/types.mjs`, `lib/credentials/credential-chain.mjs` (verified 2026-12-02)

---

## R3. OpenAI API Workload Identity Federation

### Official Platform prerequisites
In OpenAI Platform (**Organization Settings -> Security -> Workload Identity Provider**):
1. Register an OIDC Workload Identity Provider with Issuer URL `https://token.actions.githubusercontent.com` and an explicit audience value (passed to OpsCrew via required `OPENAI_WIF_AUDIENCE`).
2. Create a project **Service Account** with only the permissions the run needs and define a **Service Account Mapping** matching the repository and intended environment or workflow/ref.
3. Note the identity provider ID (`OPENAI_IDENTITY_PROVIDER_ID`), service account ID (`OPENAI_SERVICE_ACCOUNT_ID`), and configured audience (`OPENAI_WIF_AUDIENCE`).

### Verified installed-SDK support (`openai` `7.64.0`)
Inspected directly in `packages/runtime-openai/node_modules/openai/auth/types.d.ts`, `workload-identity-auth.mjs`, and `client.mjs`:
- `openai` `7.64.0` ships **first-class** `WorkloadIdentity` and `WorkloadIdentityAuth` support directly on `new OpenAI({ apiKey: null, workloadIdentity, fetch })`.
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
- **Response:** `{ "access_token": "...", "issued_token_type": "urn:ietf:params:oauth:token-type:access_token", "token_type": "Bearer", "expires_in": 3600 }`.
- **Expiry & refresh:** `WorkloadIdentityAuth` parses the returned `expires_in`, caps its refresh buffer at 50% of actual token lifetime, caches the token across turns, and calls `provider.getToken()` again to mint a fresh GitHub OIDC JWT before expiry.
- **Important constructor nuance verified in `client.mjs`:** `new OpenAI(...)` defaults `apiKey` to `process.env.OPENAI_API_KEY` unless `apiKey: null` is explicitly passed; when running with `workloadIdentity`, OpsCrew passes `apiKey: null` so host environment keys never conflict or leak.
- **Gateway guard & redaction:** OpsCrew refuses OpenAI federation if `OPENAI_BASE_URL` points anywhere other than `https://api.openai.com` (default HTTPS port, no embedded credentials, never echoing raw URL credentials in error messages), supplies a custom `SubjectTokenProvider` calling `@opscrew/core`'s `fetchGitHubOidcToken(...)` (registering the GitHub JWT with `Redactor`), and wraps the `fetch` passed to `new OpenAI(...)` so any `access_token` returned from `https://auth.openai.com/oauth/token` is also immediately registered with `Redactor`.
- **Eligibility / separate federation charges:** Availability across all OpenAI organization tiers and any separate federation surcharge are **unverified**.

### Citations (R3)
- OpenAI Developer Docs — Workload Identity Federation with GitHub Actions: https://developers.openai.com/api/docs/guides/workload-identity-federation/github-actions (checked 2026-12-02)
- OpenAI API Reference — Workload Identity Federation: https://developers.openai.com/api/reference/workload-identity-federation (checked 2026-12-02)
- Installed `openai` `7.64.0`: `auth/types.d.ts`, `auth/workload-identity-auth.mjs`, `client.mjs` (verified 2026-12-02)

---

## R4. Federated Cloud Identities for Model Endpoints (Bedrock, Vertex AI / Gemini, Foundry)

All three cloud-routed paths work with GitHub Actions OIDC when the workflow authenticates to the cloud first using the cloud vendor's official OIDC action; OpsCrew verifies and preserves the exact credential-forwarding environment variables while keeping credential files out of reach of agent tools:

1. **Amazon Bedrock (Claude via `CLAUDE_CODE_USE_BEDROCK=1`):**
   - Workflow step `aws-actions/configure-aws-credentials` exchanges GitHub OIDC for temporary STS credentials (`AWS_ACCESS_KEY_ID` starting with `ASIA...`, `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN`, `AWS_REGION`, or web identity `AWS_ROLE_ARN` + `AWS_WEB_IDENTITY_TOKEN_FILE`).
   - Verified in `packages/core/src/env.ts`: `sanitizeAgentEnv` keeps all `AWS_*` variables **only** when `CLAUDE_CODE_USE_BEDROCK=1`, and strips them otherwise (and strips them from Bash tool subprocesses in non-Claude runtimes). `Redactor` masks `ASIA...` keys (`aws-access-key-id`), `AWS_SECRET_ACCESS_KEY`, and `AWS_SESSION_TOKEN` (`_TOKEN`).
2. **Google Cloud Vertex AI (Gemini via `GOOGLE_GENAI_USE_VERTEXAI=true` or `GOOGLE_GENAI_USE_ENTERPRISE=true`; Claude via `CLAUDE_CODE_USE_VERTEX=1`):**
   - Gemini API keys (Google AI Studio) have no OIDC support; keyless GitHub Actions sign-in for Gemini goes through **Vertex AI** via Google Cloud Workload Identity Federation.
   - Workflow step `google-github-actions/auth` (v3, pinned by commit SHA) exchanges the GitHub OIDC token (`id-token: write`) via `workload_identity_provider` (with `service_account` or direct federation), writes an external-account Application Default Credentials (ADC) JSON file inside `$GITHUB_WORKSPACE` (`gha-creds-<hex>.json`, removed by the action's post step), and exports `GOOGLE_APPLICATION_CREDENTIALS`, `GOOGLE_GHA_CREDS_PATH`, and `CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE`.
   - **Confirmed from Google's official docs (`@google/genai` & Google Cloud ADC) and installed `@google/genai` `3.6.1`:** `new GoogleGenAI({ vertexai: true, project, location })` delegates authentication directly to `google-auth-library`'s Application Default Credentials chain, which automatically reads `GOOGLE_APPLICATION_CREDENTIALS` and refreshes federated tokens via Google's STS endpoint — **`@google/genai` needs no code change for Workload Identity Federation.**
   - **Scoping & least privilege:** Google Cloud recommends conditioning Workload Identity Providers on the immutable numeric `assertion.repository_id` (and optionally `assertion.ref` for branch scoping) rather than repository name, which can be renamed or claimed again. Grant only `roles/aiplatform.user` on the target project.
   - **Agent isolation:** Because `gha-creds-*.json` sits inside `$GITHUB_WORKSPACE`, OpsCrew adds `gha-creds-` to `SECRET_NAME_PREFIXES` and `gha-creds-0123456789abcdef.json` to `SECRET_FILE_SAMPLES` in `packages/core/src/policy.ts`, denies `GOOGLE_APPLICATION_CREDENTIALS` / `GOOGLE_GHA_CREDS_PATH` / `CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE` paths in `agent-tools.ts`, strips `GOOGLE_GHA_CREDS_PATH` unconditionally, and strips `GOOGLE_APPLICATION_CREDENTIALS` and `CLOUDSDK_*` unless `CLAUDE_CODE_USE_VERTEX=1` (and strips all three from Bash tool subprocesses).
3. **Microsoft Foundry (Claude via `CLAUDE_CODE_USE_FOUNDRY=1`):**
   - Workflow step `azure/login` (with OIDC federated identity credentials) or Azure Workload Identity provides Microsoft Entra credentials (`AZURE_CLIENT_ID`, `AZURE_TENANT_ID`, `AZURE_FEDERATED_TOKEN_FILE`, `AZURE_AUTHORITY_HOST`) alongside `ANTHROPIC_FOUNDRY_RESOURCE` or `ANTHROPIC_FOUNDRY_BASE_URL`.
   - Verified in `packages/core/src/env.ts`: `sanitizeAgentEnv` keeps all `AZURE_*` variables and `ANTHROPIC_FOUNDRY_API_KEY` **only** when `CLAUDE_CODE_USE_FOUNDRY=1` (and strips them otherwise).

### Citations (R4)
- AWS Docs — GitHub Actions OIDC for AWS / Bedrock: https://docs.aws.amazon.com/AmazonCloudWatch/latest/monitoring/Service-Application-Observability-for-AWS-GitHub-Action.html (checked 2026-12-02)
- Google Cloud Docs — Workload Identity Federation with Deployment Pipelines: https://docs.cloud.google.com/iam/docs/workload-identity-federation-with-deployment-pipelines (checked 2026-12-03)
- Google Cloud Docs — Application Default Credentials: https://docs.cloud.google.com/docs/authentication/application-default-credentials (checked 2026-12-03)
- Google Gen AI JS SDK (`@google/genai` `3.6.1`, Vertex AI ADC): https://googleapis.github.io/js-genai/ (checked 2026-12-03)
- `google-github-actions/auth` v3 (`7c6bc770dae815cd3e89ee6cdf493a5fab2cc093`): https://github.com/google-github-actions/auth (checked 2026-12-03)
- Microsoft Learn — Microsoft Entra Workload Identity Federation: https://learn.microsoft.com/en-us/entra/workload-id/workload-identity-federation (checked 2026-12-02)
- Microsoft Learn — Authentication and Authorization for Foundry: https://learn.microsoft.com/en-us/azure/foundry/concepts/authentication-authorization-foundry (checked 2026-12-02)
