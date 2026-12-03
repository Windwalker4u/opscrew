# Implementation Plan: Scaling Phase 2 (Feature 058)

**Branch split (per lead guidance on #84):**
1. **PR 1 (`feat/058-wave-a-load-balancers`):** Wave A — Managed cloud & Cloudflare load balancers via provider & edge registries (zero provider IDs in `plan-schema`).
2. **PR 2 (`feat/058-wave-a-canary`):** Wave A — Canary / percentage rollouts via `kamal-proxy v0.10.2` (`opscrew canary`).
3. **PR 3 (`feat/058-wave-b-controllers`):** Wave B — Bounded autoscaling recipes & one-time crash-loop auto-rollback controllers.

*(AWS ECS target-tracking autoscaling in `packages/providers/aws` is owned by the core lead; Wave B's `minCopies`, `maxCopies`, and `monthlyBudgetCap` fields stay provider-neutral so ECS reads them directly.)*

## Architecture

### PR 1 — Managed Cloud & Cloudflare Load Balancers (Wave A)
1. **Registry-driven schema & capabilities (ADR 0029, ADR 0041, ADR 0038):**
   - `packages/contracts/src/provider.ts`: optional `loadBalancer` block on `CloudProviderDeclaration` (`{ defaultSize, priceKey, monthlyPrice, currency }`) and optional `loadBalancerModule` on `ProviderTerraform`.
   - `packages/contracts/src/edge-provider.ts`: optional `loadBalancing` block on `EdgeProviderCapabilities` (`{ baseMonthlyUsd, perAdditionalOriginUsd, module }`).
   - Provider packages (`packages/providers/hetzner`, `digitalocean`, `ovhcloud`) declare `loadBalancer` in `declaration.json` and ship their vendored HCL module under `load-balancer/*.tf`, embedded by `pnpm gen:provider-modules` / `pnpm gen:providers`.
   - `packages/edge-providers/cloudflare` ships its Cloudflare provider v5 Load Balancing module (`cloudflare_load_balancer_monitor`, `cloudflare_load_balancer_pool`, `cloudflare_load_balancer`).
2. **Plan Schema (`@opscrew/plan-schema`, zero provider IDs):**
   - `ScalingSchema.loadBalancer.kind`: `"edge" | "provider" | "cloudflare"` (with optional `size` and `healthCheckIntervalSeconds`).
   - `checkPlacement` reads `CLOUD_PROVIDER_DECLARATIONS` dynamically: refuses `"provider"` when the target provider has no `loadBalancer` capability (naming the providers that do) or when web copies span multiple providers; refuses `"cloudflare"` without Cloudflare DNS + domain.
3. **IaC Templates (`@opscrew/iac-templates`):**
   - `renderManagedLoadBalancerFiles(plan)` and `managedLoadBalancerCost(plan)` read exclusively from `cloudProvider(id)` and `edgeProvider("cloudflare")` — zero provider-ID branching.
   - `docs/guide/scaling.md` documents `"edge"`, `"provider"`, and `"cloudflare"` with transparent baseline pricing.

### PR 2 — Canary / Percentage Rollouts (Wave A)
- `canary-rollout` host step in `@opscrew/connector-ssh-host` (`start`, `set`, `enable`, `disable`, `promote`, `abort`) using `kamal-proxy v0.10.2` rollout commands + read-only `readCanaryStatus`.
- `runCanary` / `canaryStatus` in `@opscrew/agents` (hash-approved host plans) and `opscrew canary` CLI subcommand.

### PR 3 — Wave B Bounded Standing Approvals (Constitution 1.13.0 Principle I)
Exact limits quoted from `.specify/memory/constitution.md` (Principle I) that both Wave B controllers enforce:
> - "A project owner MAY approve a standing scaling recipe for one app and environment by the hash of the plan that installs it. The plan MUST identify the stateless copies it manages, the metric triggers and cooldowns, the minimum and maximum copy counts, and the monthly budget cap. The controller MUST enforce those bounds when acting, including across concurrent or retried decisions. It MUST refuse to scale out if it cannot establish that the resulting cost fits the cap, and MUST drain a copy before removing it. Permission to remove a copy or its dedicated server requires the destructive approval above when installing the recipe."
> - "A project owner MAY approve a crash-loop rollback for one app and environment by the hash of its plan. The plan MUST specify the restart threshold, post-deploy observation window and how to identify the previous known-good application release. If a release passes its initial health check and then crosses the threshold within that window, the controller MAY remove the crashing application copy and roll the application back once for that release. The rollback MUST keep the servers and data volumes. Any destructive removal requires the destructive approval above when the plan is installed. If compatibility with the current data schema cannot be established, the controller MUST stop and alert the owner. It MUST also alert the owner after a rollback. Database restores and schema changes are outside both approvals."
> - "Each controller's credential MUST be isolated to the approved app and environment. It MUST have no access to another environment's servers, data or secrets. If the provider cannot enforce that isolation, the standing approval MUST be refused."
> - "Both controllers MUST enforce their scope on the target, record their actions in the audit log, and require a newly approved plan for any change to the bounds. The plan, design summary and guide MUST state where each controller's credential is held, what it can reach, and who could use that credential to exceed the recipe's limits."

*Cooldown note:* Until live provider snapshot boot benchmarks refine minimum safe boot-to-ready durations, autoscaling recipes default to a conservative `300s` cooldown (`>= 60s` floor enforced by schema).
