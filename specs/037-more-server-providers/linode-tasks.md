# Tasks: Akamai Cloud (Linode) Provider (Feature 037, Issue #74)

- [x] Research official Linode API v4 (`/v4/linode/types`, `/v4/regions`, `/v4/images`, `/v4/firewalls`, `/v4/linode/instances`) and `linode/linode` `~> 4.10.0` Terraform provider (`linode-research.md`)
- [x] Scaffold `@opscrew/provider-linode` (`packages/providers/linode/`), vendored Terraform module (`module/*.tf`), and generated `src/generated/module.ts`
- [x] Implement `src/static-prices.ts`, `src/client.ts`, `src/catalog.ts`, `src/servers.ts`, `src/connector.ts`, `src/definition.ts`, `src/index.ts`, and colocated unit tests against fakes
- [x] Write user guide `docs/guide/linode.md`
- [x] Wire `linode` into shared files in a clean final additive commit (`packages/contracts`, `packages/plan-schema` + regenerated schemas, `packages/providers/registry`, `packages/core/src/env.ts`, `packages/cli/package.json`, `plugin/`, `docs/guide/`, and provider-enumeration test fixtures)
- [x] Verify lint, full typecheck, `@opscrew/provider-linode`, `@opscrew/providers` conformance, `@opscrew/plan-schema`, `@opscrew/iac-templates`, `@opscrew/secops`, `@opscrew/mcp-server`, `@opscrew/agents`, and `opscrew` CLI tests + build, then push and open PR resolving `#74`
