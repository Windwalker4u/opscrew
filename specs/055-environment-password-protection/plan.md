# Plan: Environment Password Protection (055)

## Architecture

1. **`@opscrew/core` (`src/crypto/bcrypt.ts`)**
   - Pure-TypeScript OpenBSD `$2b$` bcrypt (`hashBasicAuthPassword`, `verifyBcryptHash`, `isBcryptHash`, `BCRYPT_HASH_PATTERN`, `formatHtpasswdLine`).
   - Verified against official OpenBSD / `crypt_blowfish` test vectors and timing-safe comparison.

2. **`@opscrew/plan-schema` (`src/plan.ts`, `schemas/plan.schema.json`)**
   - Add `BasicAuthSchema` (`security.basicAuth`) and `CloudflareAccessSchema` (`security.cloudflareAccess`).
   - Enforce target and DNS compatibility in `DeployPlanObjectSchema.superRefine`.
   - Regenerate `schemas/plan.schema.json`.

3. **`@opscrew/iac-templates`**
   - Add `src/edge/basic-auth.ts`: `BasicAuthSite`, `htpasswdFileName`, `htpasswdContainerPath`.
   - Update `src/runtime/services.ts` (`caddySite` / `caddyfile`), `src/edge/nginx.ts` (`nginxSite`), `src/edge/openlitespeed.ts` (`openlitespeedSite`), `src/runtime/index.ts` (`renderCaddyfile`, `renderEdgeSite`), and `src/portainer-target/stack.ts` to render Basic Auth with exact health-path exemption.
   - Update `src/workflow/switch.ts` and `src/workflow/index.ts` to install, roll back, and clean up `/srv/edge/sites/<app>.htpasswd` for nginx and OpenLiteSpeed.
   - Extend `modules/cloudflare-access/{main.tf,variables.tf}` with `app_hostnames` and `app_allowed_emails`.
   - Wire `module "access"` into `src/infra/serverless.ts`, `src/infra/tunnel.ts`, `src/infra/index.ts`, and `src/infra/own.ts`.

4. **`@opscrew/agents`**
   - Update `src/serverless/cloudflare/rules.ts` and `src/provision/shared-cloudflare.ts` so `security.cloudflareAccess` requests the Zero Trust org + one-time PIN IdP in the hash-approved Cloudflare plan.
   - Update `src/serverless/cloudflare/provision.ts` to run `applySharedCloudflare` before rendering/planning when Access is enabled, passing `oneTimePinIdentityProviderId` to `deploymentRenderContext`.
   - Update `src/environments/set.ts` to support setting/clearing `security.basicAuth` and `security.cloudflareAccess`.

5. **`@opscrew/secops` (`src/policies/plan.ts`)**
   - Add `basic-auth-hash-format`, `basic-auth-root-health-path`, `environment-protection-callbacks`, and `cloudflare-access-applied` policy checks.

6. **`packages/cli` (`src/commands/env.ts`)**
   - Add `--basic-auth <username>`, `--basic-auth-stdin`, `--realm <text>`, `--no-basic-auth`, `--access-email <email...>`, and `--no-access` to `opscrew env set`.
   - Never accept a plaintext password as a CLI flag; register plaintext password with `deps.redactor`.

7. **Docs (`docs/guide/previews.md`, `docs/guide/reverse-proxy.md`)**
   - Document Basic Auth across Caddy, nginx, and OpenLiteSpeed, Cloudflare Access for Workers/proxied environments, health-route exemption, and webhook/OAuth warnings.
