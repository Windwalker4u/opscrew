# Tasks: Trusted-Proxy Adaptation in `opscrew adapt` (064)

- [x] T6401 Research official trusted-proxy mechanisms and minimum versions for Express, Laravel (11+ & 10), Django, and uvicorn (`specs/064-trusted-proxy-adapt/research.md`).
- [x] T6402 Add `"trusted-proxy"` to `CodeChangeKindSchema` and regenerate `plan.schema.json`.
- [x] T6403 Implement `detectTrustedProxy` and per-framework inspectors in `@opscrew/detect` (canonical `127.0.0.0/8`, Laravel 10 fallback, Django `settings/` package, CLI vs direct-Python uvicorn, `MAX_SOURCE_FILES` cap).
- [x] T6404 Gate `trusted-proxy` code-change derivation in `design/code-changes.ts` + `design/run.ts` strictly to OpsCrew-edge server targets and reuse shared helpers from `@opscrew/detect`.
- [x] T6405 Add `ENV FORWARDED_ALLOW_IPS` to generated FastAPI/uvicorn Dockerfiles in `packages/iac-templates/src/docker/stacks.ts` and update `docker.test.ts` snapshots.
- [x] T6406 Implement deterministic editors in `packages/agents/src/adapt/trusted-proxy.ts` (`ENV FORWARDED_ALLOW_IPS` for uvicorn Dockerfiles, fail-safe `manual` on surviving wildcards), wire into `adapt/run.ts`, `pr.ts`, and playbooks.
- [x] T6407 Add unit tests (literal CIDR assertions, Laravel 10, gunicorn `UvicornWorker`, `sh -c`, Django `settings/`, non-edge targets, `runAdapt` applied/skipped/manual) and update `docs/guide/reverse-proxy.md`.
- [x] T6408 Verify Biome, `json-schema.test.ts`, `docker.test.ts`, `detect`, `agents`, and monorepo `typecheck`.
