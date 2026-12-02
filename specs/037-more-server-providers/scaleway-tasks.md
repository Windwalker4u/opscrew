# Tasks: Scaleway Cloud Server Provider (Feature 037, Issue #75)

## Phase 1 — Official Research
- [x] T3741 Verify Scaleway Instance API v1, Product Catalog API v2alpha1, Marketplace `ubuntu_noble`, and `scaleway/scaleway` v2.49.0 Terraform schema (`specs/037-more-server-providers/scaleway-research.md`)

## Phase 2 — Isolated Provider Package & Guide (`packages/providers/scaleway/`)
- [x] T3742 Scaffold `@opscrew/provider-scaleway` and vendored Terraform module (`module/{versions,variables,main,outputs}.tf`, generated `src/generated/module.ts`)
- [x] T3743 Implement `src/static-prices.ts`, `src/client.ts` (read-only retries, pagination bounds, redaction), and `src/catalog.ts` (live EUR pricing + zonal availability join) with `client.test.ts` and `catalog.test.ts`
- [x] T3744 Implement `src/servers.ts` (single-volume safety checks before capture & restore, volume-swap restore, power actions), `src/connector.ts`, `src/definition.ts`, and `src/index.ts` with `servers.test.ts`, `connector.test.ts`, and `definition.test.ts`
- [x] T3745 Write `docs/guide/scaleway.md`

## Phase 3 — Additive Shared-File Wiring & Verification
- [x] T3746 Wire `scaleway` into `packages/contracts`, `packages/plan-schema` (+ regenerated JSON schemas), `packages/providers/registry`, `packages/core/src/env.ts`, `packages/cli/package.json`, `plugin/`, `docs/guide/`, and test fixtures
- [x] T3747 Validate `module/*.tf` with OpenTofu against `scaleway/scaleway v2.49.0`, run live public-API catalog smoke check, run `pnpm check` / targeted suites + CLI build, push `feat/037-scaleway`, and open PR resolving `#75`
