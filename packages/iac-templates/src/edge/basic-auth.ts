/**
 * Shared HTTP Basic Auth metadata and server-side snippet helpers for OpsCrew's reverse proxies
 * (Caddy, nginx, OpenLiteSpeed; feature 055).
 *
 * Security invariants (Constitution IV):
 * - Password hashes NEVER appear in `plan.yaml`, committed site configs, or Portainer stack YAML.
 * - On servers, the bcrypt htpasswd entry (`<username>:<bcrypt-hash>`) lives in deploy secret
 *   `OPSCREW_BASIC_AUTH` (and encrypted `secrets.sops.json`). At deploy, the workflow writes a
 *   `0600` file under `/srv/edge/tls/<app>/` (`basic-auth.caddy` for Caddy, `basic-auth.htpasswd`
 *   for nginx and OpenLiteSpeed), swapped in under the edge lock and restored on reload failure
 *   whether turning auth on or off.
 * - On Portainer, `OPSCREW_BASIC_AUTH` lives in the stack's environment variables in Portainer
 *   and is written to Caddy's tmpfs before Caddy starts.
 * - Only the app's exact `healthPath` (validated against `^/[A-Za-z0-9._~/-]*$`) is left open so
 *   deploy and uptime probes pass without credentials.
 */
import { isBcryptHash, OpsCrewError } from "@opscrew/core";
import type { DeployPlan } from "@opscrew/plan-schema";
import type { EdgeProxy } from "./index";

/** File name inside `/srv/edge/tls/<app>/` for each reverse proxy. */
export const BASIC_AUTH_FILE: Record<EdgeProxy, string> = {
  caddy: "basic-auth.caddy",
  nginx: "basic-auth.htpasswd",
  openlitespeed: "basic-auth.htpasswd",
};

/** HTTP Basic Auth metadata passed to a site renderer (never carries a password hash). */
export interface BasicAuthSite {
  username: string;
  realm: string;
  /** App health check route left unauthenticated (leading `/`). */
  healthPath: string;
  /** Container path to the `0600` file imported or referenced by the site config. */
  file: string;
}

const BASIC_AUTH_USER_RE = /^[A-Za-z0-9._-]{1,64}$/;

/** Path to the `0600` Basic Auth file inside the proxy container. */
export function basicAuthContainerPath(proxy: EdgeProxy, app: string): string {
  const dir =
    proxy === "caddy"
      ? `/etc/caddy/tls/${app}`
      : proxy === "nginx"
        ? `/etc/nginx/tls/${app}`
        : `/etc/opscrew/tls/${app}`;
  return `${dir}/${BASIC_AUTH_FILE[proxy]}`;
}

/** Path to the `0600` Basic Auth file on the host server (`/srv/edge/tls/<app>/...`). */
export function basicAuthServerPath(proxy: EdgeProxy, app: string): string {
  return `/srv/edge/tls/${app}/${BASIC_AUTH_FILE[proxy]}`;
}

/** Extracts {@link BasicAuthSite} for `proxy` from `plan`, or `undefined` when Basic Auth is off. */
export function basicAuthSiteFor(
  plan: Pick<DeployPlan, "app" | "security">,
  proxy: EdgeProxy = "caddy",
  appName = plan.app.name,
): BasicAuthSite | undefined {
  const auth = plan.security.basicAuth;
  if (auth === undefined) return undefined;
  const rawHealth = plan.app.healthPath;
  return {
    username: auth.username,
    realm: auth.realm,
    healthPath: rawHealth.startsWith("/") ? rawHealth : `/${rawHealth}`,
    file: basicAuthContainerPath(proxy, appName),
  };
}

/**
 * Validates `<username>:<bcrypt-hash>` (`OPSCREW_BASIC_AUTH` secret value) and renders the `0600`
 * server-side file content for `proxy` (a Caddy `basic_auth` snippet or an htpasswd line).
 */
export function basicAuthSnippet(
  proxy: EdgeProxy,
  site: Pick<BasicAuthSite, "realm" | "healthPath">,
  htpasswdLine: string,
  extraExemptPaths: readonly string[] = [],
): string {
  const trimmed = htpasswdLine.trim();
  const colon = trimmed.indexOf(":");
  if (colon <= 0) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      "OPSCREW_BASIC_AUTH must be formatted as <username>:<bcrypt-hash>.",
    );
  }
  const user = trimmed.slice(0, colon);
  const hash = trimmed.slice(colon + 1);
  if (!BASIC_AUTH_USER_RE.test(user)) {
    throw new OpsCrewError("INVALID_INPUT", `Invalid HTTP Basic Auth username "${user}".`);
  }
  if (!isBcryptHash(hash)) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      "OPSCREW_BASIC_AUTH must contain a bcrypt password hash ($2a$, $2b$, or $2y$, cost >= 10).",
    );
  }
  if (proxy === "caddy") {
    const exempt = [site.healthPath, ...extraExemptPaths].join(" ");
    return [
      "@opscrew_basic_auth {",
      `\tnot path ${exempt}`,
      "}",
      `basic_auth @opscrew_basic_auth bcrypt "${site.realm}" {`,
      `\t${user} ${hash}`,
      "}",
      "",
    ].join("\n");
  }
  return `${user}:${hash}\n`;
}
