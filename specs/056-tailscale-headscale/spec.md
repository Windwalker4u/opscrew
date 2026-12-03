# Specification: Tailscale and Headscale Private Mesh Network (Feature 056)

**Status:** Draft -> Ready for Implementation | **Issue:** `#82`

## Problem Statement

Feature `018` links an app's servers and operator devices over plain WireGuard (`wg-opscrew0`) with zero external accounts, but requires opening a UDP port on every server and manually re-importing `.conf` files whenever a server is added. Some users already run a Tailscale tailnet or prefer a self-hosted Headscale coordinator (`BSD-3-Clause`) for NAT traversal, automatic peer discovery, and official mobile/desktop apps.

## User Stories

### US-1: Configure Tailscale or Headscale in `plan.yaml` alongside plain WireGuard
As a user, I can opt into `network.mesh` (`provider: "tailscale"` or `provider: "headscale"` with HTTPS `controlUrl`, pinned `version`, and ACL `tags`) without breaking existing plain WireGuard plans. When choosing Tailscale, OpsCrew clearly reminds me that Tailscale's free Personal plan is for non-commercial use only.

### US-2: Join servers under hash-approved host plans with zero secret leakage
As an operator, I can join each app server to my Tailscale tailnet or Headscale coordinator through a hash-approved `tailscale-mesh` host plan (`opscrew vpn mesh <tailscale|headscale> --approve <hash>`). The auth key is read from an environment variable (`OPSCREW_MESH_AUTHKEY` / `TS_AUTHKEY`) or masked terminal prompt, delivered only over SSH stdin to an ephemeral `0600` `/run/opscrew-tailscale.key` file removed on exit, and never written to git, `plan.yaml`, logs, audit logs, cloud-init, or Terraform state.

### US-3: Render least-privilege ACL policy and pinned Headscale config
As an operator, I can render a least-privilege Tailscale/Headscale HuJSON ACL policy (`--policy`) matching the app's server tags, operator tag, and enabled private ports, and for Headscale I can render a pinned `v0.28.0` `config.yaml` and hardened `compose.yaml` (`--headscale-config`).

### US-4: Status, VPN listing, and closing public SSH over `tailscale0`
As an operator using Tailscale or Headscale, `opscrew status` and `opscrew vpn list` show the mesh provider, control URL, tags, and live peer status from read-only `tailscale status --json`, and `opscrew secure --close-public-ssh` keeps SSH reachable on `tailscale0`.

## Functional Requirements

- **FR-5601 (Plan schema):** Add optional `network.mesh` discriminated union (`tailscale` | `headscale`) to `NetworkSchema` in `packages/plan-schema/src/placement.ts` and regenerate `schemas/plan.schema.json`. Existing WireGuard plans remain 100% valid with `mesh` omitted.
- **FR-5602 (Secret hygiene & redaction):** Add `tskey-(?:auth|api|client)-...` to `@opscrew/core` `TOKEN_PATTERNS` and `DEFAULT_REDACTION_RULES`; accept auth keys only via env (`OPSCREW_MESH_AUTHKEY` / `TS_AUTHKEY`) or masked prompt (never CLI flag); never store auth keys in `plan.yaml`, host-plan params, Terraform state, cloud-init, or logs.
- **FR-5603 (Host plan & apply):** Add hash-approved `tailscale-mesh` step in `@opscrew/connector-ssh-host` (`planTailscaleMesh`, `tailscaleMeshScripts`, `tailscaleAuthKey` stdin secret check, `readTailscaleStatus`), and allow `tailscale0` in `public-ssh` firewall plans when `plan.network.mesh` is configured.
- **FR-5604 (ACL policy & Headscale bundle):** Add deterministic `renderMeshAclPolicy`, `renderHeadscaleConfig`, `renderHeadscaleCompose`, and `renderMeshJoinGuidance` (including `TAILSCALE_PERSONAL_NOTICE` and Headscale `v0.28.0` `BSD-3-Clause` details) in `@opscrew/iac-templates`.
- **FR-5605 (Agents & CLI):** Wire `opscrew vpn mesh <tailscale|headscale>`, `opscrew vpn list`, `opscrew status`, and `opscrew secure --close-public-ssh` / `--open-public-ssh` to support mesh networks cleanly alongside plain WireGuard.
- **FR-5606 (Documentation):** Update `docs/guide/private-network.md` covering Tailscale (with Personal non-commercial notice), Headscale (`v0.28.0`, BSD-3-Clause, mobile/desktop custom login-server settings), auth key hygiene, and closing public SSH.
