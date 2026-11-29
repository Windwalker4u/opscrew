# Specification: Vultr Cloud Server Provider (Feature 037)

**Feature:** `037-more-server-providers` | **Issue:** `#73` | **Contract:** ADR 0029 (`CloudProviderDefinition`, `contractVersion: 1`)

## Overview

Add **Vultr** (`vultr`) as the first second-wave cloud server provider in OpsCrew via a self-contained `@opscrew/provider-vultr` package implementing ADR 0029's `CloudProviderDefinition` contract, with additive wiring into the provider registry, plan schema, environment scrubber, CLI, Codex plugin, and user documentation.

## User Stories

### US1 — Discover, Price, and Select Vultr in Interview & Design
- `opscrew interview` and `opscrew design` offer `vultr` across all 5 OpsCrew regions (`eu-central`, `eu-north`, `us-east`, `us-west`, `ap-southeast`) with native locations (`fra`, `sto`, `ewr`, `sjc`, `sgp`, etc.) and USD hourly/monthly-capped pricing.
- Live pricing and regional availability are fetched from `GET /v2/plans` (with cursor pagination) when `VULTR_API_KEY` is set; an offline dated static catalog (`vc2-*` plans, `$0.05/GB/mo` snapshots, `20%` automated backups) works without credentials.
- `opscrew init` validates `VULTR_API_KEY` against `GET /v2/account`, reports plain-English guidance (including Vultr's API IP Access Control allowlist note on HTTP 403), and never prints the account email or API key.

### US2 — Provision & Harden Vultr Instances via OpenTofu/Terraform
- Vendored `vultr-instance` Terraform module (`vultr/vultr ~> 2.33.2`) provisions:
  - `vultr_ssh_key` (one deploy key per app, shared across extra servers via `ssh_key_id`),
  - `vultr_firewall_group` attached to `vultr_instance` at creation (default-deny inbound from boot),
  - `vultr_instance` (Ubuntu 24.04 LTS `os_id = 2284`, IPv6 enabled, `backups = "enabled" | "disabled"`, app & OpsCrew tags, shared `cloud-init.yaml.tftpl`, `lifecycle.ignore_changes = [user_data, os_id, ssh_key_ids]`),
  - `terraform_data.firewall` outputting `wanted_firewall` for SecOps and `vultrFirewallApi` (ADR 0029 D8).
- SecOps (`evaluatePlanPolicies`) enforces `firewall-attached`, `ssh-keys-set`, `no-open-admin-ports`, `ssh-not-public`, `origin-cloudflare-only`, and `backups-for-critical-data` (reading `backups === "enabled"`).
- `vultr_firewall_group.this` enforces Vultr's 50-rule group quota with a blocking Terraform precondition evaluated from known plan inputs so over-quota plans (such as a full 22-CIDR Cloudflare origin list producing 66+ web rules) fail during planning before any billable instance can be created.
- `vultrFirewallApi` reconciles the exact approved CIDRs verbatim via API v2 (never substituting Vultr's dynamic `source: "cloudflare"`), re-enforces the group quota with zero writes during reconciliation and drift checks, reports any drift accurately, and cleans up on destroy.

### US3 — Whole-Server Snapshots, Restore, Shutdown & Destroy
- `vultrServerApi` implements `ServerSnapshotApi`:
  - Finds app servers by tag (`opscrew-app:<app>` + `managed-by:opscrew`),
  - Creates whole-server snapshots (`POST /v2/snapshots`), polls `GET /v2/snapshots/{id}` until `status === "complete"`,
  - Lists OpsCrew snapshots (`opscrew-` prefix), deletes snapshots (`DELETE /v2/snapshots/{id}`),
  - Restores a snapshot onto an instance (`POST /v2/instances/{id}/restore`) and polls until active/ok,
  - Halts an instance (`POST /v2/instances/{id}/halt`) with clear warning that stopped instances continue billing until destroyed.

### US4 — Registry Conformance & User Documentation
- `@opscrew/providers` validates `vultr` at load and runs the full ADR 0029 conformance test suite over it.
- `docs/guide/vultr.md` documents API key creation (including IP Access Control), pricing/stopped-instance billing, firewall behavior (exact CIDRs, 50-rule planning precondition, and restricted-origin options such as an exact allowlist within 50 rules or a provider that holds the full list), automated backups & snapshots, resizing, and standalone OpenTofu/Terraform usage.

## Non-Goals / Constraints
- No live Vultr API calls in unit tests (all tests use injected fake `fetch` and deterministic fixtures).
- No contract changes to `CloudProviderDefinition` (`contractVersion: 1`).
- Keep additive shared-file wiring in a separate final commit so rebasing onto `main` after `0.2.13` is trivial.
