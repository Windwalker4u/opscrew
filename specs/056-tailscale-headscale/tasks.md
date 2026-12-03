# Tasks: Tailscale and Headscale Private Mesh Network (Feature 056)

- [x] **T5601** Research Tailscale (auth keys, tags, ACLs, Personal plan non-commercial notice) and Headscale (`v0.28.0`, BSD-3-Clause, ACL support, mobile/desktop custom login server) in `specs/056-tailscale-headscale/research.md`.
- [x] **T5602** Write `spec.md`, `plan.md`, and `tasks.md` under `specs/056-tailscale-headscale/`.
- [x] **T5603** Add `tailscale-key` redaction rule in `@opscrew/core` and `MeshConfigSchema` (`network.mesh`) + `networkSshInterface` in `@opscrew/plan-schema`, regenerating `schemas/plan.schema.json`.
- [x] **T5604** Implement Tailscale/Headscale ACL policy renderer, pinned Headscale `v0.28.0` config/compose renderer, and operator join guidance in `@opscrew/iac-templates`.
- [x] **T5605** Implement hash-approved `tailscale-mesh` host step, `tailscaleAuthKey` stdin secret delivery, `tailscale0` `public-ssh` support, and read-only `readTailscaleStatus` in `@opscrew/connector-ssh-host`.
- [x] **T5606** Wire `vpnMesh`, `readNetwork` mesh status, `networkStatusLines`, `vpnList`, and `publicSshHostPlan` in `@opscrew/agents`, plus `opscrew vpn mesh` in `@opscrew/cli`.
- [x] **T5607** Document Tailscale and Headscale in `docs/guide/private-network.md` and verify `shared-prose.test.ts`.
- [x] **T5608** Run Biome (`format` + `lint`), all affected Vitest test suites, typecheck across touched packages, and `opscrew` CLI build; rebase onto `origin/main`, commit, push, and open PR resolving `#82`.
