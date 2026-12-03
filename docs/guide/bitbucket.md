# Bitbucket Cloud

OpsCrew can deploy repositories hosted on **Bitbucket Cloud** (`bitbucket.org`) using Bitbucket
Pipelines (`bitbucket-pipelines.yml`), Bitbucket deployment environments, and secured deployment
variables.

## Authentication (modern tokens only)

Atlassian retired legacy Bitbucket App Passwords in June–July 2026. OpsCrew supports two modern
Bitbucket Cloud credentials:

1. **Repository Access Token (recommended — least privilege):**
   - Scoped to a single repository (**Repository settings > Security > Access tokens**).
   - Starts with `ATCTT…` and authenticates with `Authorization: Bearer`.
   - Export it in your shell:

```bash
export BITBUCKET_TOKEN="ATCTT..."
```

2. **Atlassian User API Token:**
   - Created in Atlassian Account Settings (**Security > API tokens**).
   - Authenticates with HTTP Basic auth when `BITBUCKET_EMAIL` is set alongside `BITBUCKET_TOKEN`:

```bash
export BITBUCKET_EMAIL="you@example.com"
export BITBUCKET_TOKEN="<atlassian-api-token>"
```

### Minimum permissions

- **Repository:** Read and Write (push setup branch, read metadata, optional deploy keys)
- **Pull requests:** Write (open and update the deployment pull request)
- **Pipelines:** Edit variables and Write (create deployment environments, store secured variables,
  trigger and read pipelines)
- **Runners:** Write (only when registering a self-hosted Bitbucket Pipelines runner)

## Container registries

- **Bitbucket Packages (`crg.apkg.io`, default):** Generally Available on org-linked Bitbucket
  Cloud **Standard** and **Premium** workspaces. Bitbucket Pipelines injects short-lived
  `BITBUCKET_PACKAGES_USERNAME` and `BITBUCKET_PACKAGES_TOKEN` automatically per step, so no static
  registry password is stored.
- **External registries (Bitbucket Free or your existing registry):** On the Bitbucket Free plan
  (50 cloud build minutes/month) or when pushing to GitHub Container Registry (`ghcr`), Docker Hub
  (`docker-hub`), or Azure Container Registry (`acr`), set `cicd.registry` and `cicd.registryHost`
  in `opscrew/plan.yaml` and export `OPSCREW_REGISTRY_USER` and `OPSCREW_REGISTRY_TOKEN` before
  `opscrew provision`.

## Deployment environments and secured variables

OpsCrew creates one Bitbucket deployment environment per app environment (`production`, `staging`,
or `<app>-<env>`) and stores every deploy secret as a **secured** deployment variable
(`secured: true`), masked in build logs and permanently hidden from UI/API reads.

Branch and user deployment restrictions on Bitbucket deployment environments require **Bitbucket
Cloud Premium**; secured deployment variables work on all Bitbucket Cloud plans.

## Self-hosted runners and OIDC

- **Self-hosted Linux Docker runners:** Bitbucket Cloud Free workspaces include up to 100 basic
  self-hosted runners, and steps running on self-hosted runners consume **0 cloud build minutes**.
  When your plan uses a self-hosted runner, `bitbucket-pipelines.yml` routes steps with
  `runs-on: ['self.hosted', 'linux']` and removes temporary SSH and Docker credential directories on
  step exit.
- **OIDC:** Bitbucket Pipelines exposes `$BITBUCKET_STEP_OIDC_TOKEN` on steps with `oidc: true` for
  keyless cloud logins (AWS, GCP, Azure, Vault).

## Bitbucket Data Center

Bitbucket Data Center (now under Atlassian's Hybrid License model) does **not** include native
Bitbucket Pipelines — CI/CD on Data Center requires an external build server (such as Bamboo Data
Center) or a Hybrid License bridging to Bitbucket Cloud Pipelines. OpsCrew's v1 Bitbucket adapter
targets **Bitbucket Cloud (`bitbucket.org`)** only.
