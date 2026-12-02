# Specification: Trusted-Proxy Adaptation in `opscrew adapt` (064)

## Goal

Detect missing or unsafe wildcard trusted-proxy settings in Express, Laravel (11+ and 10), Django,
and uvicorn/FastAPI apps deployed behind OpsCrew's shared edge reverse proxy, and configure safe
private/Docker CIDR proxy trust deterministically during `opscrew adapt` (and in OpsCrew's generated
FastAPI/uvicorn Dockerfiles) without ever writing wildcard `"*"`.

## Requirements

1. **Plan schema (`@opscrew/plan-schema`):**
   - Add `"trusted-proxy"` to `CodeChangeKindSchema` and regenerate `plan.schema.json`.
2. **Edge-only derivation (`packages/agents/src/design/code-changes.ts`):**
   - Derive `trusted-proxy` code changes **only** for server targets fronted by OpsCrew's own edge
     (`isCloudProvider(provider)`, `own`, `portainer`, `localhost`).
   - Never derive `trusted-proxy` changes for managed clouds (`aws`, `azure`, `gcp`), serverless
     targets (`cloudflare-workers`, `github-pages`), or shared hosting (`hosting`).
3. **Detection (`packages/detect/src/trusted-proxy.ts`):**
   - Classify each supported framework into `"safe"`, `"missing"`, or `"unsafe-wildcard"`:
     - **Express:** detect missing `trust proxy`, `false`, `true`, `enable("trust proxy")`, `"*"`,
       or already-safe values; cap source scan with `MAX_SOURCE_FILES`.
     - **Laravel:** inspect `bootstrap/app.php` (Laravel 11+) and fall back to
       `app/Http/Middleware/TrustProxies.php` (Laravel 10) when `bootstrap/app.php` has no
       `->withMiddleware()` block.
     - **Django:** inspect `settings.py` and `settings/` package layouts (reusing
       `signals.djangoSettings.path` when available).
     - **uvicorn / FastAPI:** inspect user Dockerfiles (`uvicorn`, `sh -c`, `gunicorn -k
       uvicorn.workers.UvicornWorker`); skip dead `if __name__ == "__main__": uvicorn.run(...)`
       when the container starts via CLI; inspect `uvicorn.run(...)` only when started via Python
       directly.
4. **Safe private-range CIDR set (never wildcard `"*"`):**
   - Use canonical network addresses:
     `127.0.0.0/8`, `::1/128`, `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `fc00::/7` (Express
     uses `["loopback", "uniquelocal"]`).
5. **Deterministic adaptation (`packages/agents/src/adapt/trusted-proxy.ts`, `stacks.ts`, `run.ts`):**
   - **Generated FastAPI/uvicorn Dockerfiles (`stacks.ts`):** include
     `ENV FORWARDED_ALLOW_IPS="127.0.0.0/8,::1/128,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,fc00::/7"`.
   - **User uvicorn Dockerfiles:** insert `ENV FORWARDED_ALLOW_IPS="..."` before `CMD`/`ENTRYPOINT`
     (replacing any wildcard `ENV` or `--forwarded-allow-ips "*"` / `--no-proxy-headers`) without
     rewriting `CMD` so `gunicorn UvicornWorker` and `sh -c` stay valid.
   - **Surviving wildcards:** whenever an unsafe wildcard setting cannot be safely replaced in place
     (e.g. Laravel `trustProxies(headers: ..., at: '*')` or `at: ['10.0.0.0/8', '*']`), return
     `manual` rather than inserting a second call that hides the surviving wildcard.
   - **Auditability & review:** all edits flow through `runAdapt`'s normal branch, commit, and PR
     workflow with `applied`, `skipped`, and `manual` statuses.
6. **Documentation (`docs/guide/reverse-proxy.md`):**
   - Document the safe CIDR ranges (`127.0.0.0/8`, ...), edge-only scope, uvicorn `ENV` approach,
     and per-framework behavior.
