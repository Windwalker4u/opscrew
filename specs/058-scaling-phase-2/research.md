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

### 1. Hetzner Cloud Load Balancer (`hetzner-lb`)
- **Resources (`hetznercloud/hcloud`):**
  - `hcloud_load_balancer` (`name`, `load_balancer_type` = `"lb11"` | `"lb21"` | `"lb31"`, `location`, `algorithm { type = "round_robin" | "least_connections" }`, `labels`).
  - `hcloud_load_balancer_service` (`load_balancer_id`, `protocol` = `"tcp"` | `"http"` | `"https"`, `listen_port`, `destination_port`, `proxyprotocol`, `health_check { protocol, port, interval, timeout, retries, http { path, status_codes, tls } }`).
  - `hcloud_load_balancer_target` (`type = "server"` | `"ip"`, `load_balancer_id`, `server_id` or `ip`, `use_private_ip = false` when using public IPs or `true` when attached to an `hcloud_network`).
- **TLS strategy:** TCP passthrough on ports `80` and `443` (`protocol = "tcp"`, `listen_port = 80/443`, `destination_port = 80/443`) preserves each server's existing Caddy/nginx/OpenLiteSpeed TLS termination (Let's Encrypt or Cloudflare Origin CA) with zero certificate duplication on the LB, while HTTP health checks probe `http` on port `80` (or `tcp` on `443`) against `healthPath`.
- **Limits & pricing (`lb11`):** 5 services, 25 targets, 10,000 concurrent connections; hourly billed with monthly cap (~€5.39–€7.49/mo depending on location/VAT; live price read from Hetzner pricing API during `design`).
- **Citations:** https://docs.hetzner.com/cloud/load-balancers/overview/ and https://registry.terraform.io/providers/hetznercloud/hcloud/latest/docs/resources/load_balancer (checked 2026-12-03).

### 2. DigitalOcean Load Balancer (`digitalocean-lb`)
- **Resource (`digitalocean/digitalocean`):**
  - `digitalocean_loadbalancer` (`name`, `region`, `size_unit` default `1` node, `algorithm` = `"round_robin"` | `"least_connections"`, `droplet_ids = [...]`, `forwarding_rule { entry_port, entry_protocol, target_port, target_protocol, tls_passthrough }`, `healthcheck { protocol, port, path, check_interval_seconds, response_timeout_seconds, unhealthy_threshold, healthy_threshold }`).
- **TLS strategy:** `forwarding_rule` with `entry_port = 80, entry_protocol = "tcp", target_port = 80, target_protocol = "tcp"` and `entry_port = 443, entry_protocol = "tcp", target_port = 443, target_protocol = "tcp"` (or `https` with `tls_passthrough = true`), preserving OpsCrew's existing server-side TLS without duplicating certs in DigitalOcean.
- **Pricing:** $12.00/mo per node (`size_unit = 1`, hourly billed).
- **Citations:** https://docs.digitalocean.com/products/networking/load-balancers/ and https://registry.terraform.io/providers/digitalocean/digitalocean/latest/docs/resources/loadbalancer (checked 2026-12-03).

### 3. OVHcloud Octavia Load Balancer (`ovhcloud-lb`)
- **Resource (`ovh/ovh`):**
  - Native `ovh_cloud_project_loadbalancer` (`service_name`, `region_name`, `flavor_id`, `name`, `network`, `listeners` with `protocol`, `port`, `pool { algorithm, protocol, health_monitor, members }`) OR OpenStack Octavia `openstack_lb_loadbalancer_v2`. Because OpsCrew already pins `ovh/ovh` (`packages/providers/ovhcloud/src/definition.ts`) and does not require a separate OpenStack provider block for standard OVHcloud plans, the vendored module targets `ovh_cloud_project_loadbalancer` with `ovh/ovh`.
- **Flavors & pricing:** Small (`octavia-s` / `small`, ~$6.84–€6.94/mo, unverified region-dependent), Medium (`octavia-m`), Large (`octavia-l`).
- **Citations:** https://registry.terraform.io/providers/ovh/ovh/latest/docs/resources/cloud_project_loadbalancer and https://www.ovhcloud.com/en/public-cloud/prices/#network (checked 2026-12-03).

### 4. Cloudflare Load Balancing (`cloudflare-lb`)
- **Resources (`cloudflare/cloudflare` v5 syntax — verified for `~> 5.27`):**
  - `cloudflare_load_balancer_monitor` (`account_id`, `type = "https"` | `"http"`, `method = "GET"`, `path`, `port`, `interval`, `timeout`, `retries`, `expected_codes = "2xx"`).
  - `cloudflare_load_balancer_pool` (`account_id`, `name`, `monitor = cloudflare_load_balancer_monitor.<id>.id`, `origins = [{ name, address, enabled, weight }]` — v5 list-of-objects syntax, NOT v4 `origin {}` blocks!).
  - `cloudflare_load_balancer` (`zone_id`, `name` = FQDN, `fallback_pool`, `default_pools = [...]`, `proxied = true`, `steering_policy = "off"` | `"random"` | `"geo"` | `"dynamic_latency"` — v5 drops `_id`/`_ids` suffixes!).
- **Advantage:** Works across ANY mix of providers (Hetzner + Contabo + DigitalOcean + own servers) and survives a single-provider outage. Requires Cloudflare Load Balancing add-on ($5/mo base for 2 origins + $5/mo per additional origin, unverified for regional add-ons).
- **Citations:** https://developers.cloudflare.com/load-balancing/ and https://registry.terraform.io/providers/cloudflare/cloudflare/latest/docs/resources/load_balancer (checked 2026-12-03).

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
