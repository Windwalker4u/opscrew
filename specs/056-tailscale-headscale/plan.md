# Implementation Plan: Tailscale and Headscale Private Mesh Network (Feature 056)

**Issue:** `#82` | **Zero new dependencies.**

## Package-by-Package Changes

1. **`@opscrew/core` (`packages/core/src/redact.ts`, `redact.test.ts`):**
   - Add `"tailscale-key"` pattern (`/(?<![A-Za-z0-9_-])tskey-(?:auth|api|client)-[A-Za-z0-9_-]{16,}/g`) to `TOKEN_PATTERNS` and `DEFAULT_REDACTION_RULES` so Tailscale auth/API/OAuth keys are always masked even if never explicitly registered.
2. **`@opscrew/plan-schema` (`packages/plan-schema/src/placement.ts`, `index.ts`, `schemas/plan.schema.json`, `placement.test.ts`):**
   - Add `MeshTagSchema`, `MeshConfigSchema` (`tailscale` | `headscale`), `MeshConfig` type, and optional `mesh: MeshConfigSchema.optional()` on `NetworkSchema`.
   - Add `TAILSCALE_INTERFACE = "tailscale0"` and `networkSshInterface(network, member)` returning `"tailscale0"` when `network.mesh !== undefined` else `networkInterface(member)`.
   - Regenerate `schemas/plan.schema.json` and add schema tests (HTTPS enforcement on Headscale `controlUrl`, tag format validation, backward compatibility for WireGuard plans).
3. **`@opscrew/iac-templates` (`packages/iac-templates/src/mesh/`):**
   - `HEADSCALE_PINNED_VERSION = "v0.28.0"`, `HEADSCALE_IMAGE = "ghcr.io/juanfont/headscale:v0.28.0"`, `TAILSCALE_PERSONAL_NOTICE`.
   - `renderMeshAclPolicy(plan)`: deterministic Tailscale/Headscale HuJSON policy (`tagOwners` + `acls`) covering inter-server published ports and operator SSH/dashboard/granted-DB access.
   - `renderHeadscaleConfig(...)` and `renderHeadscaleCompose(...)`: hardened Headscale `v0.28.0` server bundle (`policy.mode: file`, `read_only: true`, `cap_drop: [ALL]`).
   - `renderMeshJoinGuidance(plan)`: Tailscale & Headscale operator device join instructions (Linux, macOS, Windows, iOS, Android custom login server).
4. **`@opscrew/connector-ssh-host` (`packages/connectors/ssh-host/src/tailscale.ts`, `types.ts`, `public-ssh.ts`, `plan.ts`, `steps.ts`, `apply.ts`, `index.ts`):**
   - Add `"tailscale-mesh"` to `HOST_STEP_IDS` and `tailscaleAuthKey` to `ApplySecrets` / `SECRET_CHECKS`.
   - Allow `tailscale0` in `PublicSshParamsSchema.interface` (`wg-opscrew<N>` or `tailscale0`).
   - Implement `TailscaleMeshParamsSchema`, `tailscaleMeshStepFields`, `tailscaleMeshScripts` (ephemeral `0600` `/run/opscrew-tailscale.key` from stdin, `trap` cleanup, `--auth-key=file:...`, UFW `in on tailscale0` SSH rule), `planTailscaleMesh`, and read-only `readTailscaleStatus(remote)` (`tailscale status --json`).
5. **`@opscrew/agents` (`packages/agents/src/network/mesh.ts`, `host-plans.ts`, `read.ts`, `status/network.ts`, `vpn/list.ts`, `vpn/mesh.ts`, `secure/public-ssh.ts`):**
   - Implement `meshConfigure` / `vpnMesh` (writes `plan.network.mesh`, renders policy/Headscale files on request, joins servers through hash-approved `planTailscaleMesh` plans with stdin `tailscaleAuthKey`).
   - Extend `readNetwork` to read `tailscale status --json` when `plan.network.mesh` is set (keeping WireGuard path untouched when `mesh` is absent).
   - Extend `networkStatusLines`, `vpnList`, and `publicSshHostPlan` to surface mesh details (`Tailscale` / `Headscale (<controlUrl>)`, tags) and use `tailscale0` for `--close-public-ssh`.
6. **`opscrew` CLI (`packages/cli/src/commands/vpn.ts`, `vpn.test.ts`):**
   - Add `opscrew vpn mesh <provider>` (`tailscale` | `headscale`) with `--control-url`, `--tag`, `--operator-tag`, `--accept-dns`, `--policy`, `--headscale-config`, `--approve <hash>` (auth key via `OPSCREW_MESH_AUTHKEY` / `TS_AUTHKEY` or interactive masked prompt; never plaintext CLI flag).
7. **Docs (`docs/guide/private-network.md`):**
   - Document Tailscale (including Personal plan non-commercial notice), Headscale (`v0.28.0`, BSD-3-Clause, mobile/desktop custom login server), auth key handling, and closing public SSH over `tailscale0`.
