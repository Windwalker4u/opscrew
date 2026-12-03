# Research: Scaling Phase 2 — Managed Cloud Load Balancers, Canary Rollouts, Autoscaling Recipes & Crash-Loop Auto-Rollback (Feature 058)

**Date:** 2026-12-03 | **Issue:** `#84` | **Builds on:** Feature `033` Phase 1 (`specs/033-scaling/research.md`), Constitution `1.13.0` (Principle I).
**Honesty rule:** Every API, Terraform resource, CLI command, and pricing figure below cites official provider documentation or pinned upstream source (`basecamp/kamal-proxy` `v0.10.2`) verified on **2026-12-03**. Any provider-specific boot-time or price figure that depends on live benchmarks or region/VAT is explicitly marked.

---

## R1. Managed Cloud Load Balancers (Terraform / OpenTofu Common Dialect)

OpsCrew already pins these official Terraform/OpenTofu providers:
- `hetznercloud/hcloud` `~> 1.70`
- `digitalocean/digitalocean` `~> 2.50`
- `ovh/ovh` (native OVHcloud provider)
- `cloudflare/cloudflare` `~> 5.27`

All vendored modules must stay within the Terraform >= 1.6 / OpenTofu >= 1.6 common dialect (Constitution III).

### 1. Hetzner Cloud Load Balancer (`kind: "provider"` on `hetzner`)
- **Resources (`hetznercloud/hcloud`):**
  - `hcloud_managed_certificate`: Hetzner-managed Let's Encrypt certificate covering `var.domains` (`[domain]` or `[domain, "www." + domain]`).
  - `hcloud_network`, `hcloud_network_subnet`, `hcloud_server_network`, `hcloud_load_balancer_network` — private Hetzner network (`10.10.0.0/16`, subnet `10.10.1.0/24`, distinct from WireGuard `10.200.0.0/13`) with deterministic private IPs (`10.10.1.2` for LB, `10.10.1.10+` for web servers) so web copies keep `web = false` on their public firewall and receive LB traffic privately (`use_private_ip = true`).
  - `hcloud_load_balancer` (`name`, `load_balancer_type` = `"lb11"` | `"lb21"` | `"lb31"`, `location`, `algorithm { type = "round_robin" | "least_connections" }`, `labels`).
  - `hcloud_load_balancer_service` (`protocol = "https"`, `listen_port = 443`, `destination_port = 18090`, `http { certificates = [hcloud_managed_certificate.app.id], redirect_http = true }`, `health_check { protocol = "http", port = 18090, http { domain = var.domains[0], path = var.health_path, status_codes = ["2??"], tls = false } }` — probes `plan.app.healthPath` over plain HTTP to each web server's `app-proxy:18090`).
  - `hcloud_load_balancer_target` (`type = "server"`, `use_private_ip = true`).
- **TLS & front server:** TLS ends at the load balancer with Hetzner's managed Let's Encrypt certificate. Both the front server (`app`) and every copy in `plan.app.servers` publish `app-proxy` (`kamal-proxy`) on their private IP `:18090`, with zero public web ports on copies.
- **Dated static published pricing (2026-12-03, EU net EUR excl. VAT, single copy in `packages/providers/hetzner/src/static-prices.ts`):** `lb11` €7.49/mo, `lb21` €21.49/mo, `lb31` €42.99/mo (hourly billed up to monthly cap).
- **Citations:** https://docs.hetzner.com/cloud/load-balancers/overview/, https://www.hetzner.com/cloud/load-balancer, and https://registry.terraform.io/providers/hetznercloud/hcloud/latest/docs/resources/load_balancer (checked 2026-12-03).

### 2. DigitalOcean Load Balancer (`kind: "provider"` on `digitalocean`)
- **Resources (`digitalocean/digitalocean`):**
  - `digitalocean_certificate` (`type = "lets_encrypt"`, `domains = var.domains`, `create_before_destroy = true`).
  - `digitalocean_loadbalancer` (`name`, `region`, `size_unit` `"1"`–`"6"`, `algorithm` = `"round_robin"` | `"least_connections"`, `droplet_ids = [...]` including the front server `app`, `redirect_http_to_https = true`, `forwarding_rule` HTTPS 443 -> HTTP `18090` with `certificate_name = digitalocean_certificate.app.name`, `healthcheck { protocol = "http", port = 18090, path = var.health_path }`).
  - `digitalocean_firewall`: web copies keep `web = false` (closed to public internet) and admit TCP `18090` strictly via `source_load_balancer_uids = [module.load_balancer.load_balancer_id]`. Each web server publishes `app-proxy:18090` bound to its VPC private IP (`OPSCREW_PRIVATE_IPV4`).
- **Dated static published pricing (2026-12-03, USD excl. tax, single copy in `packages/providers/digitalocean/src/static-prices.ts`):** `"1"` $12/mo, `"2"` $24/mo, `"3"` $36/mo, `"4"` $48/mo, `"5"` $60/mo, `"6"` $72/mo.
- **Citations:** https://docs.digitalocean.com/products/networking/load-balancers/details/pricing/ and https://registry.terraform.io/providers/digitalocean/digitalocean/latest/docs/resources/loadbalancer (checked 2026-12-03).

### 3. Deferred to follow-up pull requests (Lead decision, 2026-12-03)
- **OVHcloud Octavia Load Balancer:** Deferred to a later PR so its module can be built cleanly against current non-deprecated `ovh/ovh` networking resources with private member IPs and pass `tofu validate`.
- **Cloudflare Load Balancing (`kind: "cloudflare"`):** Deferred to a later PR to design origin TLS certificates across copies and enforce `httpAllowedFrom: edge` without opening copies to `0.0.0.0/0`.
- Until those PRs land, `DeployPlanSchema` refuses `kind: "provider"` on providers without a working module and refuses `kind: "cloudflare"` with plain-English messages.

---

## R2. Canary / Percentage Rollouts (`kamal-proxy` `v0.10.2` Verified From Source)

Verified directly against `github.com/basecamp/kamal-proxy` tag `v0.10.2` (`internal/cmd/rollout*.go`) on 2026-12-03:

| Command | Exact CLI flags (v0.10.2) | Purpose |
|---|---|---|
| `kamal-proxy rollout deploy <service>` | `--target <host:port>` (required, repeatable), `--read-target`, `--deploy-timeout`, `--drain-timeout` | Starts routing a canary target behind `<service>` alongside the active target (initially disabled / 0% until `set`/`enable`). |
| `kamal-proxy rollout set <service>` | `--percent <0-100>` and/or `--list <values>` (at least one required) | Sets the percentage of traffic (or allow-listed cookie/header values) sent to the canary target. |
| `kamal-proxy rollout enable <service>` | (positional `<service>`) | Enables the configured rollout split. |
| `kamal-proxy rollout disable <service>` | (positional `<service>`) | Pauses traffic to the canary target (0%) while keeping the canary container running for inspection. |
| `kamal-proxy rollout remove <service>` | `--drain-timeout` | Drains in-flight canary connections and removes the rollout target from `kamal-proxy`. |

### Promote & Abort Mechanics
- **Start canary (`start`):** Start a side-by-side canary container (`<app>-canary`) with the candidate digest on the app's Docker network, wait for health check, run `kamal-proxy rollout deploy <service> --target <canary_host:port>`, `kamal-proxy rollout set <service> --percent <N>`, and `kamal-proxy rollout enable <service>`.
- **Adjust split (`set --percent <N>`):** Run `kamal-proxy rollout set <service> --percent <N>` (1..99).
- **Promote (`promote`):** Promote the healthy canary to 100% by running `kamal-proxy deploy <service> --target <canary_host:port>` (replacing the old primary with graceful drain), then `kamal-proxy rollout remove <service>`, then removing the old primary container.
- **Abort (`abort`):** Run `kamal-proxy rollout disable <service>`, `kamal-proxy rollout remove <service>`, and stop/remove `<app>-canary` — zero impact on the primary target.
- Every state-changing canary action on a server runs through a hash-approved host plan (`canary-rollout` step in `@opscrew/connector-ssh-host`) bound to its SHA-256 hash.

---

## R3. Wave B Standing Approvals (Constitution 1.13.0 Principle I Bounds)

Constitution `1.13.0` (approved 2026-11-30) explicitly permits two bounded standing approvals, each installed by a hash-approved plan (requiring `allowDestroy` + typed confirmation when removal permission is installed):

1. **Bounded Autoscaling Recipe (`scaling.autoscale`):**
   - Must identify the stateless copies managed (never stateful DB/cache/cron servers), metric triggers (`cpuPercent` / `memoryPercent` / `requestLatencyMs`), scale-out and scale-in cooldowns (`cooldownSeconds`, conservative defaults >= 300s until live provider snapshot boot benchmarks refine them), `minCopies` (>= 1), `maxCopies` (> `minCopies`), and `monthlyBudgetCap` (`{ amount, currency }`).
   - Controller MUST enforce bounds across concurrent/retried evaluations (idempotent lock/lease), MUST refuse to scale out if resulting projected monthly spend cannot be proven <= `monthlyBudgetCap`, MUST drain a copy before removal (`kamal-proxy` drain / LB target removal), and MUST record every decision in an append-only audit log.
   - Credential MUST be isolated to the approved app and environment; if the provider cannot enforce that isolation, standing approval installation MUST be refused fail-closed.
   - Changing any bound requires a new plan and fresh hash approval.

2. **One-Time Crash-Loop Auto-Rollback (`scaling.crashLoopRollback`):**
   - Must specify `restartThreshold` (>= 2), `observationWindowSeconds` (e.g. 60–3600s post-deploy), and how to identify the previous known-good release (`opscrew-<env>-previous` / recorded digest).
   - Triggers ONLY if a release passed its initial health check and then crosses `restartThreshold` within `observationWindowSeconds`.
   - Removes the crashing copy and rolls back **at most once per release digest** (tracked in controller state so a flapping old release never loops).
   - MUST keep all servers and data volumes intact; MUST NOT perform database restores or schema changes.
   - If schema compatibility with the previous release cannot be established (e.g., `releaseCommand` ran a non-expand-only migration or compatibility is marked `"unknown"`), MUST stop without rolling back and alert the owner.
   - MUST emit an owner alert after every rollback or compatibility stop, and append to the audit log.
