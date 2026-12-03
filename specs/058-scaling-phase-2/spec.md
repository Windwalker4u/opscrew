# Feature Specification: Scaling Phase 2 (Feature 058)

**Feature Branch:** `feat/058-scaling-phase-2`  
**Issue:** `#84`  
**Status:** Wave A & Wave B foundation in progress  
**Research:** [research.md](research.md)

## Overview

Feature `058` builds Phase 2 on top of Feature `033` (Phase 1 manual copies + front-server WireGuard load balancing):

- **Wave A (ordinary hash-approved plans, no standing approvals):**
  - **US1 — Managed Cloud Load Balancers:** Opt-in managed load balancers (`kind: "provider"` for Hetzner Cloud, DigitalOcean, and OVHcloud via their provider packages, and `kind: "cloudflare"` for Cloudflare Load Balancing via `@opscrew/edge-providers`) alongside Phase 1's `$0` `"edge"` front-server load balancer, wired into the root module, priced in `design` from dated per-size tables, and cut over through an ordered, reversible plan.
  - **US2 — Canary / Percentage Rollouts:** Staged traffic splits (`1%–99%`) using `kamal-proxy v0.10.2`'s native `rollout` commands (`start`, `set --percent`, `promote`, `abort`, `status`), gated by hash-approved host plans.
- **Wave B (Constitution 1.13.0 bounded standing approvals):**
  - **US3 — Bounded Autoscaling Recipes:** Hash-approved scaling recipes with min/max copies, metric triggers, cooldowns, monthly budget cap enforcement, graceful drain before removal, isolated credential checks, and audit logging.
  - **US4 — One-Time Crash-Loop Auto-Rollback:** Hash-approved post-deploy crash-loop detector that rolls back at most once per release when restart count crosses threshold inside the observation window, stops and alerts if schema compatibility cannot be established, keeps servers and data volumes intact, and alerts the owner.

## Acceptance Criteria

### US1 — Managed Cloud Load Balancers
- `plan.scaling.loadBalancer.kind` supports `"edge"` (default, Phase 1 unchanged), `"provider"` (the servers' own cloud provider's managed LB, declared via `declaration.json` and shipped in that provider's package per ADR 0029/0041), and `"cloudflare"` (Cloudflare Load Balancing via `@opscrew/edge-providers`). Zero provider IDs appear in `plan-schema`.
- `checkPlacement` queries `CLOUD_PROVIDER_DECLARATIONS` dynamically: refuses `"provider"` when the target provider has no `loadBalancer` capability (naming the providers that do) or when web copies span multiple providers; refuses `"cloudflare"` without Cloudflare DNS and domain.
- Vendored HCL modules pass Terraform/OpenTofu >= 1.6 common-dialect checks and expose `load_balancer_id` and `load_balancer_ipv4` / `load_balancer_hostname`.
- `design` / cost estimation includes baseline managed LB monthly prices before approval (live provider prices win when available; DigitalOcean uses fakes only).

### US2 — Canary / Percentage Rollouts
- `canary-rollout` host step in `@opscrew/connector-ssh-host` supports actions `"deploy"`, `"set"`, `"enable"`, `"disable"`, `"promote"`, and `"abort"`, validating image digests (`@sha256:...`), percentages (`1–99`), and container names strictly with zod.
- `opscrew canary start|set|promote|abort|status` inspects the server, builds a hash-bound host plan, requires approval bound to its SHA-256 hash (`--approve <hash>` in scripts), and prints status cleanly without leaking secrets.

### US3 — Bounded Autoscaling Recipes (Constitution 1.13.0)
- `plan.scaling.autoscale` schema requires `minCopies >= 1`, `maxCopies > minCopies`, `cooldownSeconds >= 60`, `monthlyBudgetCap` (`amount > 0`, `currency`), at least one metric trigger, and `credentialScope` metadata.
- Deterministic controller evaluator enforces:
  - Copy count strictly within `[minCopies, maxCopies]`.
  - Cooldown respected across concurrent/retried evaluations (no flapping).
  - Hard budget cap gate: refuses scale-out whenever projected cost is unknown or exceeds `monthlyBudgetCap`.
  - Graceful drain required before scale-in removal.
  - Refuses installation if provider cannot isolate the controller credential to the approved app and environment, and requires `allowDestroy` + typed confirmation when scale-in removal is enabled.
  - Every evaluation/action appends a redacted audit record.

### US4 — One-Time Crash-Loop Auto-Rollback (Constitution 1.13.0)
- `plan.scaling.crashLoopRollback` schema requires `restartThreshold >= 2`, `observationWindowSeconds` (`60–3600`), and `schemaCompatibility` check policy.
- Deterministic controller evaluator enforces:
  - Acts ONLY after initial health check passed and `restarts >= restartThreshold` within `observationWindowSeconds`.
  - Executes at most **one** rollback per release digest (never loops on repeated crashes).
  - Refuses rollback and emits an owner alert when schema compatibility is `"incompatible"` or `"unknown"`.
  - Preserves all servers and data volumes (never restores DB or modifies schema).
  - Always emits an owner alert and audit entry on rollback or stop.
