# Tasks: Vultr Cloud Server Provider (Feature 037)

**Feature:** `037-more-server-providers` | **Issue:** `#73`

## Phase 1 — Research & Spec Kit
- [x] T3701 Research official Vultr API v2, `vultr/vultr` Terraform provider, firewall 50-rule limit, billing, regions, snapshots, and backups (`specs/037-more-server-providers/research.md`)
- [x] T3702 Write `spec.md`, `plan.md`, and `tasks.md`

## Phase 2 — Vendored Terraform Module & Provider Package (`packages/providers/vultr/`)
- [x] T3703 Create `packages/providers/vultr/` scaffolding (`package.json`, `tsconfig.json`, `vitest.config.ts`) and vendored HCL module (`module/{versions,variables,main,outputs}.tf`), and generate `src/generated/module.ts`
- [x] T3704 Implement `src/static-prices.ts` and `src/client.ts` (typed Vultr API v2 client with cursor pagination, backoff retry, Zod validation, redaction) with `src/client.test.ts`
- [x] T3705 Implement `src/catalog.ts` (`VultrCatalog` live API & `StaticVultrCatalog` fallback) with `src/catalog.test.ts`
- [x] T3706 Implement `src/servers.ts` (`vultrServerApi`: tag lookup, snapshot take/list/delete/restore, halt) with `src/servers.test.ts`
- [x] T3707 Implement `src/firewalls.ts` (`vultrFirewallApi`: group lookup/create/sync/diff/remove, exact approved CIDRs, 50-rule quota enforcement before writes, paired with a blocking Terraform planning precondition in `module/main.tf`) with `src/firewalls.test.ts` and rendered Terraform boundary test (`packages/iac-templates/src/infra/vultr.test.ts`)
- [x] T3708 Implement `src/connector.ts`, `src/definition.ts` (`CloudProviderDefinition` + `SECOPS`), and `src/index.ts` with `src/connector.test.ts` and `src/definition.test.ts`
- [x] T3709 Write user guide `docs/guide/vultr.md`

## Phase 3 — Additive Shared-File Wiring (clean final commit)
- [x] T3710 Wire `vultr` into `packages/contracts`, `packages/plan-schema` (enums, `DEFAULT_IMAGES`, regenerated schemas), `packages/providers/registry` (and conformance tests), `packages/core/src/env.ts`, `packages/secops` (module-scoped `connectorFirewall` policy matching), `plugin/`, and `docs/guide/`

## Phase 4 — Verification & PR
- [x] T3711 Run `pnpm format`, `pnpm lint`, `pnpm typecheck`, `@opscrew/provider-vultr` tests, `@opscrew/providers` conformance tests, `@opscrew/plan-schema`, `@opscrew/secops`, `@opscrew/iac-templates`, `@opscrew/mcp-server`, `@opscrew/agents`, and `opscrew` CLI tests + build; rebased cleanly onto post-`0.2.13` `origin/main` (with Kamatera), push to `fork/feat/037-vultr`, and open PR resolving `#73`
