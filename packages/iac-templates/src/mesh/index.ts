/**
 * Tailscale and self-hosted Headscale mesh policy, merge/diff, and server configuration renderers
 * (Feature 056 / Issue #82). Never embeds auth keys, OAuth secrets, or pre-auth keys in any
 * rendered file.
 */
import type { DeployPlan, MeshConfig } from "@opscrew/plan-schema";
import { serviceSpec } from "../catalog";

/** Pinned Headscale stable release (BSD-3-Clause, released 2026-11-26). */
export const HEADSCALE_PINNED_VERSION = "v0.29.8";

/** Official Headscale container image pinned to {@link HEADSCALE_PINNED_VERSION}. */
export const HEADSCALE_IMAGE = `ghcr.io/juanfont/headscale:${HEADSCALE_PINNED_VERSION}`;

/** Mandatory commercial-use notice shown whenever Tailscale is selected or documented. */
export const TAILSCALE_PERSONAL_NOTICE =
  "Notice: Tailscale's free Personal plan is for personal, non-commercial use only. For commercial deployments, use a paid Tailscale plan or self-hosted Headscale (BSD-3-Clause, no Tailscale account needed).";

/** Default Headscale admin group name (Headscale does not support Tailscale's `autogroup:admin`). */
export const HEADSCALE_ADMIN_GROUP = "group:opscrew-admins";

/** Default Headscale user entry inside {@link HEADSCALE_ADMIN_GROUP}. */
export const DEFAULT_HEADSCALE_ADMIN_USERS = ["admin@"] as const;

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

export interface MeshAclRule {
  action: "accept";
  src: string[];
  dst: string[];
}

export interface MeshAclPolicy {
  /** Explicit groups (emitted for Headscale, which does not support `autogroup:admin`). */
  groups?: Record<string, string[]>;
  tagOwners: Record<string, string[]>;
  acls: MeshAclRule[];
}

export interface MeshAclOptions {
  sshPort?: number;
  /**
   * Headscale admin users placed in `group:opscrew-admins` (default `["admin@"]`). Ignored for
   * Tailscale, which uses `autogroup:admin`.
   */
  headscaleAdminUsers?: readonly string[];
}

/**
 * Builds a structured least-privilege Tailscale or Headscale ACL policy for `plan`.
 * - Server nodes (`mesh.tags`) may reach each other only on enabled self-hosted service ports
 *   published on each server's tailnet address.
 * - Operator devices may reach servers on SSH (`sshPort`, default 22) and enabled private
 *   dashboards published on the app server's tailnet address (Portainer 9443, Beszel 8090,
 *   Grafana 3000), plus database/cache ports when explicitly granted.
 * - For **Tailscale**, `tagOwners` and default operator rules use `autogroup:admin`.
 * - For **Headscale**, `autogroup:admin` is never emitted (Headscale only supports `internet`,
 *   `member`, `tagged`, `self`, `nonroot`, and `danger-all`); instead, `groups["group:opscrew-admins"]`
 *   owns the tags and serves as the default operator source.
 */
export function buildMeshAclPolicy(
  plan: Pick<DeployPlan, "app" | "services" | "network" | "observability" | "portainer">,
  options: MeshAclOptions = {},
): MeshAclPolicy {
  const mesh = plan.network?.mesh;
  const isHeadscale = mesh?.provider === "headscale";
  const serverTags = mesh?.tags ?? [defaultMeshServerTag(plan.app.name)];
  const ownerPrincipal = isHeadscale ? HEADSCALE_ADMIN_GROUP : "autogroup:admin";
  const operatorSrc = mesh?.operatorTag ? [mesh.operatorTag] : [ownerPrincipal];
  const sshPort = options.sshPort ?? 22;

  const tagOwners: Record<string, string[]> = {};
  for (const tag of serverTags) tagOwners[tag] = [ownerPrincipal];
  if (mesh?.operatorTag !== undefined) tagOwners[mesh.operatorTag] = [ownerPrincipal];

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

  const acls: MeshAclRule[] = [];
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

  const adminUsers =
    options.headscaleAdminUsers !== undefined && options.headscaleAdminUsers.length > 0
      ? [...options.headscaleAdminUsers]
      : [...DEFAULT_HEADSCALE_ADMIN_USERS];

  return {
    ...(isHeadscale ? { groups: { [HEADSCALE_ADMIN_GROUP]: adminUsers } } : {}),
    tagOwners,
    acls,
  };
}

/** Renders {@link buildMeshAclPolicy} as formatted JSON/HuJSON. */
export function renderMeshAclPolicy(
  plan: Pick<DeployPlan, "app" | "services" | "network" | "observability" | "portainer">,
  options: MeshAclOptions = {},
): string {
  return `${JSON.stringify(buildMeshAclPolicy(plan, options), null, 2)}\n`;
}

/**
 * Strips HuJSON comments (`//` line comments and `/* ... *\/` block comments) and trailing commas
 * outside JSON strings so an existing Tailscale/Headscale policy file can be parsed as JSON.
 */
export function stripHujson(text: string): string {
  let out = "";
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] ?? "";
    const next = text[i + 1] ?? "";
    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < text.length && text[i] !== "\n") i++;
      if (i < text.length) out += "\n";
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
      i++;
      continue;
    }
    out += ch;
  }
  // Remove trailing commas before `}` or `]` outside strings.
  let cleaned = "";
  inString = false;
  escaped = false;
  for (let i = 0; i < out.length; i++) {
    const ch = out[i] ?? "";
    if (inString) {
      cleaned += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      cleaned += ch;
      continue;
    }
    if (ch === ",") {
      let j = i + 1;
      while (j < out.length && /\s/.test(out[j] ?? "")) j++;
      if (out[j] === "}" || out[j] === "]") continue;
    }
    cleaned += ch;
  }
  return cleaned;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** True when `rule` is an OpsCrew-managed ACL targeting only this app's server tags. */
function isManagedRule(
  rule: unknown,
  serverTags: ReadonlySet<string>,
  operatorSources: ReadonlySet<string>,
): boolean {
  if (!isPlainObject(rule)) return false;
  if (rule.action !== "accept") return false;
  if (!Array.isArray(rule.src) || !Array.isArray(rule.dst)) return false;
  const src = rule.src.filter((s): s is string => typeof s === "string");
  const dst = rule.dst.filter((d): d is string => typeof d === "string");
  if (src.length !== rule.src.length || dst.length !== rule.dst.length || dst.length === 0) {
    return false;
  }
  const dstMatchesManaged = dst.every((entry) => {
    const colon = entry.lastIndexOf(":");
    if (colon <= 0) return false;
    return serverTags.has(entry.slice(0, colon));
  });
  if (!dstMatchesManaged) return false;
  const srcMatchesServer = src.every((entry) => serverTags.has(entry));
  const srcMatchesOperator = src.every((entry) => operatorSources.has(entry));
  return srcMatchesServer || srcMatchesOperator;
}

export interface MergedAclPolicy {
  /** Existing policy normalized as formatted JSON (for clean diffing). */
  beforeJson: string;
  /** Merged policy as formatted JSON (preserves all non-OpsCrew sections and rules). */
  afterJson: string;
  /** True when the merged policy differs from the existing one. */
  changed: boolean;
  /** Human-readable unified-style diff lines between `beforeJson` and `afterJson`. */
  diffLines: string[];
}

/**
 * Merges OpsCrew's managed tagged section (`desired`) into an existing Tailscale/Headscale policy
 * document (`existingText`, HuJSON or JSON) WITHOUT replacing or removing the user's other
 * `groups`, `tagOwners`, `acls`, `grants`, `hosts`, `ssh`, `tests`, or other top-level keys.
 */
export function mergeMeshAclPolicy(
  existingText: string,
  desired: MeshAclPolicy,
  options: { serverTags: readonly string[]; operatorSources?: readonly string[] },
): MergedAclPolicy {
  const trimmed = existingText.trim();
  let parsed: unknown = {};
  if (trimmed !== "") {
    parsed = JSON.parse(stripHujson(trimmed));
  }
  if (!isPlainObject(parsed)) {
    throw new Error("Existing tailnet policy must be a JSON/HuJSON object.");
  }
  const beforeJson = `${JSON.stringify(parsed, null, 2)}\n`;

  const merged: Record<string, unknown> = { ...parsed };

  if (desired.groups !== undefined) {
    const existingGroups = isPlainObject(parsed.groups) ? { ...parsed.groups } : {};
    for (const [group, members] of Object.entries(desired.groups)) {
      if (!(group in existingGroups)) {
        existingGroups[group] = [...members];
      }
    }
    merged.groups = existingGroups;
  }

  const existingTagOwners = isPlainObject(parsed.tagOwners) ? { ...parsed.tagOwners } : {};
  for (const [tag, owners] of Object.entries(desired.tagOwners)) {
    existingTagOwners[tag] = [...owners];
  }
  merged.tagOwners = existingTagOwners;

  const serverTagSet = new Set(options.serverTags);
  const operatorSourceSet = new Set(
    options.operatorSources ?? desired.acls.flatMap((rule) => rule.src),
  );
  const existingAcls = Array.isArray(parsed.acls) ? parsed.acls : [];
  const preservedAcls = existingAcls.filter(
    (rule) => !isManagedRule(rule, serverTagSet, operatorSourceSet),
  );
  merged.acls = [...preservedAcls, ...desired.acls];

  const afterJson = `${JSON.stringify(merged, null, 2)}\n`;
  const changed = beforeJson !== afterJson;
  const diffLines = changed ? simpleLineDiff(beforeJson, afterJson) : [];
  return { beforeJson, afterJson, changed, diffLines };
}

/** Concise line-level diff between two formatted JSON documents for approval display. */
function simpleLineDiff(before: string, after: string): string[] {
  const a = before.trimEnd().split("\n");
  const b = after.trimEnd().split("\n");
  const m = a.length;
  const n = b.length;
  // LCS dynamic programming table (policies are small, typically < 500 lines).
  const dp: number[][] = Array.from({ length: m + 1 }, () => Array<number>(n + 1).fill(0));
  for (let i = m - 1; i >= 0; i--) {
    const row = dp[i] as number[];
    const nextRow = dp[i + 1] as number[];
    for (let j = n - 1; j >= 0; j--) {
      row[j] =
        a[i] === b[j] ? (nextRow[j + 1] ?? 0) + 1 : Math.max(nextRow[j] ?? 0, row[j + 1] ?? 0);
    }
  }
  const raw: string[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      raw.push(`  ${a[i]}`);
      i++;
      j++;
    } else if ((dp[i + 1]?.[j] ?? 0) >= (dp[i]?.[j + 1] ?? 0)) {
      raw.push(`- ${a[i]}`);
      i++;
    } else {
      raw.push(`+ ${b[j]}`);
      j++;
    }
  }
  while (i < m) raw.push(`- ${a[i++]}`);
  while (j < n) raw.push(`+ ${b[j++]}`);

  // Show changed lines with 2 lines of surrounding context.
  const keep = new Set<number>();
  for (let idx = 0; idx < raw.length; idx++) {
    const line = raw[idx] ?? "";
    if (line.startsWith("+ ") || line.startsWith("- ")) {
      for (let k = Math.max(0, idx - 2); k <= Math.min(raw.length - 1, idx + 2); k++) {
        keep.add(k);
      }
    }
  }
  const out: string[] = [];
  let last = -1;
  for (let idx = 0; idx < raw.length; idx++) {
    if (!keep.has(idx)) continue;
    if (last !== -1 && idx > last + 1) out.push("  ...");
    out.push(raw[idx] as string);
    last = idx;
  }
  return out;
}

export interface HeadscaleRenderOptions {
  /** Public HTTPS URL of the Headscale coordination server (e.g. `https://hs.example.com`). */
  serverUrl: string;
  /** Pinned Headscale release version (default `v0.29.8`). */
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
    `# Headscale ${HEADSCALE_PINNED_VERSION} configuration generated by OpsCrew (BSD-3-Clause, pinned release)`,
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
 * (default `v0.29.8`, BSD-3-Clause), binding only to `127.0.0.1:8080` behind a TLS reverse proxy.
 */
export function renderHeadscaleCompose(options: { version?: string } = {}): string {
  const version = options.version ?? HEADSCALE_PINNED_VERSION;
  const tag = version.startsWith("v") ? version : `v${version}`;
  return [
    `# Self-hosted Headscale ${tag} coordinator (BSD-3-Clause) — place behind HTTPS reverse proxy`,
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
      "To join servers non-interactively, create a short-lived reusable, pre-authorised, non-ephemeral tagged auth key in Tailscale Admin Console and export OPSCREW_MESH_AUTHKEY (reusable covers multi-server apps; non-ephemeral keeps servers in the tailnet across reboots; never commit it to git).",
      "To let OpsCrew merge and validate ACLs automatically, create a Tailscale OAuth client with ONLY the `policy_file` scope and export OPSCREW_TAILSCALE_OAUTH_CLIENT_ID and OPSCREW_TAILSCALE_OAUTH_CLIENT_SECRET.",
    ].join("\n");
  }
  return [
    `Self-hosted Headscale (BSD-3-Clause, pinned ${HEADSCALE_PINNED_VERSION}) at ${mesh.controlUrl}`,
    `Server tags: ${tags}${mesh.operatorTag ? ` (operator tag: ${mesh.operatorTag})` : ""}`,
    `Create a short-lived reusable, non-ephemeral pre-auth key on your Headscale server: headscale preauthkeys create --user <user> --reusable --expiration 1h --tags ${tags}`,
    "Why reusable and non-ephemeral: a single-use key fails on the second server, and ephemeral nodes are removed when they go offline.",
    `Linux/macOS/Windows operator device: tailscale up --login-server=${mesh.controlUrl}`,
    `Android & iOS official Tailscale app: open Settings -> Alternate server / Alternate Coordination Server -> enter ${mesh.controlUrl}.`,
  ].join("\n");
}
