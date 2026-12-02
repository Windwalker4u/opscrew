# Specification: Environment Password Protection (HTTP Basic Auth & Cloudflare Access)

**Feature:** `055` (`#81`, follow-up to `022`)

## Goal

Let users opt in to putting HTTP Basic Auth (on server/edge targets) or Cloudflare Access (on Cloudflare-hosted Workers sites and Cloudflare-proxied environments) in front of preview, staging, or private environments without ever putting plaintext passwords in git, logs, or CLI arguments.

## Requirements

### FR-5501: Plan schema (`security.basicAuth` and `security.cloudflareAccess`)
- `plan.yaml` accepts optional `security.basicAuth`:
  - `username`: 1–64 characters from `[A-Za-z0-9._-]`.
  - `passwordHash`: valid bcrypt hash (`$2a$`, `$2b$`, or `$2y$`, cost >= 10, 60 characters total). Plaintext passwords and weaker hashes are refused at parse time.
  - `realm`: optional 1–64 safe ASCII characters (`[A-Za-z0-9 ._()-]`), default `"Restricted"`.
- `plan.yaml` accepts optional `security.cloudflareAccess`:
  - `allowedEmails`: non-empty list of valid email addresses allowed through Cloudflare Access one-time PIN login.
- Target compatibility enforced by `DeployPlanSchema`:
  - `security.basicAuth` is allowed only on OpsCrew-edge targets (cloud VPS providers, `own`, `localhost`, `portainer`) and refused with actionable hints on `cloudflare-workers`, `github-pages`, `hosting`, `aws`, `azure`, and `gcp`.
  - `security.cloudflareAccess` is allowed on `cloudflare-workers` and on Cloudflare-proxied / Cloudflare-tunnel server targets (`dns.provider: "cloudflare"` with `dns.proxied: true` or tunnel mode), and refused on `github-pages`, DNS-only servers, and non-Cloudflare DNS.

### FR-5502: Local bcrypt password hashing
- `@opscrew/core` provides pure-TypeScript OpenBSD `$2b$` bcrypt generation (`hashBasicAuthPassword`), verification (`verifyBcryptHash`), validation (`isBcryptHash`, `BCRYPT_HASH_PATTERN`), and htpasswd formatting (`formatHtpasswdLine`) using `node:crypto.randomBytes`.
- Passwords are hashed locally on the user's computer; plaintext never enters `plan.yaml`, rendered files, logs, or audit records.

### FR-5503: HTTP Basic Auth rendered across Caddy, nginx, and OpenLiteSpeed
- **Caddy:** renders `@opscrew_basic_auth { not path <healthPath> [/.well-known/opscrew-version] }` and `basic_auth @opscrew_basic_auth bcrypt "<realm>" { <username> <passwordHash> }`. Applies to server sites, localhost, Portainer stacks, and preview recipes.
- **nginx:** emits `<runtimeDir>/edge/sites/<app>.htpasswd`, sets `auth_basic "<realm>";` and `auth_basic_user_file /etc/nginx/sites/<app>.htpasswd;` at server level (covering `additions.nginx`), exempts exact `location = <healthPath>` and `location /.well-known/acme-challenge/` with `auth_basic off;`, and swaps/restores/removes `<app>.htpasswd` atomically in `edgeCommands`.
- **OpenLiteSpeed:** emits `<runtimeDir>/edge/sites/<app>.htpasswd`, renders `realm opscrew_basic_auth` with `userDB` pointing to `/usr/local/lsws/conf/sites/<app>.htpasswd`, requires `valid-user` on `context /`, leaves exact `context exp:^<escapedHealthPath>$` unauthenticated, and swaps/restores/removes `<app>.htpasswd` in `edgeCommands`.

### FR-5504: Cloudflare Access for Cloudflare-hosted sites (Workers) and proxied environments
- Extends `modules/cloudflare-access` with `app_hostnames` and `app_allowed_emails` creating `cloudflare_zero_trust_access_policy.app` and `cloudflare_zero_trust_access_application.app` with one-time PIN login.
- Wires `module "access"` into `siteRootModule` (`cloudflare-workers`) with `depends_on = [module.access]` on `module "worker"`, and into cloud/own server roots (`tunnel.ts` / `index.ts` / `own.ts`) when `security.cloudflareAccess` is set.
- `sharedDesired` / `siteRulesDesired` request the account's Zero Trust organization and one-time PIN IdP through the existing hash-approved Cloudflare plan (`cloudflare-apply`).
- `provisionCloudflareWorkers` runs `applySharedCloudflare` before rendering/planning when Access is enabled so `oneTimePinIdentityProviderId` is available (and halts cleanly on `--plan-only` when the IdP does not exist yet).

### FR-5505: SecOps policies and webhook/OAuth callback warnings
- Blocking (`high`) check `basic-auth-hash-format`: rejects non-bcrypt or weak-cost hashes.
- Advisory (`medium`) check `basic-auth-root-health-path`: warns when `basicAuth` is enabled and `app.healthPath` is `"/"`.
- Advisory (`low`) check `environment-protection-callbacks`: warns that Basic Auth / Cloudflare Access blocks webhooks, OAuth callbacks, and unauthenticated API/mobile clients.
- Blocking (`high`) check `cloudflare-access-applied`: when `security.cloudflareAccess` is enabled, verifies the Terraform plan creates `cloudflare_zero_trust_access_policy` and `cloudflare_zero_trust_access_application` covering the environment's hostnames.

### FR-5506: CLI configuration (`opscrew env set`)
- `opscrew env set <name>` supports:
  - `--basic-auth <username>` (interactive masked password prompt, or `--basic-auth-stdin` for scripts — never a plaintext password flag), optional `--realm <text>`, and `--no-basic-auth`.
  - `--access-email <email...>` (repeatable or comma-separated) and `--no-access`.
- Prints the webhook/OAuth callback warning and next step (`opscrew provision`) when enabling protection.

### FR-5507: Documentation
- Document opt-in Basic Auth and Cloudflare Access (including the health-route exemption and webhook/OAuth caveat) in `docs/guide/previews.md` and `docs/guide/reverse-proxy.md`, respecting `shared-prose.test.ts`.
