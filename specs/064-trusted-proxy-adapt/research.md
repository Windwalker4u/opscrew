# Research: Trusted-Proxy Adaptation in `opscrew adapt` (Feature 064 / Issue #78)

## Problem & Threat Model

Every OpsCrew server deployment places the app container behind a shared reverse proxy (`Caddy`,
`nginx`, or `OpenLiteSpeed`) and `kamal-proxy` on a private Docker bridge network (`/srv/edge`).
TLS terminates at the edge proxy, which forwards HTTP to the app container along with:

- `X-Forwarded-Proto: https`
- `X-Forwarded-Host: <hostname>`
- `X-Forwarded-For: <client-ip>`

Without trusted-proxy configuration, web frameworks see the container-to-container TCP connection
as plain HTTP from the Docker bridge IP, which breaks:

- generated absolute URLs (`https://` vs `http://`), OAuth callbacks, and signed URLs;
- `Secure` session cookies and CSRF origin checks;
- client IP attribution for rate limiting, audit logs, and geo/abuse controls.

Conversely, **wildcard proxy trust** (`"*"`, Express `trust proxy: true`, Laravel `at: '*'`,
uvicorn `--forwarded-allow-ips '*'`) is unsafe: if any request ever reaches the app over an
untrusted hop or exposed port, an external client can spoof `X-Forwarded-For`, `X-Forwarded-Proto`,
and `X-Forwarded-Host`, bypassing IP rate limits, allowlists, and HTTPS checks.

## Safe Private / Docker Proxy Ranges

OpsCrew's edge proxy and `kamal-proxy` always connect over loopback or RFC 1918 / IPv6 ULA private
Docker bridge networks:

| Range | Purpose |
| --- | --- |
| `127.0.0.1/8`, `::1/128` | Loopback (local testing, host-local proxies) |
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
  `app.enable("trust proxy")` trusts **all** upstream proxies (equivalent to wildcard `*`), which
  Express's documentation explicitly warns against when the app is not guaranteed unreachable
  outside the proxy.
- **Safe configuration:** Express's `proxy-addr` supports built-in named subnets `"loopback"`
  (`127.0.0.1/8`, `::1/128`) and `"uniquelocal"` (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`,
  `fc00::/7`):
  ```js
  app.set("trust proxy", ["loopback", "uniquelocal"]);
  ```
- **Detection:**
  - Missing/disabled: no `trust proxy` setting, or `app.set("trust proxy", false)`.
  - Unsafe wildcard: `app.set("trust proxy", true)`, `app.enable("trust proxy")`, or
    `app.set("trust proxy", "*")`.
  - Safe: integer hop count, explicit IP/CIDR list, `["loopback", "uniquelocal"]`, or custom filter
    function.

### 2. Laravel (PHP)

- **Official documentation:** [Laravel Requests — Configuring Trusted Proxies](https://laravel.com/docs/11.x/requests#configuring-trusted-proxies) and [Symfony HttpFoundation `Request::setTrustedProxies`](https://symfony.com/doc/current/deployment/proxies.html)
- **Behavior:**
  - Laravel 11+ configures trusted proxies in `bootstrap/app.php` inside `->withMiddleware(function (Middleware $middleware) { ... })` via `$middleware->trustProxies(at: [...])`.
  - Laravel 10 and earlier configure `app/Http/Middleware/TrustProxies.php` via `protected $proxies = [...];`.
  - Symfony's `IpUtils::checkIp()` accepts IPv4 and IPv6 CIDR ranges natively. Using `'*'` or `['*']` trusts all remote addresses.
- **Safe configuration:**
  - Laravel 11+ (`bootstrap/app.php`):
    ```php
    $middleware->trustProxies(at: [
        '127.0.0.1/8',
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
        '127.0.0.1/8',
        '::1/128',
        '10.0.0.0/8',
        '172.16.0.0/12',
        '192.168.0.0/16',
        'fc00::/7',
    ];
    ```
- **Detection:**
  - Missing: no `trustProxies(` call in `bootstrap/app.php`, or `protected $proxies;` / `protected $proxies = null;` in `TrustProxies.php`.
  - Unsafe wildcard: `trustProxies(at: '*')`, `trustProxies(at: ['*'])`, `protected $proxies = '*'`, or `protected $proxies = ['*']`.
  - Safe: explicit non-wildcard IP/CIDR array or string.

### 3. Django (Python)

- **Official documentation:** [Django `SECURE_PROXY_SSL_HEADER`](https://docs.djangoproject.com/en/stable/ref/settings/#secure-proxy-ssl-header)
- **Behavior:** Django defaults `SECURE_PROXY_SSL_HEADER = None`, so `request.is_secure()` returns
  `False` behind a TLS-terminating reverse proxy unless `SECURE_PROXY_SSL_HEADER` is configured.
  Django's official security guidance requires that the reverse proxy strip/overwrite
  `X-Forwarded-Proto` from untrusted clients (OpsCrew's Caddy, nginx, and OpenLiteSpeed edge
  configurations always set `X-Forwarded-Proto` from the TLS termination layer, and app containers
  are bound only to the private Docker network).
- **Safe configuration (`settings.py`):**
  ```python
  SECURE_PROXY_SSL_HEADER = ("HTTP_X_FORWARDED_PROTO", "https")
  ```
- **Detection:**
  - Missing: `SECURE_PROXY_SSL_HEADER` absent or set to `None`.
  - Safe: `SECURE_PROXY_SSL_HEADER` set to a tuple matching `HTTP_X_FORWARDED_PROTO` / `https`.

### 4. uvicorn / FastAPI (Python)

- **Official documentation:** [Uvicorn Settings — HTTP (`--proxy-headers`, `--forwarded-allow-ips`, `FORWARDED_ALLOW_IPS`)](https://www.uvicorn.org/settings/#http)
- **Behavior:** Uvicorn's `ProxyHeadersMiddleware` is enabled by default (`proxy_headers=True`),
  **but** `forwarded_allow_ips` defaults to `"127.0.0.1"` (via `FORWARDED_ALLOW_IPS`). In Docker,
  `kamal-proxy` connects from a Docker bridge address (`172.16.0.0/12` or `10.0.0.0/8`), so default
  uvicorn ignores forwarded headers. Many examples recommend `--forwarded-allow-ips "*"`, which
  accepts spoofed `X-Forwarded-*` headers from any IP.
- **Safe configuration:** Uvicorn accepts comma-separated IPv4/IPv6 CIDR networks (parsed via
  Python's `ipaddress.ip_network`):
  - CLI / `Dockerfile` `CMD`:
    ```text
    --proxy-headers --forwarded-allow-ips 127.0.0.1/8,::1/128,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,fc00::/7
    ```
  - `uvicorn.run(...)`:
    ```python
    uvicorn.run(
        app,
        host="0.0.0.0",
        port=int(os.environ.get("PORT", "8000")),
        proxy_headers=True,
        forwarded_allow_ips="127.0.0.1/8,::1/128,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,fc00::/7",
    )
    ```
  - Environment variable:
    ```dotenv
    FORWARDED_ALLOW_IPS=127.0.0.1/8,::1/128,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,fc00::/7
    ```
- **Detection:**
  - Missing: `uvicorn.run(...)` without `forwarded_allow_ips` (or `proxy_headers=False`), or user
    `Dockerfile` running `uvicorn` without `--forwarded-allow-ips`.
  - Unsafe wildcard: `forwarded_allow_ips="*"` / `--forwarded-allow-ips "*"` / `--forwarded-allow-ips=*`
    / `FORWARDED_ALLOW_IPS=*`.
  - Safe: explicit non-wildcard IP/CIDR list with proxy headers enabled.

### 5. Ruby on Rails & Next.js (Reference Notes)

- **Ruby on Rails:** [ActionDispatch::RemoteIp](https://api.rubyonrails.org/classes/ActionDispatch/RemoteIp.html)
  already defaults `TRUSTED_PROXIES` to loopback and RFC 1918 / IPv6 ULA ranges (`127.0.0.0/8`,
  `::1`, `fc00::/7`, `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`), matching Docker bridges out
  of the box. No automatic code edit is required unless an app explicitly overrides
  `config.action_dispatch.trusted_proxies` unsafely.
- **Next.js:** Standalone Node.js server does not expose a global `trust proxy` flag; route
  handlers and middleware read `x-forwarded-proto` / `x-forwarded-host` directly, which OpsCrew's
  edge proxy normalizes and overwrites on every inbound request. No automatic code edit is required.

## Decision Summary

1. Add `"trusted-proxy"` to `CodeChangeKindSchema` in `@opscrew/plan-schema`.
2. Add deterministic detection in `@opscrew/detect` (`detectTrustedProxy`) distinguishing `"safe"`,
   `"missing"`, and `"unsafe-wildcard"` for Express, Laravel, Django, and uvicorn.
3. Wire `trustedProxy` signals into `design/code-changes.ts` and deterministic safe edits into
   `adapt/trusted-proxy.ts` + `adapt/run.ts` (falling back cleanly to manual/AI guidance for
   non-standard file shapes, never introducing wildcard `"*"`).
4. Document trusted-proxy handling in `docs/guide/reverse-proxy.md`.
