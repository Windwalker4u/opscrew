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
  - `hcloud_network`, `hcloud_network_subnet`, `hcloud_server_network`, `hcloud_load_balancer_network` — private Hetzner network (`10.10.0.0/16`, distinct from WireGuard `10.200.0.0/13`) so web copies keep `web = false` on their public firewall and receive LB traffic privately (`use_private_ip = true`).
  - `hcloud_load_balancer` (`name`, `load_balancer_type` = `"lb11"` | `"lb21"` | `"lb31"`, `location`, `algorithm { type = "round_robin" | "least_connections" }`, `labels`).
  - `hcloud_load_balancer_service` (`protocol = "tcp"`, `listen_port = 80/443`, `destination_port = 80/443`, `health_check { protocol = "http", port = 443, http { domain = var.domain, path = var.health_path, status_codes = ["2??"], tls = true } }` — probes `plan.app.healthPath` over HTTPS expecting `2??` only, never `3??`).
  - `hcloud_load_balancer_target` (`type = "server"`, `use_private_ip = true`).
- **TLS & front server:** The front server (`app`) counts as an origin alongside `plan.app.servers`. TCP passthrough on 443 preserves end-to-end TLS: behind Cloudflare (`dns.proxied: true`), every web copy receives the same Cloudflare Origin CA certificate so every origin terminates TLS identically without ACME race conditions.
- **Dated static fallback pricing (2026-12-03, EU net EUR excl. VAT, `packages/providers/hetzner/src/static-prices.ts`):** `lb11` €5.39/mo, `lb21` €16.39/mo, `lb31` €32.39/mo (hourly billed up to monthly cap; live API wins when available).
- **Citations:** https://docs.hetzner.com/cloud/load-balancers/overview/, https://www.hetzner.com/cloud/load-balancer, and https://registry.terraform.io/providers/hetznercloud/hcloud/latest/docs/resources/load_balancer (checked 2026-12-03).

### 2. DigitalOcean Load Balancer (`kind: "provider"` on `digitalocean`)
- **Resources (`digitalocean/digitalocean`):**
  - `digitalocean_loadbalancer` (`name`, `region`, `size_unit` `"1"`–`"6"`, `algorithm` = `"round_robin"` | `"least_connections"`, `droplet_ids = [...]` including the front server `app`, `forwarding_rule` TCP 80/443 passthrough, `healthcheck { protocol = "https", port = 443, path = var.health_path }`).
  - `digitalocean_firewall`: web copies keep `web = false` (closed to public internet) and admit TCP 80/443 strictly via `source_load_balancer_uids = [module.load_balancer.load_balancer_id]`.
- **Dated static fallback pricing (2026-12-03, USD excl. tax, `packages/providers/digitalocean/src/static-prices.ts`):** `"1"` $12/mo, `"2"` $24/mo, `"3"` $36/mo, `"4"` $48/mo, `"5"` $60/mo, `"6"` $72/mo.
- **Citations:** https://docs.digitalocean.com/products/networking/load-balancers/details/pricing/ and https://registry.terraform.io/providers/digitalocean/digitalocean/latest/docs/resources/loadbalancer (checked 2026-12-03).

### 3. OVHcloud Octavia Load Balancer (`kind: "provider"` on `ovhcloud`)
- **Resources (`ovh/ovh` `~> 2.25.0`, current `ovh_cloud_loadbalancer` family — NOT deprecated `ovh_cloud_project_loadbalancer`):**
  - `data "ovh_cloud_project_loadbalancer_flavors"` resolves `flavor_name` (`small`, `medium`, `large`) dynamically to the region's `flavor_id`.
  - `ovh_cloud_project_network_private` + `ovh_cloud_project_network_private_subnet` provide the dedicated private network and subnet.
  - `ovh_cloud_loadbalancer`, `ovh_cloud_loadbalancer_listener`, `ovh_cloud_loadbalancer_pool` (documented Octavia algorithms `ROUND_ROBIN`, `LEAST_CONNECTIONS`, `SOURCE_IP`) with `health_monitor` (`type = "HTTPS"`, `url_path = var.health_path`, `expected_codes = "200"`), and `ovh_cloud_loadbalancer_pool_member`.
- **Dated static fallback pricing (2026-12-03, IE EUR excl. VAT, `packages/providers/ovhcloud/src/static-prices.ts`):** `small` €6.94/mo, `medium` €20.82/mo, `large` €41.64/mo.
- **Citations:** https://registry.terraform.io/providers/ovh/ovh/latest/docs/resources/cloud_loadbalancer and https://www.ovhcloud.com/en-ie/public-cloud/prices/ (checked 2026-12-03).

### 4. Cloudflare Load Balancing (`kind: "cloudflare"`)
- **Resources (`cloudflare/cloudflare` v5 syntax — verified for `~> 5.27`):**
  - `cloudflare_load_balancer_monitor` (`account_id`, `type = "https"`, `method = "GET"`, `path = var.health_path`, `port = 443`, `interval >= 60`, `expected_codes = "2xx"`, `header = { Host = [var.domain] }`).
  - `cloudflare_load_balancer_pool` (`account_id`, `name`, `monitor`, `origins` including the front server `app` and all `plan.app.servers`).
  - `cloudflare_load_balancer` (`count = var.enable_load_balancer ? 1 : 0`, `zone_id`, `name = var.domain`, `fallback_pool`, `default_pools`, `proxied = true`, `steering_policy`). When active, `module.dns` omits `A`/`AAAA` records (`ipv4_record = false`, `ipv6_record = false`) so there is no hostname conflict with `cloudflare_load_balancer`, while keeping `www` and CAA records.
- **Origin firewall & token scope:** Web copies open 80/443 strictly to Cloudflare's compact CIDRs (`http_allowed_cidrs`) with Authenticated Origin Pulls (`pull.pem`). Requires `dns.proxied: true`, `healthCheckIntervalSeconds >= 60`, and `Zone → Load Balancers → Edit` + `Account → Load Balancing: Monitors and Pools → Edit` on `CLOUDFLARE_API_TOKEN` (checked by `opscrew init` only when `kind: "cloudflare"`).
- **Dated static fallback pricing (2026-12-03, USD):** $5/mo base for 2 origins + $5/mo per additional origin (front server counts as an origin; excludes usage add-ons).
- **Citations:** https://developers.cloudflare.com/load-balancing/reference/billing/ and https://registry.terraform.io/providers/cloudflare/cloudflare/latest/docs/resources/load_balancer (checked 2026-12-03).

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
