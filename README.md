<p align="center">
  <img src="https://raw.githubusercontent.com/opscrew-hub/opscrew/main/.github/assets/opscrew-header.png" alt="OpsCrew — Open-source AI DevOps CLI and MCP server for zero-downtime deployments to Hetzner, DigitalOcean, Docker, and your own VPS" width="100%">
</p>

# OpsCrew — Open-Source AI DevOps CLI & MCP Server

<p align="center">
  <a href="https://www.npmjs.com/package/opscrew"><img src="https://img.shields.io/npm/v/opscrew?label=npm" alt="OpsCrew on npm"></a>
  <a href="https://github.com/opscrew-hub/opscrew/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-Apache%202.0-blue.svg" alt="Apache 2.0 License"></a>
  <a href="https://docs.opscrew.dev"><img src="https://img.shields.io/badge/docs-docs.opscrew.dev-2ea44f" alt="OpsCrew Documentation"></a>
  <a href="https://opscrew.dev/blog/"><img src="https://img.shields.io/badge/blog-opscrew.dev-informational" alt="OpsCrew Blog"></a>
</p>

**Take any GitHub repository to a hardened, zero-downtime production deployment on your own cloud or VPS—with plain OpenTofu/Terraform, Docker, Caddy, and GitHub Actions committed directly to your repo.**

> **Status: alpha.** Tested live on Hetzner Cloud, Contabo, a server you already own, an existing Portainer, Cloudflare, GitHub Pages, a cPanel account, and an SFTP-only host. DigitalOcean, OVHcloud, Kamatera, Plesk, and DirectAdmin are tested against fakes only so far. Expect breaking changes before 1.0.

Full documentation: **[docs.opscrew.dev](https://docs.opscrew.dev)** · Guides & benchmarks: **[opscrew.dev/blog](https://opscrew.dev/blog/)**

---

## Why OpsCrew? (Zero Lock-In Infrastructure in Your Repo)

OpsCrew is an open-source CLI, Claude Code plugin, and MCP server that automates DevOps and SecOps work for your app:

- **Reads how your app is built** (frameworks, services, and environment variables).
- **Asks only what it cannot infer** (traffic, budget, region, cloud provider, and domain).
- **Proposes architectures with estimated monthly cloud cost** before creating anything.
- **Opens pull requests with plain files in your repo**—Dockerfiles, OpenTofu/Terraform, GitHub Actions workflows, security reports, and a runbook.
- **Provisions, hardens, and verifies** your server, domain, TLS, and CI/CD only after you approve the exact plan.

**Zero lock-in:** There is no control-plane server to maintain and no proprietary runtime. Delete OpsCrew at any time and your production deployment keeps running unchanged.

**Free security scanner (no AI required):** Run `npx opscrew scan` at any time to check your repository for leaked secrets, exposed Supabase/Firebase data, and risky configuration.

---

## Supported Cloud Providers & Hosting Targets

Deploy to the cloud or server you already prefer:

- **Cloud VPS providers:** [Hetzner Cloud](https://docs.opscrew.dev/hetzner/), [DigitalOcean](https://docs.opscrew.dev/digitalocean/), [Contabo](https://docs.opscrew.dev/contabo/), [OVHcloud](https://docs.opscrew.dev/ovhcloud/), and [Kamatera](https://docs.opscrew.dev/kamatera/) *(AWS, Google Cloud, and Azure come next)*.
- **Bring your own server:** [Deploy to a VPS you already own](https://docs.opscrew.dev/own-server/), shared across multiple OpsCrew apps if you like.
- **Portainer:** [Deploy to an existing Portainer](https://docs.opscrew.dev/portainer-target/) (for example on a NAS), or let OpsCrew add [Portainer](https://docs.opscrew.dev/portainer/) as a web UI for your containers.
- **Local production stack:** [Run the full production stack on your own computer](https://docs.opscrew.dev/localhost/) in Docker—no server, cloud account, or domain needed.
- **Serverless & static hosting:** [Cloudflare](https://docs.opscrew.dev/cloudflare-hosting/) (static and server-rendered sites, free for static files) and [GitHub Pages](https://docs.opscrew.dev/github-pages/) (static sites in public repositories).
- **Shared hosting:** [cPanel, Plesk, DirectAdmin, or SFTP-only](https://docs.opscrew.dev/hosting-accounts/) for static sites and PHP apps. With a panel, no account credential goes to GitHub.

One app can span multiple environments ([dev, staging, and prod](https://docs.opscrew.dev/environments/)) promoting the same tested image unchanged, plus automatic [pull request preview environments](https://docs.opscrew.dev/previews/) and optional [self-hosted runners](https://docs.opscrew.dev/runners/). DNS goes through Cloudflare optionally.

---

## Key Features

### Zero-Downtime Docker Deploys & Instant Rollbacks
- **[Zero-downtime deployments](https://docs.opscrew.dev/zero-downtime/):** Uses `kamal-proxy` behind Caddy (or nginx / OpenLiteSpeed) so a broken release never receives traffic, with one-off release migrations and external domain verification.
- **[Instant rollbacks](https://docs.opscrew.dev/rollback/):** `npx opscrew rollback` puts the previous version back with no rebuild and pauses deploys until you resume them.
- **[Language-aware container builds](https://docs.opscrew.dev/builders/):** Non-root, pinned images chosen per language (OpsCrew Dockerfiles, Buildpacks, Railpack, or your own Dockerfile).
- **[Image supply chain](https://docs.opscrew.dev/supply-chain/):** SBOM, provenance, optional signing, Dependabot, and deploy tags.
- **[Reverse proxy](https://docs.opscrew.dev/reverse-proxy/):** Caddy, nginx, or OpenLiteSpeed with your own rules.

### Automated Server Hardening & SecOps
- **[Server hardening & verification](https://docs.opscrew.dev/security/):** What OpsCrew sets up and checks, plus [deeper checks](https://docs.opscrew.dev/deeper-checks/).
- **[Cloudflare origin protection](https://docs.opscrew.dev/origin-protection/):** Ensures only Cloudflare reaches your server.
- **[TLS certificates & CAA](https://docs.opscrew.dev/tls-and-caa/)** configured and verified automatically.
- **[Secrets recovery](https://docs.opscrew.dev/secrets-recovery/)** and **[credential rotation](https://docs.opscrew.dev/credential-rotation/):** `npx opscrew rotate` lists every password, key, and token OpsCrew made with its age, and replaces one without breaking the app.

### Databases, Workers, Queues & Free Monitoring
- **[Databases](https://docs.opscrew.dev/databases/):** PostgreSQL, MySQL, MariaDB, MongoDB, and SQLite.
- **[Workers & cron jobs](https://docs.opscrew.dev/workers-and-cron/):** Background jobs and schedules from your app's own image, with per-component memory limits and cost breakdown ([components](https://docs.opscrew.dev/components/)).
- **[Object storage](https://docs.opscrew.dev/object-storage/):** Cloudflare R2, DigitalOcean Spaces, Hetzner Object Storage, or Garage, priced side by side.
- **[Message brokers & search](https://docs.opscrew.dev/brokers/):** Valkey (or Redis 8 or Dragonfly), RabbitMQ, NATS, Kafka, Redpanda, OpenSearch, Elasticsearch, Meilisearch, Typesense, ClickHouse, and Neo4j ([search & analytics](https://docs.opscrew.dev/search-and-analytics/)).
- **[Logs, status & free alerts](https://docs.opscrew.dev/logs-and-status/):** `opscrew logs` and `opscrew status` on every target (secrets masked), scheduled GitHub Actions [alerts](https://docs.opscrew.dev/alerts/) (issue + optional Slack, Discord, or ntfy), plus opt-in [Beszel](https://docs.opscrew.dev/beszel/) and [Grafana Cloud](https://docs.opscrew.dev/grafana-cloud/).

---

## Quickstart: Deploy from GitHub to Production

**Prerequisites:** Node.js 22.9+, `git`, OpenTofu or Terraform, a GitHub repository with your app, and your cloud provider's API token ([Hetzner Cloud](https://docs.opscrew.dev/hetzner/), [DigitalOcean](https://docs.opscrew.dev/digitalocean/), [Contabo](https://docs.opscrew.dev/contabo/), [OVHcloud](https://docs.opscrew.dev/ovhcloud/), or [Kamatera](https://docs.opscrew.dev/kamatera/)). For a custom domain, add `CLOUDFLARE_API_TOKEN` and a domain whose DNS is on Cloudflare. A GitHub token (`GITHUB_TOKEN`, or a logged-in `gh`) lets OpsCrew open pull requests and set deploy secrets. A model ([`ANTHROPIC_API_KEY` or `OPENAI_API_KEY`](https://docs.opscrew.dev/ai-models/)) is **optional**: pass `--no-ai` to `analyze` and `adapt` to run without one.

Run these in your app's repository, in order:

```bash
npx opscrew init       # Check tools/tokens and add .opscrew/ to .gitignore (free)
npx opscrew analyze    # Detect frameworks, services, and env vars (free with --no-ai)
npx opscrew interview  # Answer traffic, budget, region, provider, and domain questions (free)
npx opscrew design     # Propose architectures with estimated monthly cloud cost (free)
npx opscrew adapt      # Open a PR preparing Dockerfile, .dockerignore, .env.example & /api/health
# Merge the adapt PR, then: git checkout main && git pull
npx opscrew provision  # Approve the exact infra plan, create the server, and open the deploy PR
npx opscrew verify     # Check that the app is up, healthy, and served over TLS (free)
npx opscrew secure     # Audit server hardening and write the security report (free)
```

To install once instead of fetching with `npx` each time, run `npm install -g opscrew`, then `opscrew init`, `opscrew analyze`, and so on.

---

## Use OpsCrew in Claude Code, Cursor, Codex & VS Code (MCP Server)

OpsCrew runs the same approval-gated steps directly from your AI coding assistant:

- **Claude Code plugin:**
  ```text
  /plugin marketplace add opscrew-hub/opscrew
  /plugin install opscrew@opscrew
  ```
  See the [Claude Code plugin guide](https://docs.opscrew.dev/claude-code-plugin/) and [plugin README](https://github.com/opscrew-hub/opscrew/tree/main/plugin).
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
| **Plain IaC & CI/CD in your repo** | Yes (OpenTofu + GitHub Actions) | Managed in panel DB | Config YAML only | Platform-managed |
| **Zero-downtime deploys** | Built-in (`kamal-proxy` + Caddy) | Built-in | Built-in (`kamal-proxy`) | Built-in |
| **Server hardening & secret scan** | Built-in (`opscrew scan` / `secure`) | Basic | Manual | Managed |
| **Native Claude Code plugin & MCP** | Yes | No | No | Partial |
| **Lock-in if you stop using it** | None (your infra keeps running) | Medium (panel manages stack) | Low | High |

---

## After the First Deploy

- **Logs & resource figures:** `npx opscrew logs` (`--follow` for new lines) and `npx opscrew status` ([guide](https://docs.opscrew.dev/logs-and-status/)).
- **Size, cost & upkeep advice:** `npx opscrew advise` checks whether your servers are right-sized and what could cost less ([guide](https://docs.opscrew.dev/advise/)).
- **Change one value:** `npx opscrew values set --env <env> NAME` updates a value from stdin without a full provision ([guide](https://docs.opscrew.dev/environments/#changing-one-value)).
- **Move to another cloud provider:** `npx opscrew retarget --to <provider>` builds the new server alongside the old one, copies the database, switches DNS, and deletes the old server only when you run `opscrew retarget --finish` ([guide](https://docs.opscrew.dev/retarget/)).
- **Domains & Cloudflare:** `npx opscrew domain buy <domain>`, `npx opscrew domain connect <domain>` ([domains guide](https://docs.opscrew.dev/domains/)), several apps under one domain ([Cloudflare guide](https://docs.opscrew.dev/cloudflare/)), and `npx opscrew cloudflare move --to <account>` ([account move guide](https://docs.opscrew.dev/cloudflare-move/)).
- **Destroy infrastructure:** `npx opscrew destroy` deletes the deployment's infrastructure after confirmation and can take a snapshot.
- **Failed deploy recovery:** [When a deploy fails, and how to recover](https://docs.opscrew.dev/when-a-deploy-fails/).

---

## Guides & Tutorials

- [How to deploy a web app to a VPS: the complete guide](https://opscrew.dev/blog/deploy-web-app-to-a-vps/)
- [Zero-downtime deployment with Docker Compose (tested)](https://opscrew.dev/blog/zero-downtime-deployment-docker-compose/)
- [Deploy Next.js to a VPS with Docker and HTTPS](https://opscrew.dev/blog/deploy-nextjs-to-a-vps/)
- [Migrate a Heroku app and its Postgres database to a VPS](https://opscrew.dev/blog/migrate-heroku-app-to-a-vps/)
- [Full documentation index](https://docs.opscrew.dev/)

---

## Frequently Asked Questions

**Can I use OpsCrew without an AI API key?**  
Yes. `npx opscrew scan`, `init`, `interview`, `design`, `provision`, `verify`, `secure`, `logs`, `status`, and `rollback` are free and do not require an LLM key. Pass `--no-ai` to `analyze` and `adapt` to run without an AI model.

**What happens if I uninstall OpsCrew?**  
Nothing breaks. Everything OpsCrew creates—OpenTofu/Terraform files, Docker configuration, Caddy/nginx config, and GitHub Actions workflows—lives as plain files in your repository on your own cloud account.

**Is OpsCrew a self-hosted PaaS like Coolify or Dokploy?**  
No. Instead of running a permanent management server, OpsCrew generates standard infrastructure-as-code and CI/CD workflows directly in your Git repository, then uses `kamal-proxy` behind Caddy for zero-downtime releases.

**Which languages and frameworks are supported?**  
OpsCrew detects and builds Node.js / Next.js, Python, Go, PHP, static sites, and any app with a custom Dockerfile, Buildpacks, or Railpack.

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
