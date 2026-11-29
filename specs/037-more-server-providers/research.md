# Research: More Server Providers, Second Wave — Vultr (Feature 037)

**Feature:** `037-more-server-providers` | **Issue:** `#73` | **Date:** 2026-11-28 | **Sources:** Official Vultr API v2 documentation (`vultr.com/api`), Vultr Docs (`docs.vultr.com`), and Terraform Registry (`vultr/vultr`).

## R1 — Authentication, API v2 & Rate Limits

- **Base URL:** `https://api.vultr.com/v2`
- **Authentication:** HTTP Bearer token in `Authorization: Bearer <VULTR_API_KEY>`.
- **Credential creation:** Customer Portal → Account → API (`https://my.vultr.com/settings/#settingsapi`).
- **IP Access Control:** Vultr API keys enforce an explicit IP allowlist by default. Users running OpsCrew from a local machine or CI must allow their IPv4/IPv6 CIDR (or select *Allow All IPv4 / Allow All IPv6*) in Account → API → Access Control, otherwise requests return HTTP `403`.
- **Account verification:** `GET /v2/account` returns `{ account: { name, email, balance, pending_charges, acls } }`. Never display `email` in user-facing output.
- **Rate limit:** 20 requests/second per IP; excess requests return HTTP `503` (or `429`), handled with bounded retry + backoff.
- **Token format:** Vultr API keys are 36-character uppercase alphanumeric strings (`[A-Z0-9]{36}`) with no distinctive prefix. To avoid false positives in secret scanning across arbitrary identifiers, `tokenRules` stays empty (matching OVHcloud and Contabo) while `VULTR_` is added to `envPrefixes` and `packages/core/src/env.ts` so credentials never leak into agent subprocesses.

## R2 — Terraform Provider (`vultr/vultr`)

- **Source & pinned version:** `vultr/vultr`, `~> 2.33.2` (latest verified on Terraform Registry).
- **Provider credentials:** Reads `VULTR_API_KEY` from the environment (`provider "vultr" {}`); no credentials in HCL or state.
- **Resources used:**
  - `vultr_ssh_key`: `name`, `ssh_key` (public key). One deploy key per app (`count = var.ssh_key_id == null ? 1 : 0`), shared across extra servers via `ssh_key_id`.
  - `vultr_firewall_group`: `description` (set to `${var.name}-firewall`). Attached to `vultr_instance.this` via `firewall_group_id = vultr_firewall_group.this.id` so the instance is default-deny inbound from boot.
  - `vultr_instance`:
    - `plan` (e.g., `vc2-1c-2gb`), `region` (e.g., `fra`, `ewr`), `os_id` (`tonumber(var.image)`, default `"2284"` for Ubuntu 24.04 LTS x64).
    - `label = var.name`, `hostname = var.name`, `enable_ipv6 = true`.
    - `backups = var.backups ? "enabled" : "disabled"`.
    - `ssh_key_ids = [local.ssh_key_id]`.
    - `firewall_group_id = vultr_firewall_group.this.id`.
    - `tags = concat([var.app_tag], var.shared_tags)` (`opscrew-app:<app>` and `managed-by:opscrew`).
    - `user_data = templatefile("${path.module}/cloud-init.yaml.tftpl", ...)` (plain text in `vultr/vultr`; provider encodes as required).
    - Outputs: `main_ip` (IPv4), `v6_main_ip` (IPv6), `id` (UUID).
    - `lifecycle.ignore_changes = [user_data, os_id, ssh_key_ids]`.
    - Import: `terraform import vultr_instance.this <uuid>` (standard UUID — no custom `importId` expression needed).

## R3 — Cloud Firewall Architecture & 50-Rule Limit (ADR 0029 D8)

- **Stateful, default-deny inbound:** Vultr Cloud Firewalls are stateful network firewalls that drop all inbound traffic not explicitly permitted by a rule; outbound traffic is permitted.
- **Hard 50-rule limit (`max_rule_count: 50`):** Every Vultr firewall group holds at most **50 rules**.
- **Two reasons Vultr uses `connectorFirewall: true` (ADR 0029 D8):**
  1. In `vultr/vultr`, firewall rules are separate `vultr_firewall_rule` resources rather than inline blocks on `vultr_firewall_group`. OpsCrew SecOps (`packages/secops/src/policies/plan.ts`) evaluates rules from a single `firewallResourceType` (`terraform_data.firewall`).
  2. Behind Cloudflare's proxy, Cloudflare publishes ~22 CIDRs (15 IPv4 + 7 IPv6). Three web rules (`TCP 80`, `TCP 443`, `UDP 443`) across 22 CIDRs produce **66 rules**, exceeding Vultr's 50-rule limit.
- **Built-in Cloudflare source shortcut:** Vultr API v2 `POST /v2/firewalls/{group-id}/rules` accepts `"source": "cloudflare"` (with `"subnet": "0.0.0.0", "subnet_size": 0` for `v4` and `"::", 0` for `v6`), which tells Vultr to maintain Cloudflare's dynamic IP ranges in **1 rule per port/protocol/family** (6 rules total instead of 66).
- **Combined design (zero exposed boot window + full SecOps coverage):**
  - Terraform creates `vultr_firewall_group.this` (`description = "${var.name}-firewall"`) and attaches `firewall_group_id = vultr_firewall_group.this.id` directly on `vultr_instance.this` — locking the server to default-deny inbound from boot.
  - Terraform also declares `terraform_data.firewall` containing the full `wanted_firewall` (so plan hash, human approval, and SecOps `firewall-attached`, `no-open-admin-ports`, `ssh-not-public`, and `origin-cloudflare-only` check every rule with zero contract changes).
  - After apply, `vultrFirewallApi.sync(wanted)` locates the firewall group by exact description (`wanted.name`), ensures `wanted.serverIds` are attached, and reconciles the group's rules via `GET/POST/DELETE /v2/firewalls/{id}/rules`. When a web rule (ports 80/443) has multiple restricted CIDRs that would push the group past 50 rules (e.g. Cloudflare's proxy ranges), it collapses them into Vultr's built-in `source: "cloudflare"` rules (6 rules instead of 66) and refuses with a clear error if non-collapsible rules still exceed 50.

## R4 — Billing, Plans, Regions & Pricing

- **Currency & billing model:** USD (excluding tax), hourly metered per started hour up to the monthly cap (672 hours/month), no setup fee (`billing: { model: "hourly", counts: "started-hour", setupFee: false }`).
- **Stopped instances still bill:** Powering off (`halt`) a Vultr instance reserves its dedicated vCPU, RAM, disk, and IP and continues billing until the instance is destroyed (`DELETE /v2/instances/{id}`).
- **Live catalog (`GET /v2/plans` with cursor pagination `meta.links.next`):**
  - Regular Cloud Compute shared-CPU plans (`vc2-*`, `>= 1024 MB` RAM, `x86`, `cpuType: "shared"`).
  - CPU-Optimized Dedicated plans (`voc-c-*`, `x86`, `cpuType: "dedicated"`).
- **Dated static fallback (`2026-11-28`, USD/month excluding tax):**
  - `vc2-1c-1gb`: 1 vCPU, 1 GB RAM, 25 GB SSD — `$5.00/mo` (`$0.007/hr`)
  - `vc2-1c-2gb`: 1 vCPU, 2 GB RAM, 55 GB SSD — `$10.00/mo` (`$0.015/hr`)
  - `vc2-2c-4gb`: 2 vCPU, 4 GB RAM, 80 GB SSD — `$20.00/mo` (`$0.030/hr`)
  - `vc2-4c-8gb`: 4 vCPU, 8 GB RAM, 160 GB SSD — `$40.00/mo` (`$0.060/hr`)
  - `vc2-6c-16gb`: 6 vCPU, 16 GB RAM, 320 GB SSD — `$80.00/mo` (`$0.119/hr`)
- **Regions (all 5 OpsCrew regions covered natively, zero notes needed):**
  - `eu-central`: `fra` (Frankfurt), `ams` (Amsterdam), `cdg` (Paris), `lhr` (London)
  - `eu-north`: `sto` (Stockholm), `ams` (Amsterdam)
  - `us-east`: `ewr` (New Jersey), `atl` (Atlanta), `mia` (Miami), `ord` (Chicago)
  - `us-west`: `sjc` (Silicon Valley), `lax` (Los Angeles), `sea` (Seattle)
  - `ap-southeast`: `sgp` (Singapore), `syd` (Sydney), `nrt` (Tokyo)

## R5 — Backups, Snapshots, Resizing & Delete Protection

- **Automated backups:** `backups = "enabled"` on `vultr_instance` adds a flat **20%** surcharge (`backupPercent: 20`, `providerBackups: true`). After instance deletion, Vultr retains the **2 most recent backups for 7 days** (`backupsOutliveServer: true`), and users can convert a backup into a permanent snapshot.
- **Snapshots:** Billed at **$0.05/GB/month** (`0.05 / 672` per GB/hour) based on compressed size; **outlive instance deletion** (`serverSnapshotsOutliveServer: true`) until deleted manually.
  - Create: `POST /v2/snapshots` (`{ instance_id, description }`), poll `GET /v2/snapshots/{id}` until `status === "complete"`.
  - List: `GET /v2/snapshots` (cursor-paginated), filtered by `description` prefix `opscrew-`.
  - Delete: `DELETE /v2/snapshots/{id}`.
  - Restore: `POST /v2/instances/{id}/restore` (`{ snapshot_id }`), poll `GET /v2/instances/{id}` until `status === "active"` and `server_status === "ok"`.
- **Resizing:** `resize: true`, `offAfterRefusedResize: false`. Vultr supports upgrading to larger plans (`PATCH /v2/instances/{id}` / Terraform `plan` update) with a reboot; downgrading disk size is refused.
- **Delete protection:** `deleteProtection: false` (Vultr has no instance delete-protection switch).
