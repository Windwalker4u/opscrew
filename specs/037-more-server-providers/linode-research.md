# Research: Akamai Cloud (Linode) Provider (Feature 037, Issue #74)

**Date:** 2026-11-29
**Sources (official only):**
- Akamai TechDocs — Linode API v4 (`https://techdocs.akamai.com/linode-api/reference/api`)
- Live public unauthenticated Linode API v4 endpoints queried 2026-11-29:
  - `GET https://api.linode.com/v4/linode/types?page_size=100`
  - `GET https://api.linode.com/v4/regions?page_size=100`
  - `GET https://api.linode.com/v4/images?page_size=100`
- Terraform Registry — `linode/linode` provider v4.10.0 (`https://registry.terraform.io/providers/linode/linode/latest/docs`)
- Akamai Cloud Pricing (`https://www.linode.com/pricing/`)

---

## 1. Canonical ID & Naming

- **Provider ID:** `linode` (matches Terraform provider `linode/linode`, API host `api.linode.com`, env var `LINODE_TOKEN`, CLI `linode-cli`, and user command `opscrew retarget --to linode`).
- **Display Name:** `Akamai Cloud (Linode)` (short name `Linode`).

## 2. Authentication & Credentials

- **Environment variable:** `LINODE_TOKEN` (Personal Access Token created at `https://cloud.linode.com/profile/tokens`, sent as `Authorization: Bearer <token>`).
- **Required OAuth scopes:** `linodes:read_write`, `firewall:read_write`, `images:read_write`, `account:read_only` (the module passes `authorized_keys` directly on `linode_instance` and does not create `linode_sshkey` profile keys).
- **Verification:** `GET /v4/profile` (identity: `username` / `email`), plus read checks against `GET /v4/linode/instances?page_size=25` and `GET /v4/networking/firewalls?page_size=25` (Akamai enforces a minimum `page_size` of 25).
- **Rate limits:** Akamai Linode API v4 enforces per-token request rate limits and returns HTTP `429` with `Retry-After` / `X-RateLimit-Reset` headers.

## 3. Regions & Capabilities

Verified live from `GET https://api.linode.com/v4/regions` (`site_type: "core"`, `status: "ok"`), all supporting `Linodes`, `Backups`, `Cloud Firewall`, and `Metadata` (cloud-init):

| OpsCrew Region | Linode Region IDs | Cities |
|---|---|---|
| `eu-central` | `eu-central`, `nl-ams`, `fr-par`, `eu-west` | Frankfurt, Amsterdam, Paris, London |
| `eu-north` | `se-sto`, `nl-ams` | Stockholm, Amsterdam |
| `us-east` | `us-east`, `us-iad`, `us-southeast`, `us-ord` | Newark, Washington DC, Atlanta, Chicago |
| `us-west` | `us-west`, `us-sea`, `us-lax` | Fremont, Seattle, Los Angeles |
| `ap-southeast` | `ap-south`, `ap-southeast`, `ap-northeast` | Singapore, Sydney, Tokyo |

All 5 OpsCrew regions have native coverage with no cross-region fallback notes required.

## 4. Compute Plans, Pricing & Billing

- **Live pricing & availability APIs:** `GET https://api.linode.com/v4/linode/types` joined with `GET https://api.linode.com/v4/regions/{region}/availability` (or paginated `GET https://api.linode.com/v4/regions/availability`) — both **public and unauthenticated**! Returns `id`, `class` (`nanode`, `standard`, `dedicated`, ...), `vcpus`, `memory` (MB), `disk` (MB, divide by 1024 for GB), nullable `price: { hourly, monthly }`, `region_prices` overrides (e.g. `id-cgk`, `br-gru`), and `addons.backups.price`. Hourly-only plans (e.g. `g8-dedicated-*`) omit `monthly` (`null`) and are priced from `hourly * 730`.
- **Billing model:** USD (excl. tax), billed hourly (`started-hour`) up to the monthly cap (730h). **Stopped (offline) Linodes continue billing** until deleted (`DELETE /v4/linode/instances/{id}`).
- **Static fallback offers (verified 2026-11-29):**
  - `g6-nanode-1`: 1 vCPU (shared), 1 GB RAM, 25 GB disk — $5/mo ($0.0075/hr)
  - `g6-standard-1`: 1 vCPU (shared), 2 GB RAM, 50 GB disk — $12/mo ($0.018/hr)
  - `g6-standard-2`: 2 vCPU (shared), 4 GB RAM, 80 GB disk — $24/mo ($0.036/hr)
  - `g6-standard-4`: 4 vCPU (shared), 8 GB RAM, 160 GB disk — $48/mo ($0.072/hr)
  - `g6-standard-6`: 6 vCPU (shared), 16 GB RAM, 320 GB disk — $96/mo ($0.144/hr)
  - `g6-dedicated-2`: 2 vCPU (dedicated), 4 GB RAM, 80 GB disk — $36/mo ($0.054/hr)
  - `g6-dedicated-4`: 4 vCPU (dedicated), 8 GB RAM, 160 GB disk — $72/mo ($0.108/hr)
  - `g6-dedicated-8`: 8 vCPU (dedicated), 16 GB RAM, 320 GB disk — $144/mo ($0.216/hr)

## 5. Operating System Image & Cloud-Init

- **Default Ubuntu 24.04 LTS image:** `linode/ubuntu24.04` (verified live on `GET /v4/images`, `capabilities: ["cloud-init", "distributed-sites"]`, `eol: "2029-05-31T04:00:00"`).
- **Cloud-init delivery:** `metadata { user_data = base64encode(...) }` on `linode_instance`.

## 6. Cloud Firewall (`linode_firewall`)

- Stateful Cloud Firewall, default-deny inbound (`inbound_policy = "DROP"`, `outbound_policy = "ACCEPT"`).
- **Limit:** Up to **255 total IPv4/IPv6 addresses or CIDRs per rule** — comfortably holds Cloudflare's 22 edge CIDRs in a single rule per port, so **native declarative Terraform (`connectorFirewall: false`)** works directly without connector reconciliation!
- Attached at instance birth via `firewall_id = linode_firewall.this.id` (zero exposed boot window). Because Linode mirrors `firewall_id` onto `linode_firewall.this.linodes`, `linode_firewall.this` sets `lifecycle { ignore_changes = [linodes] }` (same pattern as Hetzner's `ignore_changes = [apply_to]`).

## 7. Backups, Snapshots, Resizing & Deletion

- **Automated Backups:** `backups_enabled = var.backups` on `linode_instance` (~21% of instance price; e.g., $2.50/mo on $12 `g6-standard-1`, $5/mo on $24 `g6-standard-2`). Deleted when the instance is deleted (`backupsOutliveServer: false`).
- **Whole-server snapshots (Private Images):**
  - Captured via `POST /v4/images` with `{ disk_id, label, description, cloud_init: true, tags }` using the boot disk resolved from `GET /v4/linode/instances/{id}/configs` and `GET /v4/linode/instances/{id}/disks` (multi-disk or multi-profile layouts and unready boot disks are rejected before capture and before rebuild because rebuild deletes every local disk and configuration profile).
  - Polled via `GET /v4/images/{imageId}` until `status === "available"`.
  - Billed at **$0.10/GB/month** uncompressed; **outlive instance deletion** (`serverSnapshotsOutliveServer: true`).
  - Restored in place via `POST /v4/linode/instances/{id}/rebuild` (`image: snapshotId`).
- **Resize:** Supported in place (`resize: true`, `resize_disk = true` on `linode_instance`; briefly offline while migrating/rebooting; disk downgrades refused).
- **Delete protection:** None (`deleteProtection: false`).
