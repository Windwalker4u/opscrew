# Plan: Vultr Cloud Server Provider (Feature 037)

**Feature:** `037-more-server-providers` | **Issue:** `#73` | **Branch:** `feat/037-vultr`

## Architecture & Package Layout

### Commit 1 — Isolated Provider Package, Specs & Guide (zero shared-file conflicts)
- `specs/037-more-server-providers/{research,spec,plan,tasks}.md`
- `packages/providers/vultr/`:
  - `package.json`, `tsconfig.json`, `vitest.config.ts`
  - `module/{versions,variables,main,outputs}.tf` -> embedded via `pnpm gen:provider-modules` into `src/generated/module.ts`
  - `src/static-prices.ts` — dated static fallback (`2026-11-28`): 5 `vc2-*` plans (USD/mo & hourly), 16 regions, `BACKUP_PERCENT = 20`, `SNAPSHOT_PER_GB_MONTH = 0.05`
  - `src/client.ts` — typed Vultr API v2 HTTP client (`Authorization: Bearer`, Zod-validated responses, cursor pagination, 429/503 retry with backoff, redaction, plain-English error messages including 403 IP allowlist guidance)
  - `src/catalog.ts` — `VultrCatalog` (live `GET /v2/plans` mapping `vc2-*` shared & `voc-c-*` dedicated) and `StaticVultrCatalog`
  - `src/servers.ts` — `vultrServerApi` (`listServers`, `takeSnapshot`, `listSnapshots`, `deleteSnapshot`, `restoreSnapshot`, `shutdownServer`)
  - `src/firewalls.ts` — `vultrFirewallApi` (`sync`, `differences`, `remove`) reconciling exact approved CIDRs into `vultr_firewall_group` rules and enforcing Vultr's 50-rule group quota before any writes (paired with a blocking Terraform precondition in `module/main.tf` that rejects over-quota plans before apply)
  - `src/connector.ts` — `vultrConnector` (`VpsConnector` + `verifyCredentials` via `GET /v2/account`)
  - `src/definition.ts` — `CloudProviderDefinition` (`contractVersion: 1`, `id: "vultr"`, `connectorFirewall: true`, `SECOPS` rules/attached/backups/sshKeyAttribute=`"ssh_key_ids"`)
  - `src/index.ts` — root exports
  - Unit tests (`client.test.ts`, `catalog.test.ts`, `servers.test.ts`, `firewalls.test.ts`, `connector.test.ts`, `definition.test.ts`)
- `docs/guide/vultr.md`

### Commit 2 — Additive Shared-File Wiring (cleanly rebasable onto `main`)
- `packages/contracts/src/common.ts` (or wherever `ProviderId` / `VpsProviderId` live) — add `"vultr"`
- `packages/plan-schema/src/enums.ts` & `packages/plan-schema/src/plan.ts` (or `DEFAULT_IMAGES`) + regenerate JSON schemas — add `"vultr"` and `vultr: "2284"`
- `packages/providers/registry/package.json` & `src/index.ts` & `src/index.test.ts` — add `@opscrew/provider-vultr` to `CLOUD_PROVIDERS`
- `packages/core/src/env.ts` — add `"VULTR_"` to scrubbed credential prefixes
- `packages/cli/package.json` (if provider deps are listed there) & `pnpm-lock.yaml`
- `plugin/.codex-plugin/plugin.json`, `docs/guide/mcp-clients.md`, `docs/guide/index.md` — add `VULTR_API_KEY` and guide link

## Key Technical Decisions
1. **Firewall (`connectorFirewall: true` + Terraform-owned `vultr_firewall_group`):** Instance attaches to `vultr_firewall_group.this` at creation (zero exposed boot window), `vultr_firewall_group.this` carries a blocking `lifecycle.precondition` that rejects plans requiring more than 50 rules during planning before Terraform can create a billable instance, `terraform_data.firewall` gives SecOps full rule visibility without contract changes, and `vultrFirewallApi` reconciles the exact approved CIDRs verbatim without substituting `source: "cloudflare"`.
2. **SecOps `sshKeyAttribute` & `backups`:** `vultr_instance` uses `ssh_key_ids` (list) and `backups = "enabled" | "disabled"` (string), so `SECOPS` sets `sshKeyAttribute: "ssh_key_ids"` and `backups: (server) => server.values.backups === "enabled"`.
3. **Ubuntu 24.04 LTS `os_id`:** `DEFAULT_IMAGES.vultr = "2284"`, converted via `tonumber(var.image)` in HCL.
4. **No secret-format false positives:** Vultr keys are raw 36-char uppercase alphanumeric strings without a prefix; keep `tokenRules: []` and scrub `VULTR_` in `packages/core/src/env.ts` + register with `Redactor`.
