# Tasks: Scaling Phase 2 (Feature 058)

## PR 1 — Wave A: Managed Cloud & Cloudflare Load Balancers
- [x] **T5801** Claim Issue `#84`, research provider LB resources & `kamal-proxy v0.10.2`, align shared-file plan with lead (`"edge" | "provider" | "cloudflare"`, provider & edge registries, 3-PR split, AWS excluded).
- [x] **T5802** Add optional `loadBalancer` capability to `CloudProviderDeclaration`, `loadBalancerModule` to `ProviderTerraform`, and `loadBalancing` to `EdgeProviderCapabilities`; update `scripts/gen-providers.ts`, `scripts/gen-provider-modules.ts`, and registry validators.
- [x] **T5803** Declare `loadBalancer` in `declaration.json` and ship vendored `load-balancer/*.tf` modules in `packages/providers/{hetzner,digitalocean,ovhcloud}` + Cloudflare v5 LB module in `packages/edge-providers/cloudflare`; run `pnpm gen:providers`.
- [x] **T5804** Extend `ScalingSchema.loadBalancer.kind` to `"edge" | "provider" | "cloudflare"` (zero provider IDs) with dynamic registry checks in `checkPlacement`, add registry-driven `renderManagedLoadBalancerFiles` / `managedLoadBalancerCost` in `@opscrew/iac-templates`, update `docs/guide/scaling.md`, verify, and open PR 1 (`feat(058): ...`).

## PR 2 — Wave A: Canary / Percentage Rollouts
- [ ] **T5805** Add `canary-rollout` host step + `readCanaryStatus` in `@opscrew/connector-ssh-host`, `runCanary`/`canaryStatus` in `@opscrew/agents`, `opscrew canary` CLI subcommand, and guide section; verify and open PR 2.

## PR 3 — Wave B: Bounded Standing Approvals (Constitution 1.13.0)
- [ ] **T5806** Add provider-neutral `scaling.autoscale` and `scaling.crashLoopRollback` schema fields (keeping `minCopies`, `maxCopies`, `monthlyBudgetCap` readable by AWS ECS) and deterministic bounded controllers (`autoscale.ts`, `crash-loop.ts`) + guide disclosures; verify and open PR 3.
