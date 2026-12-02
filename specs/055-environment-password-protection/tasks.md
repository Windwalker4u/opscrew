# Tasks: Environment Password Protection (055)

- [x] T5501: Research Caddy, nginx/musl, OpenLiteSpeed, and Cloudflare Access v5 requirements (`research.md`, `spec.md`, `plan.md`, `tasks.md`).
- [x] T5502: Implement pure-TS OpenBSD `$2b$` bcrypt helper and test vectors in `@opscrew/core`.
- [x] T5503: Add `security.basicAuth` and `security.cloudflareAccess` schemas, cross-field rules, tests, and regenerate `schemas/plan.schema.json`.
- [x] T5504: Render HTTP Basic Auth with health-route exemption across Caddy (including Portainer & previews), nginx, and OpenLiteSpeed, plus `.htpasswd` swap/rollback in `switch.ts`, with unit tests.
- [x] T5505: Extend `modules/cloudflare-access` and wire `module "access"` into `serverless.ts`, `tunnel.ts`, `index.ts`, and `own.ts`, with unit tests.
- [x] T5506: Wire `security.cloudflareAccess` through `siteRulesDesired`, `sharedDesired`, and `provisionCloudflareWorkers`, with unit tests.
- [x] T5507: Add SecOps policy checks (`basic-auth-hash-format`, `basic-auth-root-health-path`, `environment-protection-callbacks`, `cloudflare-access-applied`) and unit tests.
- [x] T5508: Add `--basic-auth` / `--no-basic-auth` / `--access-email` / `--no-access` to `setEnvironment` and `opscrew env set`, with unit tests.
- [x] T5509: Update `docs/guide/previews.md` and `docs/guide/reverse-proxy.md`, verify `shared-prose.test.ts`, Biome, typecheck, and all affected Vitest suites.
