# Research: Tailscale and Headscale Private Mesh Network (Feature 056)

**Date:** 2026-12-02 | **Issue:** `#82` | **Scope:** Official-source research for adding Tailscale and self-hosted Headscale as opt-in private mesh network backends beside Feature `018` plain WireGuard.
**Honesty rule:** All technical facts are sourced from official Tailscale and Headscale documentation checked on **2026-12-02**. Items requiring live verification on real tailnets or mobile devices are explicitly marked **unverified**.

---

## R1. Tailscale: Auth Keys, Tags, ACLs, and Personal Plan Notice

### Auth keys & non-interactive server enrollment
- Tailscale auth keys (`tskey-auth-...`) allow headless Linux servers to join a tailnet non-interactively via `tailscale up`.
- **Safe secret delivery (`--auth-key=file:...`):** Tailscale CLI accepts `--auth-key=file:/path/to/key` so the auth key never appears in process arguments (`ps aux`), shell history, cloud-init user data, or Terraform state. OpsCrew delivers the auth key strictly over SSH stdin into a `0600` ephemeral file `/run/opscrew-tailscale.key`, passes `--auth-key=file:/run/opscrew-tailscale.key`, and removes the file immediately on exit (`trap 'rm -f /run/opscrew-tailscale.key' EXIT`).
- **Key types and expiry:** Auth keys can be one-off (preferred per server) or reusable (for multi-server provisioning), with maximum expiry of **90 days**. Pre-tagged auth keys cause the node to assume tag ownership rather than a personal user's identity.

### Tags & ACL policy (`tagOwners`, `acls` / `grants`)
- **ACL tags** (`tag:<name>`, e.g. `tag:opscrew-shop`) act as non-human service identities for servers and are available on **all Tailscale plans** (including Personal).
- Tags must be declared under `tagOwners` in the tailnet policy file before a node can advertise them (`--advertise-tags=tag:opscrew-shop`).
- Tailscale supports both classic `acls` and modern `grants` in HuJSON policy files. Least-privilege policy for an OpsCrew app restricts:
  - inter-server traffic to the app's server tag (`tag:opscrew-<app>`) on published private service ports;
  - operator traffic (`tag:opscrew-<app>-operator` or `autogroup:admin`) to SSH (`22`) and private dashboard ports (Beszel, Portainer, Grafana) — and database ports only when explicitly granted.

### Personal plan non-commercial notice
- Tailscale's free **Personal** plan is for **personal, non-commercial use only**. Commercial deployments require a paid Tailscale plan (Starter/Premium/Enterprise) or self-hosted Headscale. OpsCrew surfaces this notice clearly whenever a user configures or reads documentation for Tailscale.

### `tailscale status --json`
- Returns machine-readable daemon & peer state:
  - `BackendState`: `"Running"` when connected (`"NeedsLogin"`, `"Stopped"`, etc. otherwise);
  - `Self`: `{ HostName, TailscaleIPs, Online, Tags? }`;
  - `Peer`: map of peers `{ HostName, TailscaleIPs, Online, LastHandshake, Tags? }` (`"0001-01-01T00:00:00Z"` indicates no WireGuard handshake yet).

### Citations (R1)
- Tailscale Docs — Auth keys: https://tailscale.com/kb/1085/auth-keys (checked 2026-12-02)
- Tailscale Docs — Tags (`tagOwners`, `--advertise-tags`): https://tailscale.com/kb/1068/tags (checked 2026-12-02)
- Tailscale Docs — CLI `tailscale up` (`--auth-key=file:`, `--login-server`): https://tailscale.com/kb/1241/tailscale-up (checked 2026-12-02)
- Tailscale Docs — Access controls (ACLs & Grants): https://tailscale.com/kb/1018/acls (checked 2026-12-02)
- Tailscale Pricing & Terms (Personal plan non-commercial terms): https://tailscale.com/pricing (checked 2026-12-02)

---

## R2. Self-Hosted Headscale (BSD-3-Clause)

### License, version pinning, and upgrade discipline
- **License:** **BSD-3-Clause** (`juanfont/headscale`), zero Tailscale account required.
- **Pinned release:** `v0.28.0` (`ghcr.io/juanfont/headscale:v0.28.0`).
- **Upgrade discipline:** Headscale recommends upgrading sequentially (patch/minor step-by-step) to avoid SQLite/schema migration errors; OpsCrew pins an explicit version in `plan.yaml` (`network.mesh.version`, default `v0.28.0`) rather than `:latest`.

### ACL / Grants policy support in Headscale `v0.28.0`
- Headscale supports Tailscale-compatible HuJSON policy files via `policy.mode: file` and `policy.path: /etc/headscale/policy.hujson` in `config.yaml`.
- Both classic `acls` and `grants` are supported, including `tagOwners` and tag-only pre-auth keys (`v0.28.0` fixed tag-only pre-auth key ownership propagation).
- An empty `{}` or missing policy file defaults to **Allow All**; an explicit policy file must be configured for least-privilege isolation (`{"grants": []}` denies all).
- Reloading policies requires `SIGHUP` (`kill -HUP` / `systemctl reload headscale`) without restarting connections.

### Pre-auth keys & server join
- Operators mint pre-auth keys on their Headscale server:
  ```bash
  headscale preauthkeys create --user <user> --expiration 1h --tags tag:opscrew-<app>
  ```
- Servers join with the exact same `tailscale` Linux client plus `--login-server=<https://headscale-url>`:
  ```bash
  tailscale up --login-server=https://hs.example.com --auth-key=file:/run/opscrew-tailscale.key --advertise-tags=tag:opscrew-<app> --accept-dns=false
  ```

### Official Tailscale desktop & mobile clients with custom login servers
- **Linux / macOS / Windows CLI:** `tailscale up --login-server=https://<headscale-host>` (macOS/Windows GUI also accept custom control servers via Accounts -> Add Account -> Alternate server / CLI).
- **Android (official Tailscale app):** Open app -> Settings / menu -> **Use an alternate server** -> enter `https://<headscale-host>` -> sign in or paste pre-auth key.
- **iOS (official Tailscale app):** Settings -> **Alternate Coordination Server** (or MDM / custom login server menu depending on client release) -> enter `https://<headscale-host>`. Exact iOS UI menu label across the latest App Store release is **unverified** live and noted in docs.

### Citations (R2)
- Headscale Docs — Running Headscale & Docker (`ghcr.io/juanfont/headscale`): https://headscale.net/stable/setup/install/container/ (checked 2026-12-02)
- Headscale Docs — ACLs & Grants (`policy.mode: file`, `SIGHUP`): https://headscale.net/stable/ref/acls/ (checked 2026-12-02)
- Headscale Docs — Connecting Android & iOS clients: https://headscale.net/stable/usage/connect/android/ and https://headscale.net/stable/usage/connect/ios/ (checked 2026-12-02)
- Headscale Releases (`v0.28.0`, BSD-3-Clause): https://github.com/juanfont/headscale/releases (checked 2026-12-02)
