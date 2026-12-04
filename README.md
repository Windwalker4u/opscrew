<p align="center">
  <img src="https://raw.githubusercontent.com/opscrew-hub/opscrew/main/.github/assets/opscrew-header.gif" alt="OpsCrew — Open-source AI DevOps CLI and MCP server for zero-downtime deployments to Hetzner, AWS, GCP, Azure, DigitalOcean, Docker, and your own VPS" width="100%">
</p>

# OpsCrew — Open-Source AI DevOps CLI & MCP Server

<p align="center">
  <a href="https://www.npmjs.com/package/opscrew"><img src="https://img.shields.io/npm/v/opscrew?label=npm" alt="OpsCrew on npm"></a>
  <a href="https://github.com/opscrew-hub/opscrew/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-Apache%202.0-blue.svg" alt="Apache 2.0 License"></a>
  <a href="https://docs.opscrew.dev"><img src="https://img.shields.io/badge/docs-docs.opscrew.dev-2ea44f" alt="OpsCrew Documentation"></a>
  <a href="https://github.com/opscrew-hub/opscrew/wiki"><img src="https://img.shields.io/badge/wiki-OpsCrew%20Wiki-8A2BE2" alt="OpsCrew GitHub Wiki"></a>
  <a href="https://opscrew.dev/blog/"><img src="https://img.shields.io/badge/blog-opscrew.dev-informational" alt="OpsCrew Blog"></a>
</p>

<p align="center">
  <a href="https://www.opensourcealternatives.to"><img src="https://www.opensourcealternatives.to/badge-osa.svg" alt="As seen on Open Source Alternatives"></a>
</p>

**Take any GitHub, GitLab, Gitea, Forgejo, or Azure DevOps repository to a hardened, zero-downtime production deployment on your own cloud or VPS—with plain OpenTofu/Terraform, Docker, Caddy/nginx, and CI/CD workflows committed directly to your repo.**

> **Status: alpha.** Tested live on Hetzner Cloud and Contabo, a server you already own, an existing Portainer, Cloudflare, GitHub Pages, a cPanel account, and an SFTP-only host. The other cloud server providers, Plesk, and DirectAdmin are tested against fakes only so far. Expect breaking changes before 1.0.

Full documentation: **[docs.opscrew.dev](https://docs.opscrew.dev)** · Wiki: **[GitHub Wiki](https://github.com/opscrew-hub/opscrew/wiki)** · Guides & benchmarks: **[opscrew.dev/blog](https://opscrew.dev/blog/)**

<p align="center">
  <img src="https://raw.githubusercontent.com/opscrew-hub/opscrew/main/.github/assets/opscrew-architecture.jpg" alt="OpsCrew end-to-end architecture diagram: from GitHub, GitLab, Gitea, or Forgejo through OpsCrew CLI, Claude Code, Codex, and MCP (scan, analyze, design, adapt, provision, verify, secure) to Hetzner, AWS, GCP, Azure, DigitalOcean, or your own VPS with zero lock-in" width="100%">
</p>

---

## Why OpsCrew? (Zero Lock-In Infrastructure in Your Repo)

OpsCrew is an open-source CLI, Claude Code plugin, OpenAI Codex plugin, and MCP server that automates DevOps and SecOps work for your app:

- **Reads how your app is built** (frameworks, services, and environment variables).
- **Asks only what it cannot infer** (traffic, budget, region, cloud provider, and domain).
- **Proposes architectures with estimated monthly cloud cost** before creating anything.
- **Opens pull requests / merge requests with plain files in your repo**—Dockerfiles, OpenTofu/Terraform, CI/CD workflows, security reports, and a runbook.
- **Provisions, hardens, and verifies** your server, domain, TLS, and CI/CD only after you approve the exact plan.

**Zero lock-in:** There is no control-plane server to maintain and no proprietary runtime. Delete OpsCrew at any time and your production deployment keeps running unchanged.

**Free security scanner (no AI required):** Run `npx opscrew scan` at any time to check your repository for leaked secrets, exposed Supabase/Firebase data, and risky configuration.

---

## Hosted Dashboard (Optional Web UI)

The OpsCrew CLI is free and open source (Apache-2.0). If you want a shared web UI across projects and teams—with **Overview, Alerts, Drift & Security checks, Approvals, and Cloud Spend forecasts**—OpsCrew also offers an optional hosted dashboard ([pricing & plans](https://opscrew.dev/pricing/)).

https://github.com/user-attachments/assets/fdc8e119-b5ca-4db2-8d8d-fbdfdefa5ec2

---

## Supported Clouds, Git Platforms & Edge Proxies

### Cloud VPS & Managed Cloud Providers
- **Cloud VPS (built-in):** <!-- opscrew:generated readme-clouds -->[Hetzner Cloud](https://docs.opscrew.dev/hetzner/), [DigitalOcean](https://docs.opscrew.dev/digitalocean/), [Contabo](https://docs.opscrew.dev/contabo/), [OVHcloud](https://docs.opscrew.dev/ovhcloud/), [Kamatera](https://docs.opscrew.dev/kamatera/), [Akamai Cloud (Linode)](https://docs.opscrew.dev/linode/), [Vultr](https://docs.opscrew.dev/vultr/), [Scaleway](https://docs.opscrew.dev/scaleway/), [UpCloud](https://docs.opscrew.dev/upcloud/), and [IONOS Cloud](https://docs.opscrew.dev/ionos/)<!-- /opscrew:generated -->.
- **AWS, Google Cloud & Azure (official provider plugins):** Install with `npx opscrew plugin add aws`, `gcp`, or `azure` for managed services and OpenTofu HCL—including [AWS](https://docs.opscrew.dev/aws/) (Lambda Web Functions, Lightsail Containers, ECS Fargate, EC2 + Docker Compose, RDS, ElastiCache Valkey, S3 + CloudFront, CloudWatch), [Google Cloud (GCP)](https://docs.opscrew.dev/gcp/), and [Microsoft Azure](https://docs.opscrew.dev/azure/).
- **Self-hosted & local targets:** [A VPS you already own](https://docs.opscrew.dev/own-server/), [home hosting](https://docs.opscrew.dev/home-hosting/), [an existing Portainer](https://docs.opscrew.dev/portainer-target/) (or let OpsCrew install [Portainer](https://docs.opscrew.dev/portainer/)), and [your own computer's Docker stack](https://docs.opscrew.dev/localhost/).
- **Serverless, static & shared hosting:** [Cloudflare](https://docs.opscrew.dev/cloudflare-hosting/), [GitHub Pages](https://docs.opscrew.dev/github-pages/), and [cPanel, Plesk, DirectAdmin, or SFTP-only](https://docs.opscrew.dev/hosting-accounts/) hosting accounts.
- **Machine-readable provider & pricing catalog:** Run `npx opscrew providers --json` for a deterministic catalog of providers, regions, server sizes, and built-in prices.

### Git Platforms & CI/CD
- **[GitHub](https://docs.opscrew.dev/when-deploys-run/)** (GitHub Actions, GHCR, PR previews)
- **[GitLab](https://docs.opscrew.dev/gitlab/)** (GitLab.com & self-managed GitLab, `.gitlab-ci.yml`, GitLab Container Registry, merge-request previews, self-hosted GitLab Runners)
- **[Gitea](https://docs.opscrew.dev/gitea/)** (including [self-hosted Gitea provisioning](https://docs.opscrew.dev/gitea-self-hosted/)) and **[Forgejo](https://docs.opscrew.dev/forgejo/)**
- **[Azure DevOps](https://docs.opscrew.dev/azure-devops/)** (Azure DevOps Services & Server, Azure Pipelines, your own container registry)
- Optional **[self-hosted runners](https://docs.opscrew.dev/runners/)** to run builds and deploys on your own server or workstation

### Edge Proxies & DNS
- **[Cloudflare](https://docs.opscrew.dev/cloudflare/)** (DNS, multi-app zones, origin protection, and [account migration](https://docs.opscrew.dev/cloudflare-move/))
- **[Bunny.net](https://docs.opscrew.dev/bunny/)**, **[Gcore](https://docs.opscrew.dev/gcore/)**, and **[Fastly](https://docs.opscrew.dev/fastly/)** edge proxies and DNS

---

## Key Features

### Zero-Downtime Docker Deploys & Instant Rollbacks
<p align="center">
  <img src="https://raw.githubusercontent.com/opscrew-hub/opscrew/main/.github/assets/opscrew-zero-downtime-deploy-flow.jpg" alt="OpsCrew zero-downtime deploy flow diagram with kamal-proxy behind Caddy: one-off DB migrations, 60-second health check on the new copy, 30-second draining of the old copy, and external domain verification with automatic rollback by image digest" width="100%">
</p>

- **[Zero-downtime deployments](https://docs.opscrew.dev/zero-downtime/):** Uses `kamal-proxy` behind Caddy (or nginx / OpenLiteSpeed) so a broken release never receives traffic, with one-off release migrations and external domain verification.
- **[Instant rollbacks](https://docs.opscrew.dev/rollback/):** `npx opscrew rollback` puts the previous image back by digest with no rebuild and pauses deploys until you resume them.
- **[Language-aware container builds](https://docs.opscrew.dev/builders/):** Non-root, pinned images via OpsCrew Dockerfiles, Buildpacks, Railpack, or your own Dockerfile.
- **[Image supply chain](https://docs.opscrew.dev/supply-chain/):** SBOM, provenance, optional signing, Dependabot, and deploy tags.
- **[Reverse proxy](https://docs.opscrew.dev/reverse-proxy/):** Caddy, nginx, or OpenLiteSpeed with custom rules.

### Multi-Server Scaling, Monorepos & Environments
- **[Scaling across servers](https://docs.opscrew.dev/scaling/):** Scale web and worker replicas horizontally across multiple servers.
- **[Split placement](https://docs.opscrew.dev/split-placement/):** Place a database or heavy service on its own dedicated server.
- **[Monorepos & shared servers](https://docs.opscrew.dev/several-apps/):** Deploy [several apps from one repository](https://docs.opscrew.dev/several-apps/) or run [a second app on another app's server](https://docs.opscrew.dev/shared-server/).
- **[Environments & PR previews](https://docs.opscrew.dev/environments/):** Promote the same tested container image across `dev`, `staging`, and `prod`, plus automatic [pull request previews](https://docs.opscrew.dev/previews/).

### Automated Server Hardening, Private Networking & SecOps
- **[Server hardening & deeper checks](https://docs.opscrew.dev/security/):** Firewall, SSH hardening, security reports, and [deeper security checks](https://docs.opscrew.dev/deeper-checks/).
- **[Private networking & zero public SSH](https://docs.opscrew.dev/private-network/):** Put [your devices on a private network](https://docs.opscrew.dev/private-network/), [close public SSH](https://docs.opscrew.dev/public-ssh/), and [reach your production database securely from your device](https://docs.opscrew.dev/database-access/).
- **[Cloudflare origin protection](https://docs.opscrew.dev/origin-protection/)** and **[TLS certificates & CAA](https://docs.opscrew.dev/tls-and-caa/)**.
- **[Secrets recovery](https://docs.opscrew.dev/secrets-recovery/)** (`secrets.sops.json`) and **[credential rotation](https://docs.opscrew.dev/credential-rotation/)** (`npx opscrew rotate`).

### Databases, Queues, Self-Hosted Monitoring & Backups
- **[Databases & storage](https://docs.opscrew.dev/databases/):** PostgreSQL, MySQL, MariaDB, MongoDB, SQLite, plus [object storage](https://docs.opscrew.dev/object-storage/) (Cloudflare R2, DigitalOcean Spaces, Hetzner Object Storage, Garage).
- **[Workers, brokers & search](https://docs.opscrew.dev/components/):** [Workers & cron jobs](https://docs.opscrew.dev/workers-and-cron/), [Valkey, Redis 8, Dragonfly, RabbitMQ, NATS, Kafka, Redpanda](https://docs.opscrew.dev/brokers/), and [OpenSearch, Elasticsearch, Meilisearch, Typesense, ClickHouse, Neo4j](https://docs.opscrew.dev/search-and-analytics/).
- **[Self-hosted monitoring (Prometheus, Loki & Grafana)](https://docs.opscrew.dev/monitoring/):** Private metrics and searchable logs on your own servers, alongside free [Grafana Cloud](https://docs.opscrew.dev/grafana-cloud/), [Beszel](https://docs.opscrew.dev/beszel/), [scheduled alerts](https://docs.opscrew.dev/alerts/) (Slack, Discord, ntfy), and the [OpsCrew server agent](https://docs.opscrew.dev/server-agent/) for live dashboard logs.
- **[Snapshots & restores](https://docs.opscrew.dev/snapshots/):** Create and restore server snapshots directly from OpsCrew.

---

## Quickstart: Deploy from Git to Production

**Prerequisites:** Node.js 22.9+, `git`, OpenTofu or Terraform, a Git repository (GitHub, GitLab, Gitea, Forgejo, or Azure DevOps), and your cloud provider's API token. Add `CLOUDFLARE_API_TOKEN` for custom domain DNS and a Git token (`GITHUB_TOKEN` / `gh`, or `GITLAB_TOKEN` / `glab`). An LLM key ([`ANTHROPIC_API_KEY`, `OPENAI_API_KEY` or `GEMINI_API_KEY`, or an open model on your own server](https://docs.opscrew.dev/ai-models/)) is **optional**—pass `--no-ai` to `analyze` and `adapt` to run completely free without AI.

Run these in your app's repository, in order:

```bash
npx opscrew init       # Check tools/tokens and add .opscrew/ to .gitignore (free)
npx opscrew analyze    # Detect frameworks, services, and env vars (free with --no-ai)
npx opscrew interview  # Answer traffic, budget, region, provider, and domain questions (free)
npx opscrew design     # Propose architectures with estimated monthly cloud cost (free)
npx opscrew adapt      # Open a PR/MR preparing Dockerfile, .dockerignore, .env.example & /api/health
# Merge the adapt PR/MR, then: git checkout main && git pull
npx opscrew provision  # Approve the exact infra plan, create the server, and open the deploy PR/MR
npx opscrew verify     # Check that the app is up, healthy, and served over TLS (free)
npx opscrew secure     # Audit server hardening and write the security report (free)
```

To install once instead of fetching with `npx` each time, run `npm install -g opscrew`, then `opscrew init`, `opscrew analyze`, and so on.

### What OpsCrew Adds to Your Repository

Everything OpsCrew generates is a plain file you can read, edit, and keep:

```text
your-app/
├── Dockerfile                          # Your app's image, when OpsCrew writes one
├── .github/workflows/                  # (or .gitlab-ci.yml / Gitea / Forgejo workflows)
│   ├── opscrew-deploy.yml              # Zero-downtime deploy workflow
│   └── opscrew-check.yml               # Scheduled uptime, TLS & disk check
└── opscrew/
    ├── architecture.json               # Detected stack & services (ARCHITECTURE.md for humans)
    ├── plan.yaml                       # The deployment plan you approved
    ├── infra/prod/                     # Server, firewall & DNS as OpenTofu code
    ├── runtime/compose.yaml            # Production containers & reverse proxy
    ├── secrets.sops.json               # Encrypted recovery copy of your secrets
    ├── SECURITY_REPORT.md              # Latest hardening & security audit
    └── RUNBOOK.md                      # How to reach, back up & remove the deployment
```

---

## Use OpsCrew in Claude Code, OpenAI Codex, Cursor & VS Code (MCP Server)

OpsCrew runs the same approval-gated workflow directly inside your AI coding assistant:

- **Claude Code plugin:**
  ```text
  /plugin marketplace add opscrew-hub/opscrew
  /plugin install opscrew@opscrew
  ```
  See the [Claude Code plugin guide](https://docs.opscrew.dev/claude-code-plugin/) and [plugin README](https://github.com/opscrew-hub/opscrew/tree/main/plugin).
- **OpenAI Codex plugin (Codex CLI & ChatGPT desktop app):**
  ```bash
  codex plugin marketplace add opscrew-hub/opscrew
  codex plugin add opscrew@opscrew
  ```
  See the [Codex plugin guide](https://docs.opscrew.dev/codex-plugin/).
- **Gemini CLI extension (from OpsCrew 0.2.14):**
  ```bash
  gemini extensions install https://github.com/opscrew-hub/opscrew --ref v<version>
  ```
  See the [Gemini CLI guide](https://docs.opscrew.dev/gemini-cli/).
- **MCP server (Claude Code, Claude Desktop, Codex, Cursor, and VS Code at once):**
  ```bash
  npx opscrew mcp install
  ```
  See [OpsCrew in other AI apps](https://docs.opscrew.dev/mcp-clients/).

---

## How OpsCrew Compares

| Capability | OpsCrew | Coolify / Dokploy | Kamal | Vercel / Render |
| --- | --- | --- | --- | --- |
| **Control-plane server required** | No (runs locally / CI) | Yes (always-on UI server) | No (CLI over SSH) | Managed by vendor |
| **Plain IaC & CI/CD in your repo** | Yes (OpenTofu + CI workflows) | Managed in panel DB | Config YAML only | Platform-managed |
| **Clouds & Git forges** | 10 clouds + GitHub/GitLab/Gitea/Forgejo/Azure DevOps | Any VPS + Git | Any VPS | Vendor cloud |
| **Zero-downtime deploys** | Built-in (`kamal-proxy` + Caddy/nginx) | Built-in | Built-in (`kamal-proxy`) | Built-in |
| **Server hardening & secret scan** | Built-in (`opscrew scan` / `secure`) | Basic | Manual | Managed |
| **Native Claude Code, Codex & MCP** | Yes | No | No | Partial |
| **Lock-in if you stop using it** | None (your infra keeps running) | Medium (panel manages stack) | Low | High |

See the full breakdown in the Wiki: **[OpsCrew vs Coolify, Dokploy, Kamal, Vercel & Heroku](https://github.com/opscrew-hub/opscrew/wiki/OpsCrew-vs-Coolify-Dokploy-Kamal-and-Vercel)**.

---

## After the First Deploy

- **Logs & resource figures:** `npx opscrew logs --follow` and `npx opscrew status` ([guide](https://docs.opscrew.dev/logs-and-status/)).
- **Drift detection:** `npx opscrew drift` checks whether generated infrastructure files match your committed `plan.yaml`.
- **Size, cost & upkeep advice:** `npx opscrew advise` checks whether your servers are right-sized and what could cost less ([guide](https://docs.opscrew.dev/advise/)).
- **Change one value:** `npx opscrew values set --env <env> NAME` updates a value from stdin without a full provision ([guide](https://docs.opscrew.dev/environments/#changing-one-value)).
- **Move to another cloud provider:** `npx opscrew retarget --to <provider>` builds the new server alongside the old one, copies the database, switches DNS, and deletes the old server only when you run `opscrew retarget --finish` ([guide](https://docs.opscrew.dev/retarget/)).
- **Domains & Cloudflare:** `npx opscrew domain buy <domain>`, `npx opscrew domain connect <domain>` ([domains guide](https://docs.opscrew.dev/domains/)), several apps under one domain ([Cloudflare guide](https://docs.opscrew.dev/cloudflare/)), and `npx opscrew cloudflare move --to <account>` ([account move guide](https://docs.opscrew.dev/cloudflare-move/)).
- **Destroy infrastructure:** `npx opscrew destroy` deletes the deployment's infrastructure after confirmation and can take a snapshot.
- **Failed deploy recovery:** [When a deploy fails, and how to recover](https://docs.opscrew.dev/when-a-deploy-fails/).

---

## Wiki, Guides & Tutorials

### OpsCrew GitHub Wiki
- **[Wiki Home](https://github.com/opscrew-hub/opscrew/wiki)** — Architecture overview & quick index
- **[Getting Started & Full CLI Reference](https://github.com/opscrew-hub/opscrew/wiki/Getting-Started-and-CLI-Reference)** — 7-step workflow, all 23 CLI commands & repo layout
- **[Cloud Providers & Hosting Targets](https://github.com/opscrew-hub/opscrew/wiki/Cloud-Providers-and-Hosting-Targets)** — Cloud VPS providers, AWS, GCP & Azure, Own VPS, Home Hosting & Portainer
- **[Git Platforms, CI/CD & Edge Proxies](https://github.com/opscrew-hub/opscrew/wiki/Git-Platforms-CI-CD-and-Edge-Proxies)** — GitHub, GitLab, Gitea, Forgejo, Azure DevOps, runners & Cloudflare/Bunny/Gcore/Fastly
- **[Zero-Downtime Deployments & Rollbacks](https://github.com/opscrew-hub/opscrew/wiki/Zero-Downtime-Deployments-and-Rollbacks)** — `kamal-proxy` + Caddy/nginx switch, migrations & digest rollbacks
- **[Security Hardening & Private Networking](https://github.com/opscrew-hub/opscrew/wiki/Security-Hardening-and-Private-Networking)** — Free `opscrew scan`, SSH/`fail2ban`, WireGuard, SOPS & credential rotation
- **[AI Assistants: Claude Code, Codex & MCP](https://github.com/opscrew-hub/opscrew/wiki/AI-Assistants-Claude-Code-Codex-and-MCP)** — Plugins & `npx opscrew mcp install` for Claude, Codex, Cursor & VS Code
- **[Scaling, Databases & Self-Hosted Monitoring](https://github.com/opscrew-hub/opscrew/wiki/Scaling-Databases-and-Self-Hosted-Monitoring)** — Multi-server scaling, split placement, Prometheus/Loki/Grafana & snapshots
- **[OpsCrew vs Coolify, Dokploy, Kamal & Vercel](https://github.com/opscrew-hub/opscrew/wiki/OpsCrew-vs-Coolify-Dokploy-Kamal-and-Vercel)** — Objective architecture comparison & migration paths
- **[FAQ & Troubleshooting](https://github.com/opscrew-hub/opscrew/wiki/FAQ-and-Troubleshooting)** — Free `--no-ai` mode, zero lock-in, drift checks & failed deploy recovery

### Engineering Blog & Full Docs
- [How to deploy a web app to a VPS: the complete guide](https://opscrew.dev/blog/deploy-web-app-to-a-vps/)
- [Zero-downtime deployment with Docker Compose (tested)](https://opscrew.dev/blog/zero-downtime-deployment-docker-compose/)
- [Deploy Next.js to a VPS with Docker and HTTPS](https://opscrew.dev/blog/deploy-nextjs-to-a-vps/)
- [Migrate a Heroku app and its Postgres database to a VPS](https://opscrew.dev/blog/migrate-heroku-app-to-a-vps/)
- [Full documentation index (`docs.opscrew.dev`)](https://docs.opscrew.dev/)

---

## Frequently Asked Questions

**Can I use OpsCrew without an AI API key?**  
Yes. `npx opscrew scan`, `init`, `interview`, `design`, `provision`, `verify`, `secure`, `logs`, `status`, `drift`, and `rollback` are free and require no LLM key. Pass `--no-ai` to `analyze` and `adapt` to run without an AI model.

**What happens if I uninstall OpsCrew?**  
Nothing breaks. Everything OpsCrew creates—OpenTofu/Terraform files, Docker configuration, Caddy/nginx config, and CI/CD workflows—lives as plain files in your repository on your own cloud account.

**Does OpsCrew work with GitLab, Gitea, or AWS/GCP/Azure?**  
Yes. OpsCrew supports GitHub, GitLab (cloud and self-managed), Gitea, Forgejo, and Azure DevOps (Services and Server) natively, and supports AWS, Google Cloud, and Azure via official provider plugins (`npx opscrew plugin add aws|gcp|azure`).

**Is OpsCrew a self-hosted PaaS like Coolify or Dokploy?**  
No. Instead of running a permanent management server, OpsCrew generates standard infrastructure-as-code and CI/CD workflows directly in your Git repository, then uses `kamal-proxy` behind Caddy or nginx for zero-downtime releases.

---

## Development

Requirements: the tools from the Quickstart, plus `pnpm` 10+.

```bash
pnpm install
pnpm check                     # lint + typecheck + test
node scripts/pack-smoke.mjs    # build, pack the CLI and run the tarball with npx in an empty folder
```

Specifications live in `specs/` and the project constitution in `.specify/memory/constitution.md`.

## License

Apache-2.0 (see [`LICENSE`](LICENSE)). Anything primarily useful to an individual developer stays free.

OpsCrew uses Claude by Anthropic. Powered by Claude.
