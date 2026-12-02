# Research: Trusted-Proxy Adaptation in `opscrew adapt` (Feature 064 / Issue #78)

## Problem & Threat Model

OpsCrew server deployments (cloud VPS providers, user-owned servers, Portainer, and localhost)
place the app container behind OpsCrew's shared reverse proxy (`Caddy`, `nginx`, or
`OpenLiteSpeed`) and `kamal-proxy` on a private Docker bridge network (`/srv/edge`). Managed cloud
targets (`aws`, `azure`, `gcp`), serverless sites, and shared hosting use platform-managed proxies
with different peer address spaces (e.g. link-local addresses on Cloud Run), so private-range
rewrites must apply **only** to server targets fronted by OpsCrew's own edge.

Without trusted-proxy configuration behind OpsCrew's edge, web frameworks see the container-to-
container TCP connection as plain HTTP from the Docker bridge IP, which breaks:

- generated absolute URLs (`https://` vs `http://`), OAuth callbacks, and signed URLs;
- `Secure` session cookies and CSRF origin checks;
- client IP attribution for rate limiting, audit logs, and geo/abuse controls.

Conversely, **wildcard proxy trust** (`"*"`, Express `trust proxy: true`, Laravel `at: '*'`,
uvicorn `--forwarded-allow-ips '*'`) is unsafe: if any request ever reaches the app over an
untrusted hop or exposed port, an external client can spoof `X-Forwarded-For`, `X-Forwarded-Proto`,
and `X-Forwarded-Host`, bypassing IP rate limits, allowlists, and HTTPS checks.

> **Platform note (tracked separately on #78):** Two edge-layer gaps remain outside this app-edit
> feature: `kamal-proxy` forwarding `X-Forwarded-For` across app networks on shared servers, and
> Caddy tunnel mode serving `http://` without forcing `X-Forwarded-Proto: https`.

## Safe Private / Docker Proxy Ranges

OpsCrew's edge proxy and `kamal-proxy` connect over loopback or RFC 1918 / IPv6 ULA private Docker
bridge networks:

| Range | Purpose |
| --- | --- |
| `127.0.0.0/8`, `::1/128` | Loopback (canonical network address; Python's `ipaddress.ip_network("127.0.0.1/8")` raises `has host bits set`) |
| `10.0.0.0/8` | RFC 1918 Class A private / Docker custom bridges |
| `172.16.0.0/12` | RFC 1918 Class B private / Docker default bridge pools (`172.17.0.0/16`+) |
| `192.168.0.0/16` | RFC 1918 Class C private / home & LAN bridges |
| `fc00::/7` | RFC 4193 IPv6 Unique Local Addresses (ULA) |

OpsCrew configures frameworks to trust **only these private/Docker ranges** and flags wildcard
settings for replacement.

## Per-Framework Official Sources & Findings

### 1. Express (Node.js)

- **Official documentation:** [Express behind proxies](https://expressjs.com/en/guide/behind-proxies.html) and [`proxy-addr`](https://github.com/jshttp/proxy-addr)
- **Behavior:** Express defaults `trust proxy` to `false`. Setting `app.set("trust proxy", true)` or
  `app.enable("trust proxy")` trusts **all** upstream proxies (equivalent to wildcard `*`).
- **Safe configuration:** Express's `proxy-addr` supports built-in named subnets `"loopback"`
  (`127.0.0.0/8`, `::1/128`) and `"uniquelocal"` (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`,
  `fc00::/7`):
  ```js
  app.set("trust proxy", ["loopback", "uniquelocal"]);
  ```
- **Detection:**
  - Missing/disabled: no `trust proxy` setting, or `app.set("trust proxy", false)`.
  - Unsafe wildcard: `app.set("trust proxy", true)`, `app.enable("trust proxy")`, or `"*"`.
  - Safe: integer hop count, explicit IP/CIDR list, `["loopback", "uniquelocal"]`, or custom filter
    function.

### 2. Laravel (PHP)

- **Official documentation:** [Laravel Requests — Configuring Trusted Proxies](https://laravel.com/docs/11.x/requests#configuring-trusted-proxies) and [Symfony HttpFoundation `Request::setTrustedProxies`](https://symfony.com/doc/current/deployment/proxies.html)
- **Behavior:**
  - Laravel 11+ configures trusted proxies in `bootstrap/app.php` inside `->withMiddleware(function (Middleware $middleware) { ... })` via `$middleware->trustProxies(at: [...])`.
  - Laravel 10 and earlier also have `bootstrap/app.php` (classic `$app = new Application(...)`, no `->withMiddleware()`), while configuring trusted proxies in `app/Http/Middleware/TrustProxies.php` via `protected $proxies = [...];`. Detection therefore falls back to `TrustProxies.php` when `bootstrap/app.php` has no Laravel 11+ middleware block.
  - Symfony's `IpUtils::checkIp()` accepts IPv4 and IPv6 CIDR ranges natively. Using `'*'` or `['*']` trusts all remote addresses.
- **Safe configuration:**
  - Laravel 11+ (`bootstrap/app.php`):
    ```php
    $middleware->trustProxies(at: [
        '127.0.0.0/8',
        '::1/128',
        '10.0.0.0/8',
        '172.16.0.0/12',
        '192.168.0.0/16',
        'fc00::/7',
    ]);
    ```
  - Laravel 10 (`app/Http/Middleware/TrustProxies.php`):
    ```php
    protected $proxies = [
        '127.0.0.0/8',
        '::1/128',
        '10.0.0.0/8',
        '172.16.0.0/12',
        '192.168.0.0/16',
        'fc00::/7',
    ];
    ```
- **Safety on complex wildcards:** If `bootstrap/app.php` calls `trustProxies(...)` with custom
  arguments that include a wildcard (e.g. `trustProxies(headers: ..., at: '*')` or
  `at: ['10.0.0.0/8', '*']`), `adapt` returns `manual` rather than inserting a second call that
  would leave the wildcard winning at runtime.

### 3. Django (Python)

- **Official documentation:** [Django `SECURE_PROXY_SSL_HEADER`](https://docs.djangoproject.com/en/stable/ref/settings/#secure-proxy-ssl-header)
- **Behavior:** Django defaults `SECURE_PROXY_SSL_HEADER = None`, so `request.is_secure()` returns
  `False` behind a TLS-terminating reverse proxy unless `SECURE_PROXY_SSL_HEADER` is configured.
  Supports both single-file `settings.py` and `settings/` package layouts (`settings/base.py`,
  `settings/production.py`).
- **Safe configuration (`settings.py`):**
  ```python
  SECURE_PROXY_SSL_HEADER = ("HTTP_X_FORWARDED_PROTO", "https")
  ```

### 4. uvicorn / FastAPI (Python)

- **Official documentation:** [Uvicorn Settings — HTTP (`--proxy-headers`, `--forwarded-allow-ips`, `FORWARDED_ALLOW_IPS`)](https://www.uvicorn.org/settings/#http) and [Uvicorn 0.31.0 release notes (PR #2468 / #2231)](https://github.com/encode/uvicorn/releases/tag/0.31.0)
- **Minimum version for CIDR networks:** **uvicorn 0.31.0** (released 2024-09-27, PR #2468 / #2231)
  added IPv4 and IPv6 CIDR network support in `ProxyHeadersMiddleware` via Python's
  `ipaddress.ip_network()`. Using `127.0.0.0/8` (with zeroed host bits) is required because
  `ipaddress.ip_network("127.0.0.1/8")` raises `ValueError: 127.0.0.1/8 has host bits set`, causing
  uvicorn to fall back to literal string matching. OpsCrew pins `uvicorn==0.54.0` in `pins.ts`.
- **Behavior & why `ENV FORWARDED_ALLOW_IPS` beats rewriting `CMD`:**
  - Uvicorn enables `proxy_headers=True` by default and reads `FORWARDED_ALLOW_IPS` from the
    environment across the uvicorn CLI, `uvicorn.run()` (when `forwarded_allow_ips` is unset), and
    `gunicorn ... -k uvicorn.workers.UvicornWorker`.
  - Setting `ENV FORWARDED_ALLOW_IPS="127.0.0.0/8,::1/128,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,fc00::/7"`
    in Dockerfiles works cleanly for `CMD ["uvicorn", ...]`, `CMD ["sh", "-c", "uvicorn ..."]`, and
    `CMD ["gunicorn", "-k", "uvicorn.workers.UvicornWorker", ...]` without corrupting `gunicorn` or
    `sh -c` argument lists.
  - OpsCrew's generated FastAPI/uvicorn Dockerfiles (`packages/iac-templates/src/docker/stacks.ts`)
    include this `ENV` line directly, so detection does not emit dead edits on
    `if __name__ == "__main__": uvicorn.run(...)` when the container runs the CLI.

### 5. Ruby on Rails & Next.js (Reference Notes)

- **Ruby on Rails:** [ActionDispatch::RemoteIp](https://api.rubyonrails.org/classes/ActionDispatch/RemoteIp.html)
  already defaults `TRUSTED_PROXIES` to loopback and RFC 1918 / IPv6 ULA ranges (`127.0.0.0/8`,
  `::1`, `fc00::/7`, `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`), matching Docker bridges out
  of the box.
- **Next.js:** Standalone Node.js server reads forwarded headers directly without a global
  `trust proxy` setting, so no automatic edit is needed.

## Decision Summary

1. Add `"trusted-proxy"` to `CodeChangeKindSchema` in `@opscrew/plan-schema`.
2. Add deterministic detection in `@opscrew/detect` (`detectTrustedProxy`) distinguishing `"safe"`,
   `"missing"`, and `"unsafe-wildcard"` for Express, Laravel (11+ and 10), Django (`settings.py` and
   `settings/` packages), and uvicorn (user Dockerfiles and direct-Python `uvicorn.run(...)`).
3. Gate `trusted-proxy` code-change derivation in `design/code-changes.ts` strictly to server
   targets behind OpsCrew's edge (never managed clouds, serverless sites, or shared hosting).
4. Include `ENV FORWARDED_ALLOW_IPS="127.0.0.0/8,::1/128,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,fc00::/7"`
   in OpsCrew's generated FastAPI/uvicorn Dockerfiles (`stacks.ts`) and insert the same `ENV` line
   in user Dockerfiles during `adapt` instead of rewriting `CMD`.
5. Return `manual` whenever an unsafe wildcard cannot be cleanly replaced in place (never masking a
   surviving wildcard), and document the behavior in `docs/guide/reverse-proxy.md`.
