/**
 * Shared HTTP Basic Auth metadata for OpsCrew's reverse proxies (Caddy, nginx, OpenLiteSpeed;
 * feature 055).
 *
 * Security invariants:
 * - Only bcrypt password hashes (`$2a$`, `$2b$`, `$2y$`, cost >= 10) are ever accepted.
 * - The app's health check route (`healthPath`) is left open on every proxy so deploy and uptime
 *   probes continue to pass without credentials.
 * - nginx and OpenLiteSpeed read `<app>.htpasswd` from their sites folder (`/srv/edge/sites/`),
 *   which the deploy copies, backs up, restores on reload failure, and removes when turned off.
 */
import type { DeployPlan } from "@opscrew/plan-schema";
import type { EdgeProxy } from "./index";

/** HTTP Basic Auth settings passed to a site renderer. */
export interface BasicAuthSite {
  username: string;
  passwordHash: string;
  realm: string;
  /** App health check route left unauthenticated (leading `/`). */
  healthPath: string;
}

/** File name inside `/srv/edge/sites/` for nginx and OpenLiteSpeed htpasswd files. */
export function htpasswdFileName(app: string): string {
  return `${app}.htpasswd`;
}

/** Path to `<app>.htpasswd` inside the proxy container (`nginx` or `openlitespeed`). */
export function htpasswdContainerPath(proxy: Exclude<EdgeProxy, "caddy">, app: string): string {
  return proxy === "nginx"
    ? `/etc/nginx/sites/${htpasswdFileName(app)}`
    : `/usr/local/lsws/conf/sites/${htpasswdFileName(app)}`;
}

/** Extracts {@link BasicAuthSite} from `plan`, or `undefined` when HTTP Basic Auth is off. */
export function basicAuthSiteFor(
  plan: Pick<DeployPlan, "app" | "security">,
): BasicAuthSite | undefined {
  const auth = plan.security.basicAuth;
  if (auth === undefined) return undefined;
  const rawHealth = plan.app.healthPath;
  return {
    username: auth.username,
    passwordHash: auth.passwordHash,
    realm: auth.realm,
    healthPath: rawHealth.startsWith("/") ? rawHealth : `/${rawHealth}`,
  };
}
