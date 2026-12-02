# Plan: Trusted-Proxy Adaptation in `opscrew adapt` (064)

## Design Decisions

1. **Additive schema change (`packages/plan-schema/src/enums.ts`):** Add `"trusted-proxy"` to
   `CodeChangeKindSchema` and regenerate `packages/plan-schema/schemas/plan.schema.json`.
2. **Shared file/path helpers (`@opscrew/detect` → `@opscrew/agents`):** Export `MAX_SOURCE_FILES`,
   `TEST_FILE`, `DJANGO_SETTINGS`, `isRootDir`, `isInDir`, and `pathDepth` from `@opscrew/detect`
   and reuse them in `packages/agents/src/design/code-changes.ts` alongside passing
   `signals.djangoSettings.path` into `detectTrustedProxy`.
3. **Target gating (`deriveCodeChanges`):** Accept optional `targetProvider` (passed from
   `chosen.target.provider` in `design/run.ts`) and derive `trusted-proxy` only when
   `usesOpsCrewEdge(targetProvider)` is true (VPS cloud providers, `own`, `portainer`, `localhost`).
4. **Uvicorn via `ENV FORWARDED_ALLOW_IPS` (`stacks.ts` and `adapt/trusted-proxy.ts`):**
   - Add `ENV FORWARDED_ALLOW_IPS="127.0.0.0/8,::1/128,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,fc00::/7"`
     directly to `fastapiDockerfile` and uvicorn-based `pythonGenericDockerfile` in
     `packages/iac-templates/src/docker/stacks.ts`.
   - In `editUvicornTrustedProxy`, insert `ENV FORWARDED_ALLOW_IPS="..."` before the uvicorn
     `CMD`/`ENTRYPOINT` instead of mutating `CMD`, and replace explicit wildcard `ENV` or CLI
     `--forwarded-allow-ips "*"` / `--no-proxy-headers` flags in place.
5. **Fail-safe `manual` fallback:** Never insert a duplicate call over an unreplaced wildcard in
   Laravel (`bootstrap/app.php`), Express, or uvicorn Dockerfiles; re-inspect edited output and
   return `manual` whenever a wildcard survives.

## Verification Plan

- `pnpm --filter @opscrew/plan-schema exec vitest run src/json-schema.test.ts`
- `pnpm --filter @opscrew/iac-templates exec vitest run src/docker/docker.test.ts` (update FastAPI
  Dockerfile snapshot for the new `ENV FORWARDED_ALLOW_IPS` line)
- `pnpm --filter @opscrew/detect exec vitest run src/trusted-proxy.test.ts`
- `pnpm --filter @opscrew/agents exec vitest run src/design/code-changes.test.ts src/adapt/trusted-proxy.test.ts src/adapt/run.test.ts`
- `pnpm exec biome check` on all touched files
- `pnpm turbo run typecheck` across the monorepo
