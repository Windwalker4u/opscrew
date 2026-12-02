# Feature Specification: Azure DevOps git platform adapter

**Feature Branch**: `059-azure-devops`

**Created**: 2026-12-02

**Status**: Draft (roadmap 059, issue `#85`; the design decisions are the lead's, plan.md "Decisions")

**Input**: `specs/roadmap.md`, 059; [research.md](research.md) (Microsoft Learn only, 2026-12-02);
ADR 0039 and `packages/contracts/src/git-platform.ts`; 042 (GitLab) and 043 (Forgejo, Gitea) as the
models, with GitLab's pipeline hardening from `#126`.

## Overview

A repository on Azure Repos (Azure DevOps Services at `dev.azure.com`, or an Azure DevOps Server the
user runs) deploys to a server OpsCrew created or the user's own server through an Azure Pipelines
YAML pipeline, the way a GitLab project does through `.gitlab-ci.yml`. One package,
`@opscrew/git-azure-devops`, implements ADR 0039's contract for both kinds. Azure DevOps has no
container registry, so the image goes to one the user already has (GitHub Container Registry, Docker
Hub or Azure Container Registry). v1 has no previews and no self-hosted agent registration.

## User Scenarios & Testing *(mandatory)*

### User Story 1 - `opscrew init` recognises an Azure DevOps repository and checks its token (Priority: P1)

A user's `origin` points to Azure Repos. `npx opscrew init` names Azure DevOps (Services or Server),
the organisation (or collection), project and repository, and checks `AZURE_DEVOPS_TOKEN`.

**Why this priority**: nothing else works without it.

**Independent Test**: `detectGitPlatform` on every remote form of research R1 returns the
`azure-devops` platform with the right coordinates; init's token check against a fake API passes
with a valid PAT and fails with a plain message for a missing, refused or expired one.

**Acceptance Scenarios**:

1. **Given** `origin` is `https://dev.azure.com/acme/Shop/_git/web`,
   `https://acme@dev.azure.com/acme/Shop/_git/web`, `https://acme.visualstudio.com/Shop/_git/web`
   (with or without `DefaultCollection/`) or `git@ssh.dev.azure.com:v3/acme/Shop/web`, **When** init
   runs, **Then** it reports Azure DevOps Services with owner `acme/Shop` and repository `web`.
2. **Given** `origin` is `https://tfs.corp.example/DefaultCollection/Shop/_git/web` or
   `https://tfs.corp.example/tfs/DefaultCollection/Shop/_git/web`, **When** init runs, **Then** it
   reports Azure DevOps Server with owner `DefaultCollection/Shop` (`tfs/DefaultCollection/Shop`) and
   repository `web`.
3. **Given** no `AZURE_DEVOPS_TOKEN`, **When** init runs, **Then** the check fails and its fix names
   the variable, says to create an organisation-scoped PAT with a short lifetime, and lists the exact
   scopes OpsCrew needs (FR-5903).
4. **Given** a PAT the API refuses (expired, revoked, or for another organisation), **When** init
   runs, **Then** the check fails saying the token was refused, that it may have expired, and to
   create a new one with the listed scopes. The token never appears in any output.

### User Story 2 - Provision deploys from Azure Pipelines (Priority: P1)

The user's `opscrew/plan.yaml` names `cicd.provider: azure-pipelines`, a registry and its
`registryHost`. They set `AZURE_DEVOPS_TOKEN`, `OPSCREW_REGISTRY_USER` and `OPSCREW_REGISTRY_TOKEN`
and run `npx opscrew provision`. After the approvals, the project refuses queue-time variables, the
environment, the variable group, the deploy key's secure file and the pipeline exist, only that
pipeline may use them and only from the deploy branch, and a pull request adds the pipeline file.
Once it is merged, each push to the branch builds the image, pushes it to the user's registry,
deploys it over SSH and checks the site.

**Why this priority**: it is the feature.

**Independent Test**: provision against a fake Azure DevOps API stores nothing before the project
setting reads back as set, and creates exactly the resources above with the authorisations above;
the rendered pipeline is valid YAML with the jobs, conditions and secret mappings of FR-5910 to
FR-5915.

**Acceptance Scenarios**:

1. **Given** a plan with `cicd.provider: azure-pipelines`, `registry: acr` and
   `registryHost: acmeshop.azurecr.io`, **When** provision renders, **Then** it writes
   `.azure-pipelines/opscrew-deploy.yml` (`-<key>`, `-<env>` for further apps and environments), and
   the image is `acmeshop.azurecr.io/web`.
2. **Given** the secrets approval, **When** the user reads it, **Then** it lists the secret names
   (never values), the registry, the variable group, the environment, the secure file and the
   pipeline, and says in plain words that turning off queue-time variables applies to every pipeline
   in the project, the user's own included.
3. **Given** the approval, **When** provision continues, **Then** it sets the project's
   `enforceSettableVar` first and stores no secret unless the reply shows it set.
4. **Given** the pipeline file is merged, **When** someone pushes to the deploy branch, **Then** the
   run builds, pushes, deploys and verifies; a run on any other branch reaches no secret, no secure
   file and no environment of OpsCrew's (the branch check stops it).
5. **Given** a later `opscrew provision`, **When** it stores the secrets again, **Then** the group
   keeps every OpsCrew secret and the result is the same as the first time.

### User Story 3 - Rollback and the dashboard's run views work, and forged values are refused (Priority: P1)

`opscrew rollback` and OpsCrew's dashboard start the pipeline with typed runtime parameters, and
read and retry its runs.

**Independent Test**: against fakes, `triggerPipeline` sends `templateParameters` and the branch,
`listPipelineRuns` filters by branch, `retryPipelineRun` starts a new run with the old run's
parameters; the rendered guard script, run under POSIX `sh` with hostile values, stops before any
command reaches the server.

**Acceptance Scenarios**:

1. **Given** a rollback to `sha256:<64 hex>`, **When** OpsCrew starts the pipeline, **Then** the run
   gets `mode: rollback` and that digest as parameters, and deploys that image again.
2. **Given** a parameter value that is not a digest (`$(id)`, `; rm -rf /`, `-oProxyCommand=…`, a
   newline, 63 or 65 hex digits, a digest of another image), **When** the run starts, **Then** it
   stops with a plain message before anything on the server changes.
3. **Given** a run, **When** the dashboard lists runs for a branch or reads one, **Then** it sees
   OpsCrew's statuses (`queued`, `running`, `success`, `failed`, `cancelled`).

### User Story 4 - What v1 does not do is said plainly (Priority: P2)

**Acceptance Scenarios**:

1. **Given** `environment.previews` on an `azure-pipelines` plan, **When** the plan is read, **Then**
   it is refused: Azure Repos pipelines can't start on a pull request from the pipeline file (a branch
   policy would be needed), so previews come in a later release.
2. **Given** `environment.runner` other than the hosted default (`server`, `host`, `local`), **When**
   the plan is read, **Then** it is refused: Azure DevOps has no short-lived agent registration
   token, so OpsCrew would have to put a PAT on the server; v1 deploys from Microsoft-hosted agents
   over SSH.
3. **Given** a target other than a cloud server or the user's own server, **When** the plan is
   read, **Then** it is refused as for GitLab and Forgejo.

### Edge Cases

- **Services or Server.** `dev.azure.com`, `ssh.dev.azure.com`, `*.visualstudio.com` and
  `vs-ssh.visualstudio.com` are Services; any other host with a `/_git/` path (or the SSH form of
  research R1) is Server. Legacy `visualstudio.com` remotes are treated as `dev.azure.com/{org}`.
- **Server has no Microsoft-hosted agents** (research R6). An `azure-pipelines` plan on a Server
  needs `cicd.pool`, an agent pool the user already runs (Linux, Docker, an SSH client); provision
  refuses before any change without it. OpsCrew registers no agent.
- **Server over plain HTTP** is refused: the PAT would cross the network in clear text.
- **Server without the environments API** (research R5: published as `7.2-preview.1`): provision
  refuses before any change, naming the minimum Server version, rather than deploying without the
  environment's branch check.
- **An expired PAT**: the API answers 401 (or 203 with a sign-in page; research to verify); OpsCrew
  says the token was refused, may have expired, and how to make a new one. Its expiry can't be read
  with the PAT itself (research R2: the PAT lifecycle API needs an Entra token), so OpsCrew can't
  warn ahead of it; the guide says to note the date.
- **The organisation already forces settable variables**: the project setting reads back as set, so
  provision goes on; if the project-level change is refused but the read shows it set, provision
  goes on too.
- **A token without Project Administrator rights** can't set `enforceSettableVar`: provision stops
  before any secret is stored and says who can set it, or where to set it by hand.
- **No hosted minutes**: a new organisation with no Azure subscription linked has no free hosted
  parallel job (research R8), so runs wait as `queued`. The guide says how to get the free job.
- **Project names with spaces** (`%20` in URLs) keep their spaces in the owner and are encoded in
  every API path.
- **`https://dev.azure.com/{org}/_git/{project}`** (a repository named like its project) is the same
  repository as `.../{project}/_git/{project}`.
- **A variable group named `opscrew-…` that OpsCrew did not create** (its description lacks
  OpsCrew's marker) is never changed: provision stops and names it.
- **Public projects** are retired (research R3); a public project is treated like a private one.

## Requirements *(mandatory)*

### The package and its detection

- **FR-5901**: `@opscrew/git-azure-devops` (`packages/git-platforms/azure-devops`) MUST export one
  `GitPlatformDefinition` (`id: "azure-devops"`, `displayName: "Azure DevOps"`,
  `defaultHost: "dev.azure.com"`, `cicdProvider: "azure-pipelines"`, `registryId: "acr"`)
  registered in `@opscrew/git-platforms`, serving Services and Server; the kind comes from the host
  alone.
- **FR-5902**: `parseRemote` MUST accept every form of US1's scenarios 1 and 2, with
  `owner = {org}/{project}` on Services and `{collection path}/{project}` on Server, where the
  collection path keeps a `tfs/` prefix when the remote has one; `fullPath = {owner}/{repo}`.
- **FR-5903**: The token MUST come from `AZURE_DEVOPS_TOKEN` alone and go as Basic auth
  (`:` + PAT). The token fix hint and the guide MUST list these PAT scopes: Code (Read & write),
  Build (Read & execute), Variable Groups (Read, create & manage), Secure Files (Read, create &
  manage), Environment (Read & manage), Pipeline Resources (Use & manage), Project and Team (Read &
  write). The definition's token rule MUST find the 84-character PAT shape with its `AZDO` signature
  (research R2), and the redactor MUST mask it.

### The client (ADR 0039's `GitPlatformClient`)

- **FR-5904**: Repositories and pull requests MUST work through the Git REST API at
  `api-version=7.1`; branch names lose and gain `refs/heads/`; the pull request's URL is
  `{repo webUrl}/pullrequest/{id}`.
- **FR-5905**: `restrictPipelineVariables` MUST `PATCH {project}/_apis/build/generalsettings` with
  `enforceSettableVar: true` and refuse (store nothing more) unless the reply, or a read after a
  refused change, shows it `true`.
- **FR-5906**: Secrets MUST live in one OpsCrew-owned variable group per environment,
  `opscrew-<environment>`, every value `isSecret`; an update MUST keep every other secret of the
  group. The deploy key (a value starting `-----BEGIN OPENSSH PRIVATE KEY-----`) MUST be a secure
  file, `opscrew-<environment>-ssh-key`, never a variable. `secretExists` and `deleteSecret` MUST
  look in both.
- **FR-5907**: `ensureEnvironment` MUST create the environment by API before the first run
  (research R5: auto-creation fails for a file pushed from outside); `environmentCapability` MUST
  say available on Services and probe the API on Server.
- **FR-5908**: A new optional client method, `ensurePipeline` (plan "Contract"), MUST create the
  pipeline definition for the file if none has its name, authorise the variable group, the secure
  file and the environment for that pipeline alone (no open access), and add a branch-control check
  allowing only the deploy branch on each of the three.
- **FR-5909**: `triggerPipeline` MUST start the pipeline its file names with `templateParameters`
  and `resources.repositories.self.refName`, never `variables`; `listPipelineRuns` MUST filter by
  branch (the Build API); `retryPipelineRun` MUST start a new run on the same branch with the old
  run's parameters; statuses MUST map as plan "Run statuses" says. `listRunners` MUST return none,
  and `createRunnerToken` and `deleteRunner` MUST refuse with US4 scenario 2's message.

### The pipeline (`@opscrew/iac-templates`)

- **FR-5910**: The rendered file MUST take only runtime parameters: `mode` (`values: [deploy,
  rollback]`) and `rollback_to` (a string). No value a person queueing a run could set reaches a
  script except through a step's `env:`, and no parameter or variable is ever written into a
  script's text.
- **FR-5911**: Every value that reaches the server's shell (the server's address, the registry's
  user and image, the built image's digest, `rollback_to`, the commit) MUST pass GitLab's guards
  (`safe_word`, `image_digest`, the rollback digest check) before anything changes.
- **FR-5912**: The deploy and the rollback MUST be deployment jobs in the environment, conditioned
  on `Build.SourceBranch` being the deploy branch; the rollback only when `mode` is `rollback`.
- **FR-5913**: Secrets MUST be mapped into the `env:` of only the steps that need them; the deploy
  key MUST come through `DownloadSecureFile@1`; steps that run the app's build or print the server's
  output MUST set `settableVariables: none`, and only the step that records the image digest may set
  that one variable.
- **FR-5914**: The jobs MUST run on `ubuntu-latest`, or on `cicd.pool` when the plan names one, and
  build with `docker` on the agent, log in to the user's registry with the group's registry user and
  token on the agent and, during the deploy only, on the server, logging out on exit.
- **FR-5915**: The image MUST be `<registryHost>/<repo>` (`-<key>` for a further app), lower-case,
  the same in the definition's `containerImage` and the pipeline.
- **FR-5916**: GitHub's, GitLab's, Forgejo's and Gitea's rendered files MUST stay byte for byte as
  before.

### The plan and provision

- **FR-5917**: `cicd.provider` MUST accept `azure-pipelines`, with `cicd.registry` one of `acr`
  (the default), `ghcr` or `docker-hub`, a required `cicd.registryHost` of the registry's shape
  (`<name>.azurecr.io[/<namespace>]`, `ghcr.io/<owner>`, `docker.io/<namespace>`), and an optional
  `cicd.pool`; previews and self-hosted runners MUST be refused as US4 says.
- **FR-5918**: Provision MUST read `OPSCREW_REGISTRY_USER` and `OPSCREW_REGISTRY_TOKEN` before any
  change, register the token with the redactor, and store both in the group.
- **FR-5919**: The secrets approval MUST name the project-wide effect of turning off queue-time
  variables and every resource `ensurePipeline` creates or authorises; provision MUST call
  `restrictPipelineVariables`, then `ensureEnvironment`, then `ensurePipeline`, then store the
  secrets.

### Docs

- **FR-5920**: `docs/guide/azure-devops.md` MUST cover setup, the PAT scopes and lifetime, the
  free-tier note (one free hosted job only after linking an Azure subscription), the registry, the
  project-wide setting, Server's agent pool, and v1's limits.

## Success Criteria *(mandatory)*

- **SC-5901**: Every client method passes against a fake of the REST API, including the
  read-modify-write of the variable group and the refusal paths.
- **SC-5902**: The registry's conformance tests pass with five platforms.
- **SC-5903**: The rendered guard script, run under `sh`, refuses every hostile value of US3 and
  reaches no stubbed `ssh` or `docker`.
- **SC-5904**: The other platforms' rendered files are unchanged (FR-5916).
- **SC-5905**: The founder's live pass on an Azure DevOps organisation with a PAT (plan "Live
  pass") deploys an example app, rolls it back, and shows a run from another branch reach none of
  OpsCrew's secrets.

## Out of scope

- Previews on pull requests (a Build validation branch policy; a follow-up).
- Registering self-hosted agents, and the localhost runner (ADR 0018), on Azure DevOps.
- Microsoft Entra tokens, service principals, managed identities and workload identity federation.
- A registry of Azure DevOps's own (it has none) and Azure Artifacts.
- Destroy's cleanup of the pipeline, group, secure file and environment (as on GitLab and Forgejo,
  destroy reads only GitHub today); the guide lists what to delete.
- Image retention, deploy tags and releases on the user's registry; OpsCrew's dashboard jobs file.
- The other project settings research R4 lists (`enforceJobAuthScope` and the rest); the guide
  recommends them.
- Detecting a missing hosted parallel job by API.
- A live test on an Azure DevOps Server (fakes only).

## Assumptions

- `api-version=7.1` on Services and Server; the environments and checks APIs at their documented
  preview versions (plan D2).
- The variable group update keeps a secret whose value is sent empty, as Azure DevOps's own web page
  needs it to (research R4 "to verify"); the client also re-sends what it wrote in the same run.
