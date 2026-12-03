/**
 * Tailscale and self-hosted Headscale mesh policy & server configuration renderers (Feature 056 /
 * Issue #82). Never embeds auth keys or pre-auth keys in any rendered file.
 */
import type { DeployPlan, MeshConfig } from "@opscrew/plan-schema";
import { serviceSpec } from "../catalog";

/** Pinned Headscale stable release (BSD-3-Clause, verified 2026-12-02). */
export const HEADSCALE_PINNED_VERSION = "v0.28.0";

/** Official Headscale container image pinned to {@link HEADSCALE_PINNED_VERSION}. */
export const HEADSCALE_IMAGE = `ghcr.io/juanfont/headscale:${HEADSCALE_PINNED_VERSION}`;

/** Mandatory commercial-use notice shown whenever Tailscale is selected or documented. */
export const TAILSCALE_PERSONAL_NOTICE =
  "Notice: Tailscale's free Personal plan is for personal, non-commercial use only. For commercial deployments, use a paid Tailscale plan or self-hosted Headscale (BSD-3-Clause, no Tailscale account needed).";

/** Default ACL tag derived from an app name (e.g. `tag:opscrew-shop`). */
export function defaultMeshServerTag(appName: string): string {
  const slug = appName
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 36);
  return `tag:opscrew-${slug || "app"}`;
}

/** Default operator ACL tag derived from an app name (e.g. `tag:opscrew-shop-operator`). */
export function defaultMeshOperatorTag(appName: string): string {
  const slug = appName
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 27);
  return `tag:opscrew-${slug || "app"}-operator`;
}

export interface MeshAclPolicy {
  tagOwners: Record<string, string[]>;
  acls: Array<{
    action: "accept";
    src: string[];
    dst: string[];
  }>;
}

/**
 * Renders a least-privilege Tailscale/Headscale ACL policy JSON for `plan`.
 * - Server nodes (`mesh.tags`) may reach each other only on enabled self-hosted service ports.
 * - Operator devices (`mesh.operatorTag` or `autogroup:admin`) may reach servers on SSH (`sshPort`,
 *   default 22) and enabled private dashboards (Portainer 9443, Beszel 8090, Grafana 3000), plus
 *   database/cache ports only when at least one `network.grants` entry targets that service.
 */
export function renderMeshAclPolicy(
  plan: Pick<DeployPlan, "app" | "services" | "network" | "observability" | "portainer">,
  options: { sshPort?: number } = {},
): string {
  const mesh = plan.network?.mesh;
  const serverTags = mesh?.tags ?? [defaultMeshServerTag(plan.app.name)];
  const operatorSrc = mesh?.operatorTag ? [mesh.operatorTag] : ["autogroup:admin"];
  const sshPort = options.sshPort ?? 22;

  const tagOwners: Record<string, string[]> = {};
  for (const tag of serverTags) tagOwners[tag] = ["autogroup:admin"];
  if (mesh?.operatorTag !== undefined) tagOwners[mesh.operatorTag] = ["autogroup:admin"];

  const servicePorts = new Set<number>();
  for (const svc of plan.services) {
    if (!svc.enabled) continue;
    const spec = serviceSpec(svc.kind);
    if (spec.port > 0) servicePorts.add(spec.port);
  }

  const operatorPorts = new Set<number>([sshPort]);
  if (plan.portainer?.enabled === true) operatorPorts.add(9443);
  if (plan.observability?.beszel?.enabled === true) operatorPorts.add(8090);
  if (plan.observability?.monitoring?.enabled === true) operatorPorts.add(3000);

  const grantedServices = new Set((plan.network?.grants ?? []).map((g) => g.service));
  for (const svc of plan.services) {
    if (!svc.enabled || !grantedServices.has(svc.name)) continue;
    const spec = serviceSpec(svc.kind);
    if (spec.port > 0) operatorPorts.add(spec.port);
  }

  const acls: MeshAclPolicy["acls"] = [];
  if (servicePorts.size > 0) {
    const sorted = [...servicePorts].sort((a, b) => a - b);
    acls.push({
      action: "accept",
      src: [...serverTags],
      dst: serverTags.flatMap((tag) => sorted.map((port) => `${tag}:${port}`)),
    });
  }
  const sortedOperatorPorts = [...operatorPorts].sort((a, b) => a - b);
  acls.push({
    action: "accept",
    src: operatorSrc,
    dst: serverTags.flatMap((tag) => sortedOperatorPorts.map((port) => `${tag}:${port}`)),
  });

  const policy: MeshAclPolicy = { tagOwners, acls };
  return `${JSON.stringify(policy, null, 2)}\n`;
}

export interface HeadscaleRenderOptions {
  /** Public HTTPS URL of the Headscale coordination server (e.g. `https://hs.example.com`). */
  serverUrl: string;
  /** Pinned Headscale release version (default `v0.28.0`). */
  version?: string;
  /** Base MagicDNS domain inside the tailnet (default `mesh.internal`). */
  baseDomain?: string;
}

/**
 * Renders a hardened Headscale `config.yaml` (`policy.mode: file`, SQLite state, DERP enabled,
 * TLS terminated by the reverse proxy in front of `127.0.0.1:8080`). Never contains secrets.
 */
export function renderHeadscaleConfig(options: HeadscaleRenderOptions): string {
  const url = options.serverUrl.replace(/\/+$/, "");
  const baseDomain = options.baseDomain ?? "mesh.internal";
  return [
    "# Headscale configuration generated by OpsCrew (BSD-3-Clause, pinned release)",
    `server_url: ${url}`,
    "listen_addr: 0.0.0.0:8080",
    "metrics_listen_addr: 127.0.0.1:9090",
    "grpc_listen_addr: 127.0.0.1:50443",
    "grpc_allow_insecure: false",
    "",
    "noise:",
    "  private_key_path: /var/lib/headscale/noise_private.key",
    "",
    "prefixes:",
    "  v4: 100.64.0.0/10",
    "  v6: fd7a:115c:a1e0::/48",
    "",
    "database:",
    "  type: sqlite",
    "  sqlite:",
    "    path: /var/lib/headscale/db.sqlite",
    "",
    "policy:",
    "  mode: file",
    "  path: /etc/headscale/policy.hujson",
    "",
    "dns:",
    "  magic_dns: true",
    `  base_domain: ${baseDomain}`,
    "  override_local_dns: false",
    "",
  ].join("\n");
}

/**
 * Renders a hardened Docker Compose file for self-hosted Headscale pinned to `options.version`
 * (default `v0.28.0`, BSD-3-Clause), binding only to `127.0.0.1:8080` behind a TLS reverse proxy.
 */
export function renderHeadscaleCompose(options: { version?: string } = {}): string {
  const version = options.version ?? HEADSCALE_PINNED_VERSION;
  const tag = version.startsWith("v") ? version : `v${version}`;
  return [
    "# Self-hosted Headscale coordinator (BSD-3-Clause) — place behind HTTPS reverse proxy",
    "services:",
    "  headscale:",
    `    image: ghcr.io/juanfont/headscale:${tag}`,
    "    restart: unless-stopped",
    "    command: serve",
    "    read_only: true",
    "    cap_drop:",
    "      - ALL",
    "    security_opt:",
    "      - no-new-privileges:true",
    "    ports:",
    '      - "127.0.0.1:8080:8080"',
    "    volumes:",
    "      - ./config.yaml:/etc/headscale/config.yaml:ro",
    "      - ./policy.hujson:/etc/headscale/policy.hujson:ro",
    "      - headscale-data:/var/lib/headscale",
    "    tmpfs:",
    "      - /var/run/headscale",
    "",
    "volumes:",
    "  headscale-data:",
    "",
  ].join("\n");
}

/** Plain-English operator join instructions for Tailscale or self-hosted Headscale. */
export function renderMeshJoinGuidance(mesh: MeshConfig): string {
  const tags = mesh.tags.join(",");
  if (mesh.provider === "tailscale") {
    return [
      TAILSCALE_PERSONAL_NOTICE,
      `Server tags: ${tags}${mesh.operatorTag ? ` (operator tag: ${mesh.operatorTag})` : ""}`,
      "Join your laptop or phone with the official Tailscale app and sign in to the same tailnet.",
      "To join servers non-interactively, create a short-lived tagged auth key in Tailscale Admin Console and export OPSCREW_MESH_AUTHKEY (never commit it to git).",
    ].join("\n");
  }
  return [
    `Self-hosted Headscale (BSD-3-Clause, pinned ${mesh.version}) at ${mesh.controlUrl}`,
    `Server tags: ${tags}${mesh.operatorTag ? ` (operator tag: ${mesh.operatorTag})` : ""}`,
    `Create a short-lived pre-auth key on your Headscale server: headscale preauthkeys create --user <user> --expiration 1h --tags ${tags}`,
    `Linux/macOS/Windows operator device: tailscale up --login-server=${mesh.controlUrl}`,
    `Android & iOS official Tailscale app: open Settings -> Alternate server / Alternate Coordination Server -> enter ${mesh.controlUrl}.`,
  ].join("\n");
}
