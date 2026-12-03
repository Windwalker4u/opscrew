# Implementation Plan: Tailscale and Headscale Private Mesh Network (Feature 056)

**Issue:** `#82` | **Zero new dependencies.**

## Scope Split (Approved by Core Lead)

- **PR 1 (this PR):**
  - Standalone mesh-only mode (`plan.network.mesh` without WireGuard `range`/`members`/`wireguard_port` or WireGuard host plans), plus additive mesh mode beside an existing WireGuard network.
  - Recording each joined server's private tailnet IPv4 (and optional MagicDNS name) in `plan.network.mesh.nodes`, so OpsCrew reaches servers (`privateReach`) and publishes private services (Portainer, extra-server databases, monitoring stack) on their tailnet addresses.
  - `opscrew secure --close-public-ssh` / `--open-public-ssh` on mesh-only apps (verifies this computer is connected to the tailnet, keeps SSH on `tailscale0`, connects over the tailnet address), and refusing `opscrew vpn mesh --remove` while public SSH is closed and the mesh is the only private path.
  - Merging, validating, and writing least-privilege ACLs:
    - **Tailscale:** Policy API v2 via OAuth client credentials scoped solely to `policy_file` (`GET /acl` + `ETag`, HuJSON-aware merge preserving user rules, `POST /acl/validate`, SHA-256 hash-approved diff, `POST /acl` with `If-Match`).
    - **Headscale:** Explicit `groups["group:opscrew-admins"]` (never `autogroup:admin`), validated with `headscale check policy --file` and applied via `headscale policy set --file` or policy file + reload inside the hash-approved `tailscale-mesh` host step.
  - Read-only `tailscale` host inspection and `tailscale-mesh` drift detection (including detecting a server that left the mesh).
  - Pinned Headscale `v0.29.8` config/compose rendering and user documentation for running Headscale until PR 2 lands.
- **PR 2 (follow-up 056 PR):**
  - Deploying and managing the self-hosted Headscale coordinator itself on the user's own server behind TLS through OpsCrew's Caddy edge proxy (with pinned `v0.29.8` image, version tracking in `plan.yaml`, and sequential upgrade checks).

## Package-by-Package Changes

1. **`@opscrew/core` (`packages/core/src/mesh.ts`, `redact.ts`, `testing/fake-secrets.ts`):**
   - Single source of truth for `TAILSCALE_INTERFACE = "tailscale0"`, `MeshTagSchema`, and `MeshControlUrlSchema` (HTTPS only, refuses embedded credentials).
   - Redact both Tailscale (`tskey-*`) and Headscale (`hskey-*`) keys in `TOKEN_PATTERNS["tailscale-key"]`, and provide `fakeSecret("tailscale-key")` and `fakeSecret("headscale-key")` in `@opscrew/core/testing`.
2. **`@opscrew/plan-schema` (`packages/plan-schema/src/placement.ts`, `index.ts`, `schemas/plan.schema.json`):**
   - Re-export `TAILSCALE_INTERFACE`, `MeshTagSchema`, and `MeshControlUrlSchema` from `@opscrew/core`.
   - Allow mesh-only `NetworkSchema` (`range` optional, `members` default `[]`, `mesh.nodes` holding each joined server's private tailnet IPv4 and optional MagicDNS name; no unused `tailnet` or `version` fields).
   - Export `isMeshOnlyNetwork`, `networkMemberAddress`, and `networkSshInterface(network, member?)`.
   - Regenerate `schemas/plan.schema.json`.
3. **`@opscrew/iac-templates` (`packages/iac-templates/src/mesh/`, `runtime/network.ts`, `runbook/network.ts`):**
   - Pin `HEADSCALE_PINNED_VERSION = "v0.29.8"` and `HEADSCALE_IMAGE = "ghcr.io/juanfont/headscale:v0.29.8"`.
   - `buildMeshAclPolicy` / `renderMeshAclPolicy`: Tailscale uses `autogroup:admin`; Headscale uses explicit `groups["group:opscrew-admins"]` and never emits `autogroup:admin`.
   - `stripHujson` + `mergeMeshAclPolicy`: preserves all user rules/sections while updating only OpsCrew's managed tags and ACLs, producing a concise line diff.
   - Update `privateAddress` to resolve WireGuard members or mesh tailnet addresses (`networkMemberAddress`), and update `runbook/network.ts` for mesh-only mode.
4. **`@opscrew/connector-ssh-host` (`packages/connectors/ssh-host/src/tailscale.ts`, `facts.ts`, `inspect.ts`, `plan.ts`, `public-ssh.ts`):**
   - Reuse `TAILSCALE_INTERFACE`, `MeshTagSchema`, and `MeshControlUrlSchema` from `@opscrew/core`.
   - Fix removal UFW check to match `ufw status` (`<port>/tcp on tailscale0`) and `ufw show added`, and fix join check to match `Self.HostName` only (never a peer's `HostName`).
   - Support validated Headscale CLI policy apply (`headscale check policy --file` + `headscale policy set --file` / reload) inside the `tailscale-mesh` host step, plus read-only `readHeadscalePolicy` and `TAILSCALE_INSPECT_SNIPPET`.
5. **`@opscrew/agents` (`network/tailscale-api.ts`, `vpn/mesh.ts`, `secure/public-ssh.ts`, `shared/server-address.ts`, `status/network.ts`, `drift/host.ts`, `drift/servers.ts`, `provision/*`):**
   - Mesh-only `vpnMesh` (no WireGuard allocation/keys; skips WireGuard `applyNetworkPlans` in `provision`), reusable non-ephemeral tagged auth key guidance, tailnet node recording, Tailscale Policy API v2 merge/validate/write, Headscale CLI policy apply, and refused `--remove` while public SSH is closed.
   - Mesh-only `secure --close-public-ssh` / `--open-public-ssh`, `privateReach`, `networkStatusLines` (no WireGuard range in mesh-only mode), and `tailscale-mesh` drift details.
6. **`opscrew` CLI (`packages/cli/src/commands/vpn.ts`) & Docs (`docs/guide/private-network.md`):**
   - Fix `--plan-only` help, align `--operator-tag` to `-operator`, add `--apply-policy` and `--admin-user`, support `--approve <hash>` for Tailscale ACL policy updates, and update user docs to `v0.29.8` and reusable non-ephemeral tagged keys.
