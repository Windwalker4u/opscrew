# Research: Environment Password Protection (HTTP Basic Auth & Cloudflare Access)

**Feature:** `055` (`#81`, follow-up to `022`)
**Date:** 2026-12-02

## R1. Caddy v2 `basic_auth` directive

- **Official source:** Caddy Documentation — `basic_auth` (Caddyfile directive), <https://caddyserver.com/docs/caddyfile/directives/basic_auth>.
- Renamed from `basicauth` in Caddy v2.8.0 (OpsCrew pins Caddy v2.11.x in `packages/iac-templates/src/pins.ts`).
- Syntax:
  ```caddyfile
  @opscrew_basic_auth {
      not path /health
  }
  basic_auth @opscrew_basic_auth bcrypt "Restricted" {
      <username> <bcrypt-hash>
  }
  ```
- Caddy rejects plaintext passwords and verifies bcrypt hashes (`$2a$`, `$2b$`, `$2y$`) via Go's `golang.org/x/crypto/bcrypt`.
- Caddy only expands `{...}` placeholders (such as `{$ENV}`), never bare `$2b$...` tokens in standalone `.caddy` files. When a Caddyfile is embedded inside Docker Compose `configs.content` (Portainer stacks), `composeLiteral` already doubles `$` to `$$` so Compose hands literal `$2b$...` to Caddy.
- Caddy's built-in ACME HTTP-01 solver handles `/.well-known/acme-challenge/` before HTTP route handlers run, so no ACME path exemption is needed.
- Excluding `plan.app.healthPath` (and `/.well-known/opscrew-version` on Portainer stacks) via a named `not path` matcher leaves deploy and uptime health probes unauthenticated while protecting every other route.

## R2. nginx `ngx_http_auth_basic_module` on Alpine (musl libc)

- **Official sources:**
  - nginx documentation — `ngx_http_auth_basic_module`: <https://nginx.org/en/docs/http/ngx_http_auth_basic_module.html>
  - musl libc `crypt_blowfish.c`: native support for `$2a$`, `$2b$`, `$2y$` bcrypt hashes.
- Directives: `auth_basic "<realm>";` and `auth_basic_user_file <path>;` in `server` or `location` context, with `auth_basic off;` to exempt a specific location.
- OpsCrew pins `nginxinc/nginx-unprivileged` on Alpine Linux (musl libc), which natively supports `$2b$` bcrypt in `crypt(3)` / `crypt_r(3)`.
- Placing `auth_basic` and `auth_basic_user_file /etc/nginx/sites/<app>.htpasswd;` at the `server` block level ensures user-supplied `additions.nginx` locations also inherit Basic Auth rather than bypassing it.
- Explicit `location = <healthPath> { auth_basic off; ... }` (exact match, so `/health` does not exempt `/health-admin`) and `auth_basic off;` inside `location /.well-known/acme-challenge/` keep health probes and certbot HTTP-01 renewals working.
- Site files live in `/srv/edge/sites/`, mounted read-only at `/etc/nginx/sites`. Placing `<app>.htpasswd` next to `<app>.conf` works identically on cloud servers, own servers, and localhost without adding a separate deploy secret for a one-way password hash.

## R3. OpenLiteSpeed `realm` / `userDB` and proxy `context`

- **Official sources:**
  - OpenLiteSpeed Documentation — Authentication & Realms: <https://docs.openlitespeed.org/security/authentication/>
  - OpenLiteSpeed Virtual Host Configuration (`vhconf`): `realm`, `userDB`, `authName`, `required`, and `context`.
- OpsCrew pins `litespeedtech/openlitespeed` (Ubuntu/Debian with `libxcrypt`), which supports bcrypt (`$2b$`, `$2y$`, `$2a$`) in Apache-compatible `htpasswd` files.
- OpenLiteSpeed's check script (`OPENLITESPEED_CHECK`) copies `/etc/opscrew/sites` to `/usr/local/lsws/conf/sites`, so `/srv/edge/sites/<app>.htpasswd` is copied to `/usr/local/lsws/conf/sites/<app>.htpasswd` and readable by the `nobody` workers.
- In `<app>.vhconf`:
  ```text
  realm opscrew_basic_auth {
    userDB {
      location              /usr/local/lsws/conf/sites/<app>.htpasswd
      maxCacheSize          200
      cacheTimeout          60
    }
  }
  ```
- Applying `realm opscrew_basic_auth`, `authName "<realm>"`, and `required valid-user` on `context /` protects the app.
- Adding an exact-match regex proxy context `context exp:^<escapedHealthPath>$` (without `realm`) exempts only the exact health check route while keeping prefix-colliding paths (e.g. `/health-admin`) protected. ACME `context exp:^/(\.well-known/acme-challenge/[^/]+)$` already has no `realm`.

## R4. Cloudflare Zero Trust Access for Workers / Pages and proxied sites

- **Official sources:**
  - Cloudflare Zero Trust Access self-hosted applications & Workers/Pages protection: <https://developers.cloudflare.com/cloudflare-one/applications/configure-apps/self-hosted-public-app/>
  - Cloudflare Terraform Provider v5 (`cloudflare_zero_trust_access_application`, `cloudflare_zero_trust_access_policy`): <https://registry.terraform.io/providers/cloudflare/cloudflare/latest/docs/resources/zero_trust_access_application>
- OpsCrew already manages the account's Zero Trust organization and one-time PIN identity provider through the SHA-256 hash-approved Cloudflare plan (`packages/connectors/cloudflare/src/shared.ts`, `packages/agents/src/provision/shared-cloudflare.ts`) and renders `cloudflare_zero_trust_access_policy` + `cloudflare_zero_trust_access_application` via the vendored `packages/iac-templates/modules/cloudflare-access/` module.
- In Cloudflare Terraform Provider v5, `cloudflare_zero_trust_access_application` accepts a `destinations` list of `{ type = "public", uri = <hostname> }` entries (supporting multiple hostnames such as `example.com` + `www.example.com`, as well as wildcard hostnames such as `*.example.net`).
- Ordering `module.worker` (and `module.dns` / `module.tunnel`) with `depends_on = [module.access]` guarantees the Access application exists before hostnames become reachable and is removed only after them.
- In `provisionCloudflareWorkers`, when Access is opted in, the shared Cloudflare plan must run before rendering and IaC planning so `oneTimePinIdentityProviderId` is known (matching the existing server provisioning flow for Portainer and Beszel subdomains, including `--plan-only` returning early with `infrastructureWaits`).

## R5. Local bcrypt generation (zero new dependencies)

- Standard OpenBSD `$2b$` bcrypt (Eksblowfish + Blowfish radix-64 alphabet `./ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789` + 16-byte CSPRNG salt from `node:crypto.randomBytes`) can be implemented cleanly in `@opscrew/core/src/crypto/bcrypt.ts` with zero new external npm dependencies and verified against the official OpenBSD `crypt_blowfish` test vectors.
- Minimum cost factor 10 (default 10, max 14 for local generation; schema accepts cost 10..31 and prefixes `$2a$`, `$2b$`, `$2y$`). Plaintext passwords are never stored in `plan.yaml`, git, logs, or audit records; CLI prompts with masked input or stdin (never an argv flag) and registers plaintext with `Redactor`.

## R6. Operational caveats (webhooks, OAuth callbacks, API/mobile clients)

- Both HTTP Basic Auth and Cloudflare Access intercept every unauthenticated HTTP request (except the exempted health route on Basic Auth).
- Automated callers — payment webhooks (Stripe, Paddle), GitHub webhooks, OAuth/OIDC callback URLs, mobile apps, and public APIs — fail with HTTP 401 or a Cloudflare Access redirect unless exempted or disabled.
- Therefore both mechanisms are strictly opt-in per environment and emit a clear SecOps advisory + CLI warning when enabled.
