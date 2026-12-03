# Research: Bitbucket Git Platform Adapter (Feature 062)

**Issue:** [#125](https://github.com/opscrew-hub/opscrew/issues/125)  
**Date:** 2026-12-03  
**Sources:** Official Atlassian Developer & Atlassian Support documentation only.

## R1. Bitbucket Cloud REST API 2.0 Surface

Base URL: `https://api.bitbucket.org/2.0`.  
Remote coordinates map `{owner}` -> `{workspace}` and `{repo}` -> `{repo_slug}` (`bitbucket.org/{workspace}/{repo_slug}`, HTTPS or `git@bitbucket.org:{workspace}/{repo_slug}.git`).

Verified REST API 2.0 endpoints:
- **User / token check:** `GET /2.0/user` (user API token) or `GET /2.0/repositories/{workspace}/{repo_slug}` (repository/workspace access token, since repo-scoped tokens cannot read `/2.0/user` and verify against the repo).
- **Repository metadata:** `GET /2.0/repositories/{workspace}/{repo_slug}` (`uuid`, `full_name`, `mainbranch.name`, `is_private`, `links.html.href`).
- **Pull requests:**
  - List open: `GET /2.0/repositories/{workspace}/{repo_slug}/pullrequests?state=OPEN&q=...`
  - Create: `POST /2.0/repositories/{workspace}/{repo_slug}/pullrequests` (`title`, `description`, `source.branch.name`, `destination.branch.name`)
  - Update: `PUT /2.0/repositories/{workspace}/{repo_slug}/pullrequests/{pull_request_id}` (`title`, `description`)
- **Deployment environments:**
  - List: `GET /2.0/repositories/{workspace}/{repo_slug}/environments` (`values[]` with `uuid`, `name`, `environment_type.name`)
  - Create: `POST /2.0/repositories/{workspace}/{repo_slug}/environments` with `{ name, environment_type: { name: "Test" | "Staging" | "Production" } }`
  - Delete: `DELETE /2.0/repositories/{workspace}/{repo_slug}/environments/{environment_uuid}`
- **Deployment environment variables (secured):**
  - List: `GET /2.0/repositories/{workspace}/{repo_slug}/deployments_config/environments/{environment_uuid}/variables`
  - Create: `POST /2.0/repositories/{workspace}/{repo_slug}/deployments_config/environments/{environment_uuid}/variables` (`{ key, value, secured: true }`)
  - Update: `PUT /2.0/repositories/{workspace}/{repo_slug}/deployments_config/environments/{environment_uuid}/variables/{variable_uuid}` (`{ key, value, secured: true }`)
  - Delete: `DELETE /2.0/repositories/{workspace}/{repo_slug}/deployments_config/environments/{environment_uuid}/variables/{variable_uuid}`
- **Repository pipeline variables (secured):**
  - List/Create/Update/Delete under `/2.0/repositories/{workspace}/{repo_slug}/pipelines_config/variables/` (same `{ key, value, secured: true }` schema).
  - Secured variables are masked in build logs and cannot be read back through the UI or API after creation.
- **Repository access / deploy keys:**
  - List: `GET /2.0/repositories/{workspace}/{repo_slug}/deploy-keys`
  - Create: `POST /2.0/repositories/{workspace}/{repo_slug}/deploy-keys` (`{ key, label }`)
  - Delete: `DELETE /2.0/repositories/{workspace}/{repo_slug}/deploy-keys/{key_id}`
- **Pipelines:**
  - Trigger: `POST /2.0/repositories/{workspace}/{repo_slug}/pipelines` (`target: { type: "pipeline_ref_target", ref_type: "branch", ref_name, selector?: { type: "custom", pattern } }`, optional `variables[]`)
  - List: `GET /2.0/repositories/{workspace}/{repo_slug}/pipelines/?sort=-created_on&pagelen=N`
  - Get: `GET /2.0/repositories/{workspace}/{repo_slug}/pipelines/{pipeline_uuid}` (Bitbucket uses UUIDs as primary IDs alongside integer `build_number`)
- **Self-hosted runners:**
  - List: `GET /2.0/repositories/{workspace}/{repo_slug}/pipelines-config/runners`
  - Create: `POST /2.0/repositories/{workspace}/{repo_slug}/pipelines-config/runners` (returns runner `uuid` + `oauth_client.id` / `oauth_client.secret`)
  - Delete: `DELETE /2.0/repositories/{workspace}/{repo_slug}/pipelines-config/runners/{runner_uuid}`

## R2. Authentication, Deprecation of App Passwords, and Minimum Scopes

- **App Passwords retired:** Atlassian disabled creation of new App Passwords on September 9, 2025 and permanently retired legacy App Passwords across June 9 – July 28, 2026. OpsCrew must **not** ask for or document App Passwords.
- **Preferred (least-privilege): Repository Access Tokens (`ATCTT…`)**
  - Scoped to a single repository (no user-wide blast radius).
  - Sent with **Bearer auth**: `Authorization: Bearer <token>`. Passing an `ATCTT` token via Basic auth returns `401 Unauthorized`.
  - Minimum permissions: Repository Read/Write, Pull Requests Write, Pipelines Edit Variables / Write (and Admin for deployment environments/runners when managing them).
- **Alternative: Atlassian User API Tokens**
  - Used with `BITBUCKET_EMAIL` (Atlassian account email) via HTTP Basic Auth: `Authorization: Basic base64(email:token)`.
  - Never use Basic auth when `BITBUCKET_TOKEN` starts with `ATCTT` (Bearer only).
- **Env vars:** `BITBUCKET_TOKEN` (primary), optional `BITBUCKET_EMAIL` (when using a user API token instead of a repository/workspace access token).
- **Token redaction rules:** Match `ATCTT[A-Za-z0-9_=:-]{20,}` and `ATBBT[A-Za-z0-9_=:-]{20,}` in `@opscrew/core` and `opscrew scan`.

## R3. Container Registries & Free Plan Limits

- **Bitbucket Packages (`crg.apkg.io`) — Generally Available (GA):** Atlassian officially announced General Availability of Bitbucket Packages (Bitbucket Cloud's native container registry) on **December 3, 2025** ([Push and pull Docker images with Bitbucket Packages](https://support.atlassian.com/bitbucket-cloud/docs/push-and-pull-docker-images-with-bitbucket-packages/)).
  - **Host:** `crg.apkg.io` (image path: `crg.apkg.io/{workspace}/{image}`).
  - **Built-in Pipelines authentication:** short-lived `$BITBUCKET_PACKAGES_USERNAME` and `$BITBUCKET_PACKAGES_TOKEN` automatically injected per step — no static registry secret needed.
  - **Availability & quotas:** Available on org-linked **Standard** (1 GB included storage, 5 GB traffic/month) and **Premium** (2 GB included storage, 7 GB traffic/month) workspaces.
- **External registries (Free tier or existing registry):** Free workspaces (50 cloud build minutes/month, 1 GB workspace storage, up to 10 parallel steps) do not include Bitbucket Packages. Users can push to `ghcr`, `docker-hub`, or `acr` using `OPSCREW_REGISTRY_USER` + `OPSCREW_REGISTRY_TOKEN` (reusing Azure DevOps 059's exact `registryLoginSecrets` flow).

## R4. OIDC for Keyless Cloud Logins

- Bitbucket Pipelines provides `$BITBUCKET_STEP_OIDC_TOKEN` on any step that sets `oidc: true`.
- Works for third-party cloud IAM federation (AWS STS `AssumeRoleWithWebIdentity`, GCP Workload Identity Federation, Azure Federated Credentials, Vault) without static cloud keys.
- `$BITBUCKET_STEP_OIDC_TOKEN` cannot authenticate back to Bitbucket's own REST API.

## R5. Self-Hosted Runners & Pull-Request Preview Security

- **Self-hosted Linux Docker runners:** Free workspaces include up to **100 basic self-hosted runners** at **0 cloud build minutes** consumed per run.
- Selected in `bitbucket-pipelines.yml` via `runs-on: ['self.hosted', 'linux', ...customLabels]`.
- **Variable precedence & PR security:**
  - Precedence: `Custom pipeline override > Deployment environment > Repository > Workspace`.
  - Branch and user deployment restrictions on environments require **Bitbucket Premium**; Free/Standard still support deployment environments and secured deployment variables.
  - Because a pull-request branch can edit `bitbucket-pipelines.yml`, PR pipelines (`pull-requests:`) must **never** run on a production server's self-hosted runner or hold production repository variables — production deploy secrets belong in deployment-scoped secured variables, and PR preview steps use only a dedicated preview SSH key scoped to the preview command (ADR 0026).

## R6. Bitbucket Data Center Assessment

- **Lifecycle:** Bitbucket Data Center (and Bamboo Data Center) are **explicitly exempt** from Atlassian's March 28, 2029 Data Center EOL and transition to the **Bitbucket Hybrid License** model.
- **CI/CD constraint:** Bitbucket Data Center has **no native Pipelines engine** (Pipelines is Bitbucket Cloud-only). On-premises deployments require either external CI (Bamboo Data Center, Jenkins) or a Bitbucket Hybrid License bridging to Cloud Pipelines.
- **Decision:** Ship **Bitbucket Cloud** (`bitbucket.org`) as the first deliverable in v1 (matching Issue #125). Keep Data Center out of v1 until a concrete external-CI or hybrid-Pipelines workflow is scoped separately; refuse non-`bitbucket.org` hosts cleanly unless explicitly scoped in a future feature.

## References

- [Bitbucket Cloud REST API 2.0](https://developer.atlassian.com/cloud/bitbucket/rest/)
- [Bitbucket Pipelines Variables & Secrets](https://support.atlassian.com/bitbucket-cloud/docs/variables-and-secrets/)
- [Bitbucket Cloud Deployment Environments](https://support.atlassian.com/bitbucket-cloud/docs/set-up-and-monitor-deployments/)
- [Bitbucket Pipelines Runners](https://support.atlassian.com/bitbucket-cloud/docs/runners/)
- [Bitbucket Pipelines OIDC](https://support.atlassian.com/bitbucket-cloud/docs/integrate-pipelines-with-resource-servers-using-oidc/)
- [Bitbucket Cloud Access Tokens & API Tokens](https://support.atlassian.com/bitbucket-cloud/docs/access-tokens/)
- [Bitbucket Packages Container Registry](https://support.atlassian.com/bitbucket-cloud/docs/push-and-pull-docker-images-with-bitbucket-packages/)
