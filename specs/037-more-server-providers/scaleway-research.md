# Research: Scaleway Cloud Server Provider (Feature 037, Issue #75)

**Date:** 2026-11-29
**Sources (official only):**
- Scaleway Developers — Instance API v1 (`https://www.scaleway.com/en/developers/api/instance/`)
- Scaleway Developers — Product Catalog API v2alpha1 (`https://www.scaleway.com/en/developers/api/product-catalog/`)
- Live public unauthenticated Scaleway API endpoints verified 2026-11-29:
  - `GET https://api.scaleway.com/instance/v1/zones/{zone}/products/servers` (`fr-par-1`, `nl-ams-1`, `pl-waw-1`, `it-mil-1`, `unknown-1`)
  - `GET https://api.scaleway.com/instance/v1/zones/{zone}/products/servers/availability`
  - `GET https://api.scaleway.com/product-catalog/v2alpha1/public-catalog/products?product_types=instance&zone=fr-par-1`
  - `GET https://api.scaleway.com/marketplace/v2/local-images?image_label=ubuntu_noble&zone=fr-par-1&type=instance_sbs`
- Terraform Registry — `scaleway/scaleway` provider v2.49.0 (`https://registry.terraform.io/providers/scaleway/scaleway/latest/docs`, schema inspected via `tofu providers schema -json`)

---

## 1. Canonical ID & Naming

- **Provider ID:** `scaleway` (matches Terraform provider `scaleway/scaleway`, API host `api.scaleway.com`, CLI `scw`, and `opscrew retarget --to scaleway`).
- **Display Name:** `Scaleway`.

## 2. Credentials & IAM Permissions

- **Environment variables (all 3 required):** `SCW_ACCESS_KEY`, `SCW_SECRET_KEY` (sent as `X-Auth-Token`), and `SCW_DEFAULT_PROJECT_ID` (read natively by Terraform `scaleway/scaleway`).
- **Required IAM permission set:** `InstancesFullAccess` scoped to `SCW_DEFAULT_PROJECT_ID`.
- **No IAM SSH key writes:** `scaleway_instance_server` accepts `cloud_init` directly, which configures the `deploy` user's SSH authorized keys via OpsCrew's `cloud-init.yaml.tftpl`. Avoiding `scaleway_iam_ssh_key` keeps `InstancesFullAccess` strictly sufficient on first deployment without requiring `IAMManager`.
- **Verification probes:** `GET /instance/v1/zones/fr-par-1/servers?project=<projectId>&per_page=1` and `GET /instance/v1/zones/fr-par-1/security_groups?project=<projectId>&per_page=1`.

## 3. Zones & Regions

Scaleway operates European availability zones. Verified live that full `DEV1-*` and `GP1-*` local-SSD (`l_ssd`) lineups are available across Paris (`fr-par-1`, `fr-par-2`), Amsterdam (`nl-ams-1`, `nl-ams-2`), and Warsaw (`pl-waw-1`, `pl-waw-2`) (note: `fr-par-3` only carries `GP1-*`, while `nl-ams-3`, `pl-waw-3`, and `it-mil-1` are SBS-only). OpsCrew uses this exact 6-zone set (`SUPPORTED_ZONES`) consistently across regions, live/static catalogs, Terraform validation, and whole-server discovery.

| OpsCrew Region | Scaleway Zones | Notes |
|---|---|---|
| `eu-central` | `fr-par-1`, `fr-par-2`, `nl-ams-1`, `nl-ams-2`, `pl-waw-1`, `pl-waw-2` | Native |
| `eu-north` | `nl-ams-1`, `nl-ams-2`, `pl-waw-1`, `pl-waw-2` | European fallback |
| `us-east`, `us-west`, `ap-southeast` | `fr-par-1`, `fr-par-2`, `nl-ams-1`, `nl-ams-2` | European-only provider fallback |

## 4. Pricing & Live Catalog

- Note from live probe: `/instance/v1/zones/{zone}/products/servers` returns hardware specs (`arch`, `ncpus`, `ram`, `volumes_constraint`) with `hourly_price: 0` / `monthly_price: 0`. Live EUR prices come from the public unauthenticated **Product Catalog API v2alpha1** (`GET /product-catalog/v2alpha1/public-catalog/products?zone={zone}`), with retail prices in `{ currency_code: "EUR", units, nanos }`.
- Scaleway bills instance compute, local SSD (`l_ssd`) root storage (`/instance/volume/l_ssd/{zone}` at `€0.000049/GB/hr`), and routed IPv4 (`/network/ipam/ipv4/{zone}` at `€0.005/hr`) separately. `ScalewayCatalog` and `StaticScalewayCatalog` include the provisioned `l_ssd` root disk in each offer's hourly and 730-hour monthly price, and carry routed IPv4 through `extras`.
- Live per-zone availability comes from `GET /instance/v1/zones/{zone}/products/servers/availability` (`"available"`, `"scarce"`, `"shortage"`). Zones outside `SUPPORTED_ZONES` return `[]`.
- **Verified EUR rates (2026-11-29, excl. VAT, 730h/month, compute + provisioned `l_ssd` root disk before IPv4):**
  - `DEV1-S` (2 vCPU, 2 GB RAM, 20 GB `l_ssd`): €0.008976 + 20×€0.000049 = €0.009956/hr (€7.27/mo; €10.92/mo with IPv4)
  - `DEV1-M` (3 vCPU, 4 GB RAM, 40 GB `l_ssd`): €0.020196 + 40×€0.000049 = €0.022156/hr (€16.17/mo)
  - `DEV1-L` (4 vCPU, 8 GB RAM, 80 GB `l_ssd`): €0.04284 + 80×€0.000049 = €0.04676/hr (€34.13/mo)
  - `DEV1-XL` (4 vCPU, 12 GB RAM, 120 GB `l_ssd`): €0.065076 + 120×€0.000049 = €0.070956/hr (€51.80/mo)
  - `GP1-XS` (4 dedicated vCPU, 16 GB RAM, 150 GB `l_ssd`): €0.09282 + 150×€0.000049 = €0.10017/hr (€73.12/mo)
  - `GP1-S` (8 dedicated vCPU, 32 GB RAM, 300 GB `l_ssd`): €0.19074 + 300×€0.000049 = €0.20544/hr (€149.97/mo)
  - `GP1-M` (16 dedicated vCPU, 64 GB RAM, 600 GB `l_ssd`): €0.38352 + 600×€0.000049 = €0.41292/hr (€301.43/mo)
  - Local SSD Root Volume (`/instance/volume/l_ssd/{zone}`): €0.000049/GB/hr (€0.0358/GB/mo).
  - Routed IPv4 (`/network/ipam/ipv4/{zone}`): €0.005/hr (€3.65/mo); IPv6: €0.
  - Local SSD Snapshot (`/instance/snapshot/l_ssd/{zone}`): €0.000049/GB/hr (€0.0358/GB/mo).

## 5. OS Image, Cloud-Init, Firewall & Snapshots

- **Default image:** `ubuntu_noble` (Ubuntu 24.04 LTS x86_64).
- **Cloud-init:** Passed directly via `scaleway_instance_server.cloud_init` (ignored in `lifecycle.ignore_changes` alongside `image`).
- **Security Group (`scaleway_instance_security_group`):** Stateful, `enable_default_security = false`, `inbound_default_policy = "drop"`, `outbound_default_policy = "accept"`, attached at birth via `security_group_id`. Scaleway allows 500 security rules per organization, so native declarative Terraform (`connectorFirewall: false`) holds Cloudflare's 22 edge CIDRs across TCP 80/443 & UDP 443 natively.
- **Snapshots & restore:** Zonal IDs `<zone>/<uuid>`. Captures single `l_ssd` root volume (`slot "0"`) via `POST /instance/v1/zones/{zone}/snapshots` after verifying no extra volumes are attached. Restore refuses transitional power states (`running`/`stopped` only), allocates and waits for the replacement `l_ssd` volume from `base_snapshot` **before** stopping the live server, re-verifies the single-volume layout after stopping, swaps slot `"0"` via `PATCH`, boots and confirms sole replacement attachment, and only then deletes the retired root volume (reconciling lost responses and surfacing leftover-volume cleanup failures as warnings without blocking post-restore recovery).
