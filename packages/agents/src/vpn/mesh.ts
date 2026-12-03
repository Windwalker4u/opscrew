/**
 * `opscrew vpn mesh` (feature 056): configure a Tailscale or self-hosted Headscale private mesh
 * network in `opscrew/plan.yaml` (standalone mesh-only mode without WireGuard, or alongside an
 * existing WireGuard network), merge/validate/apply least-privilege ACLs through Tailscale's
 * Policy API v2 or Headscale's CLI under a hash-approved plan, and join or leave each app server
 * via a hash-approved `tailscale-mesh` host plan.
 *
 * Pre-auth keys are read only at apply time from `OPSCREW_MESH_AUTHKEY`, `TS_AUTHKEY`, or a masked
 * prompt — never from CLI flags, never written into `plan.yaml`, host plans, or logs.
 */
import { readHeadscalePolicy, readTailscaleStatus } from "@opscrew/connector-ssh-host";
import { canonicalJson, OpsCrewError, sha256Hex } from "@opscrew/core";
import {
  buildMeshAclPolicy,
  defaultMeshOperatorTag,
  defaultMeshServerTag,
  HEADSCALE_PINNED_VERSION,
  mergeMeshAclPolicy,
  renderHeadscaleCompose,
  renderHeadscaleConfig,
  renderMeshAclPolicy,
  renderMeshJoinGuidance,
  TAILSCALE_PERSONAL_NOTICE,
} from "@opscrew/iac-templates";
import {
  type DeployPlan,
  isMeshOnlyNetwork,
  type MeshConfig,
  MeshConfigSchema,
  type MeshNode,
  readArtifact,
} from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { commandFlags } from "../environments/choice";
import { TailscalePolicyClient, tailscaleMeshHostPlan, tailscaleOAuthFromEnv } from "../network";
import {
  type HostPlanOutcome,
  outcomeSummary,
  refusalReason,
  withApprovals,
  writePlanIfChanged,
} from "../shared";
import { approveAndApplyHostPlan } from "../shared/host-plan";
import { appServers } from "../shared/servers";
import { networkServer, requireServers, VPN_PHASE, type VpnServices } from "./servers";

/** Options for {@link vpnMesh}. Never accepts a plaintext auth key flag. */
export interface VpnMeshOptions {
  provider: "tailscale" | "headscale";
  /** Required for Headscale (HTTPS control plane URL without embedded credentials). Refused for Tailscale. */
  controlUrl?: string;
  /** Server ACL tags (`tag:...`). Defaults to `tag:opscrew-<app>`. */
  tags?: string[];
  /** Operator ACL tags (`tag:...`). Defaults to `tag:opscrew-<app>-operator`. */
  operatorTags?: string[];
  /** Headscale admin users placed in `group:opscrew-admins` (default `["admin@"]`). */
  headscaleAdminUsers?: string[];
  /** Whether servers accept MagicDNS/mesh DNS (default `false`). */
  acceptDns?: boolean;
  /**
   * Apply the merged ACL policy (Tailscale Policy API v2 with an OAuth client scoped only to
   * `policy_file`, or Headscale CLI on the server). When omitted, applies automatically whenever
   * Tailscale OAuth credentials are configured or Headscale CLI is installed on the target server.
   */
  applyPolicy?: boolean;
  /** Path to Headscale's policy file when Headscale runs in `policy.mode: file`. */
  headscalePolicyPath?: string;
  /** Render and show plans/diff only; do not save `plan.yaml` or apply changes. */
  planOnly?: boolean;
  /** Leave the mesh on every server and remove `network.mesh` from `plan.yaml`. */
  remove?: boolean;
  /** Lazy secret reader invoked only after host-plan approval (masked interactive prompt or env). */
  readAuthKey?: () => Promise<string | undefined>;
  services?: VpnServices;
}

/** Result returned by {@link vpnMesh}. Contains zero secrets. */
export interface VpnMeshResult {
  provider: "tailscale" | "headscale";
  controlUrl?: string;
  tags: string[];
  operatorTags: string[];
  notice: string;
  aclPolicy: string;
  headscaleConfig?: string;
  headscaleCompose?: string;
  joinGuidance: readonly string[];
  hostPlanHashes: string[];
  policyPlanHash?: string;
  policyApplied?: boolean;
  applied: boolean;
  removed?: boolean;
}

function validateMeshConfig(
  plan: DeployPlan,
  options: VpnMeshOptions,
  existingNodes: readonly MeshNode[] = [],
): { mesh: MeshConfig; tags: string[]; operatorTags: string[] } {
  const tags =
    options.tags !== undefined && options.tags.length > 0
      ? options.tags
      : [defaultMeshServerTag(plan.app.name)];
  const operatorTags =
    options.operatorTags !== undefined && options.operatorTags.length > 0
      ? options.operatorTags
      : [defaultMeshOperatorTag(plan.app.name)];
  const candidate = {
    provider: options.provider,
    ...(options.controlUrl !== undefined ? { controlUrl: options.controlUrl } : {}),
    tags,
    ...(operatorTags[0] !== undefined ? { operatorTag: operatorTags[0] } : {}),
    acceptDns: options.acceptDns === true,
    nodes: [...existingNodes],
  };
  const parsed = MeshConfigSchema.safeParse(candidate);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new OpsCrewError(
      "INVALID_INPUT",
      `The mesh network settings are not valid (${issue?.path.join(".") || "mesh"}: ${issue?.message ?? "invalid"}). Nothing was changed.`,
      {
        hint:
          options.provider === "headscale"
            ? "Pass an HTTPS --control-url without embedded credentials (such as https://headscale.example.com) and valid tag:<name> tags."
            : "Use valid tag:<name> tags and omit --control-url for Tailscale.",
      },
    );
  }
  return { mesh: parsed.data, tags, operatorTags };
}

/** Picks the first private/CGNAT IPv4 address from `tailscaleIps`. */
function pickTailnetIpv4(ips: readonly string[]): string | undefined {
  return ips.find((ip) => /^\d{1,3}(?:\.\d{1,3}){3}$/.test(ip));
}

/**
 * Merges OpsCrew's tagged ACL section into Tailscale's existing policy through Policy API v2,
 * validates it before asking for approval, shows the exact diff under a SHA-256 hash-bound
 * approval, and writes it with `If-Match: <ETag>`.
 */
async function applyTailscaleAclPolicy(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: {
    sshPort: number;
    planOnly: boolean;
    command: string;
    requireCredentials: boolean;
    services: VpnServices;
  },
): Promise<{ hash?: string; applied: boolean }> {
  const api =
    options.services.tailscalePolicy ??
    (() => {
      const creds = tailscaleOAuthFromEnv(deps.env, deps.redactor);
      return creds === undefined
        ? undefined
        : new TailscalePolicyClient({
            credentials: creds,
            fetch: deps.fetch,
            redactor: deps.redactor,
          });
    })();
  if (api === undefined) {
    if (options.requireCredentials) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        "Applying Tailscale ACLs requires OAuth client credentials (OPSCREW_TAILSCALE_OAUTH_CLIENT_ID and OPSCREW_TAILSCALE_OAUTH_CLIENT_SECRET), and none were set. Nothing was changed.",
        {
          hint: "Create a Tailscale OAuth client with ONLY the `policy_file` scope, export OPSCREW_TAILSCALE_OAUTH_CLIENT_ID and OPSCREW_TAILSCALE_OAUTH_CLIENT_SECRET, and re-run.",
        },
      );
    }
    return { applied: false };
  }

  const desired = buildMeshAclPolicy(plan, { sshPort: options.sshPort });
  const mesh = plan.network?.mesh;
  const serverTags = mesh?.tags ?? [defaultMeshServerTag(plan.app.name)];
  const operatorSources = [
    ...(mesh?.operatorTag !== undefined ? [mesh.operatorTag] : []),
    "autogroup:admin",
  ];

  deps.reporter.step("Reading current Tailscale tailnet ACL policy (read-only)");
  const snapshot = await api.getPolicy();
  const merged = mergeMeshAclPolicy(snapshot.policyText, desired, {
    serverTags,
    operatorSources,
  });
  if (!merged.changed) {
    deps.reporter.info("Tailscale ACL policy already includes OpsCrew's rules; nothing to change.");
    return { applied: false };
  }

  deps.reporter.step("Validating merged Tailscale ACL policy via API (read-only)");
  await api.validatePolicy(merged.afterJson);

  const hash = sha256Hex(
    canonicalJson({
      provider: "tailscale",
      etag: snapshot.etag,
      policy: merged.afterJson,
    }),
  );
  const diffText = [
    "Tailscale tailnet ACL policy update (merges OpsCrew's tagged section; keeps all other rules):",
    ...merged.diffLines,
    "",
    `Plan hash: ${hash}`,
  ].join("\n");

  if (options.planOnly) {
    deps.reporter.info(diffText);
    return { hash, applied: false };
  }

  const record = await deps.approvals.request({
    kind: "remote-exec",
    title: `Update Tailscale ACL policy for ${plan.app.name} (merge OpsCrew tags)`,
    details: diffText,
    planHash: hash,
  });
  if (!record.approved) {
    throw new OpsCrewError(
      "APPROVAL_REFUSED",
      `The Tailscale ACL policy update was not approved${refusalReason(record)}, so Tailscale's policy was not changed.`,
      {
        hint: `Review the diff, then run \`${options.command} --approve ${hash}\` to apply it.`,
      },
    );
  }
  await deps.approvals.assertApprovedRemoteExec(hash);
  deps.reporter.step("Writing merged Tailscale ACL policy with If-Match");
  await api.setPolicy(merged.afterJson, snapshot.etag);
  await deps.audit.append({
    kind: "provider-call",
    actor: "opscrew",
    action: "update tailscale acl policy",
    phase: VPN_PHASE,
    target: `tailscale-acl:${hash}`,
    decision: "allow",
    detail: `Merged OpsCrew tags (${serverTags.join(", ")}) into Tailscale policy.`,
  });
  deps.reporter.success("Tailscale ACL policy updated (OpsCrew tags merged).");
  return { hash, applied: true };
}

/**
 * Configures Tailscale or Headscale in `opscrew/plan.yaml` (standalone mesh-only mode with zero
 * WireGuard members when no network exists, or keeping an existing WireGuard network untouched)
 * and joins (or removes) every app server through a hash-approved `tailscale-mesh` host plan.
 */
export async function vpnMesh(deps: PhaseDeps, options: VpnMeshOptions): Promise<VpnMeshResult> {
  let plan = await readArtifact("plan", deps.paths.files.plan);
  requireServers(plan);
  const services = options.services ?? {};
  const flag = await commandFlags(deps.paths.root, deps.paths.environment, deps.paths.app);
  const baseCommand =
    options.provider === "headscale" && options.controlUrl !== undefined
      ? `opscrew vpn mesh headscale --control-url ${options.controlUrl}${flag}`
      : `opscrew vpn mesh ${options.provider}${flag}`;
  const command = options.remove === true ? `${baseCommand} --remove` : baseCommand;

  const notice =
    options.provider === "tailscale"
      ? TAILSCALE_PERSONAL_NOTICE
      : `Headscale ${HEADSCALE_PINNED_VERSION} (BSD-3-Clause) is self-hosted with no third-party SaaS account and works with the official Tailscale mobile and desktop apps via a custom login server.`;
  deps.reporter.info(notice);

  if (options.remove === true) {
    const existing = plan.network?.mesh;
    if (existing === undefined) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        "This app has no Tailscale or Headscale mesh network configured in opscrew/plan.yaml. Nothing was changed.",
        { hint: `Configure one first with \`opscrew vpn mesh ${options.provider}${flag}\`.` },
      );
    }
    // Never remove the mesh while public SSH is closed and the mesh is the only private path.
    if (plan.network?.publicSsh === false && isMeshOnlyNetwork(plan.network)) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        "Public SSH is closed and this mesh network is the only private path to your servers, so leaving the mesh would lock you out. Nothing was changed.",
        {
          hint: `Open public SSH first with \`opscrew secure --open-public-ssh${flag}\`, then run \`${command}\` again.`,
        },
      );
    }
    const outcomes: HostPlanOutcome[] = [];
    for (const name of appServers(plan)) {
      const server = await networkServer(deps, plan, name, services);
      const hostPlan = tailscaleMeshHostPlan(
        plan,
        name,
        server.facts,
        { sshPort: server.sshPort, remove: true },
        command,
      );
      outcomes.push(
        await approveAndApplyHostPlan(deps, {
          plan: hostPlan,
          remote: server.remote,
          apply: server.apply,
          verifyLogin: server.verifyLogin,
          title: `Leave ${existing.provider === "headscale" ? "Headscale" : "Tailscale"} mesh on server ${name}`,
          server: `server ${name}`,
          planOf: `server ${name}`,
          upToDate: `Server ${name} is not connected to the mesh.`,
          command,
          phase: VPN_PHASE,
          ...(options.planOnly === true ? { planOnly: true } : {}),
          secrets: async () => ({}),
        }),
      );
    }
    const { hostPlanHashes, applied } = outcomeSummary(outcomes);
    if (options.planOnly !== true && plan.network !== undefined) {
      if (isMeshOnlyNetwork(plan.network)) {
        const { network: _removedNetwork, ...restPlan } = plan;
        plan = withApprovals(restPlan, outcomes);
      } else {
        const { mesh: _removed, ...restNetwork } = plan.network;
        plan = withApprovals({ ...plan, network: restNetwork }, outcomes);
      }
      await writePlanIfChanged(deps, plan);
    }
    return {
      provider: existing.provider,
      ...(existing.provider === "headscale" ? { controlUrl: existing.controlUrl } : {}),
      tags: existing.tags ?? [defaultMeshServerTag(plan.app.name)],
      operatorTags:
        existing.operatorTag !== undefined
          ? [existing.operatorTag]
          : [defaultMeshOperatorTag(plan.app.name)],
      notice,
      aclPolicy: "",
      joinGuidance: [],
      hostPlanHashes,
      applied,
      removed: true,
    };
  }

  const existingNodes = plan.network?.mesh?.nodes ?? [];
  const { mesh, tags, operatorTags } = validateMeshConfig(plan, options, existingNodes);
  const serverNames = appServers(plan);
  const inspected = [];
  for (const name of serverNames) {
    inspected.push(await networkServer(deps, plan, name, services));
  }

  // Real alternative beside 018 WireGuard: a fresh app gets mesh-only `plan.network` with ZERO
  // WireGuard range, members, or keys. An app that already has WireGuard keeps its WireGuard
  // network intact and adds `mesh` beside it.
  if (plan.network === undefined) {
    plan = {
      ...plan,
      network: {
        members: [],
        devices: [],
        grants: [],
        publicSsh: true,
        mesh,
      },
    };
  } else {
    plan = { ...plan, network: { ...plan.network, mesh } };
  }

  const sshPort = inspected[0]?.sshPort ?? 22;
  const aclOptions = {
    sshPort,
    ...(options.headscaleAdminUsers !== undefined
      ? { headscaleAdminUsers: options.headscaleAdminUsers }
      : {}),
  };
  const aclPolicy = renderMeshAclPolicy(plan, aclOptions);
  const headscaleConfig =
    mesh.provider === "headscale"
      ? renderHeadscaleConfig({ serverUrl: mesh.controlUrl })
      : undefined;
  const headscaleCompose =
    mesh.provider === "headscale"
      ? renderHeadscaleCompose({ version: HEADSCALE_PINNED_VERSION })
      : undefined;
  const guidanceLines = renderMeshJoinGuidance(mesh).split("\n");

  // Tailscale ACL policy merge/validate/write through Policy API v2 (hash-approved) BEFORE joining
  // servers so the server tags exist in `tagOwners` when `tailscale up --advertise-tags=...` runs.
  let policyPlanHash: string | undefined;
  let policyApplied = false;
  if (mesh.provider === "tailscale") {
    const policyOutcome = await applyTailscaleAclPolicy(deps, plan, {
      sshPort,
      planOnly: options.planOnly === true,
      command,
      requireCredentials: options.applyPolicy === true,
      services,
    });
    policyPlanHash = policyOutcome.hash;
    policyApplied = policyOutcome.applied;
  }

  // Resolve the reusable, pre-authorised, non-ephemeral tagged auth key at most once, lazily after
  // the user approves the first host plan.
  let cachedAuthKey: string | undefined;
  const resolveAuthKey = async (): Promise<string> => {
    if (cachedAuthKey !== undefined) return cachedAuthKey;
    const raw =
      (await options.readAuthKey?.()) ?? deps.env.OPSCREW_MESH_AUTHKEY ?? deps.env.TS_AUTHKEY;
    const key = raw?.trim();
    if (key === undefined || key === "") {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `Joining ${mesh.provider === "headscale" ? "Headscale" : "Tailscale"} requires a reusable, pre-authorised, non-ephemeral tagged pre-auth key, and none was supplied. Nothing on the server was changed.`,
        {
          hint:
            mesh.provider === "headscale"
              ? `Create one on your Headscale server (\`headscale preauthkeys create --user <user> --reusable --expiration 1h --tags ${tags.join(",")}\`), export OPSCREW_MESH_AUTHKEY, and re-run. Reusable keys work across multiple servers and non-ephemeral keys keep servers online across restarts.`
              : `Create a short-lived reusable, pre-authorised, non-ephemeral tagged auth key (${tags.join(",")}) in Tailscale Admin Console, export OPSCREW_MESH_AUTHKEY (or TS_AUTHKEY), and re-run. Never pass an auth key as a command-line argument.`,
        },
      );
    }
    deps.redactor.addLiteral(key, "tailscale-auth-key");
    cachedAuthKey = key;
    return key;
  };

  // For Headscale, if the server has `headscale` CLI installed (or `--apply-policy` was passed),
  // read the existing policy on the first server, merge OpsCrew's tagged section (preserving all
  // existing user rules, never emitting `autogroup:admin`), and bind it into the host plan.
  let headscaleMergedPolicy: string | undefined;
  let headscalePolicyDiff: string[] = [];
  if (mesh.provider === "headscale") {
    const headscaleHost = inspected.find((s) => s.facts.tailscale?.headscaleInstalled === true);
    const targetServer = headscaleHost ?? (options.applyPolicy === true ? inspected[0] : undefined);
    if (targetServer !== undefined) {
      const readPolicy = services.readHeadscalePolicy ?? readHeadscalePolicy;
      const existingPolicy = await readPolicy(targetServer.remote, options.headscalePolicyPath);
      const desired = buildMeshAclPolicy(plan, aclOptions);
      const merged = mergeMeshAclPolicy(existingPolicy, desired, {
        serverTags: tags,
        operatorSources: [
          ...(mesh.operatorTag !== undefined ? [mesh.operatorTag] : []),
          "group:opscrew-admins",
        ],
      });
      if (merged.changed) {
        headscaleMergedPolicy = merged.afterJson;
        headscalePolicyDiff = merged.diffLines;
      }
    }
  }

  const outcomes: HostPlanOutcome[] = [];
  let attachedHeadscalePolicy = false;
  for (const server of inspected) {
    const includePolicy =
      headscaleMergedPolicy !== undefined &&
      !attachedHeadscalePolicy &&
      (server.facts.tailscale?.headscaleInstalled === true || options.applyPolicy === true);
    if (includePolicy) attachedHeadscalePolicy = true;
    const hostPlan = tailscaleMeshHostPlan(
      plan,
      server.name,
      server.facts,
      {
        sshPort: server.sshPort,
        ...(includePolicy ? { headscalePolicy: headscaleMergedPolicy } : {}),
        ...(includePolicy && options.headscalePolicyPath !== undefined
          ? { headscalePolicyPath: options.headscalePolicyPath }
          : {}),
      },
      command,
    );
    const outcome = await approveAndApplyHostPlan(deps, {
      plan: hostPlan,
      remote: server.remote,
      apply: server.apply,
      verifyLogin: server.verifyLogin,
      title: `Join ${mesh.provider === "headscale" ? "Headscale" : "Tailscale"} mesh on server ${server.name}`,
      ...(includePolicy && headscalePolicyDiff.length > 0
        ? {
            intro: [
              "Headscale ACL policy diff (validated with `headscale check policy` before applying):",
              ...headscalePolicyDiff,
            ],
          }
        : {}),
      server: `server ${server.name}`,
      planOf: `server ${server.name}`,
      upToDate: `Server ${server.name} is already joined to the mesh.`,
      command,
      phase: VPN_PHASE,
      ...(options.planOnly === true ? { planOnly: true } : {}),
      secrets: async () => ({ tailscaleAuthKey: await resolveAuthKey() }),
    });
    outcomes.push(outcome);
    if (includePolicy && outcome.applied) {
      policyApplied = true;
      policyPlanHash = outcome.hash;
    }
  }

  const { hostPlanHashes, applied } = outcomeSummary(outcomes);
  if (options.planOnly !== true) {
    // Read each server's tailnet IPv4 (and MagicDNS name) so OpsCrew reaches servers and publishes
    // private services (Portainer, extra-server DBs, monitoring) on their tailnet addresses.
    const readStatus = services.readTailscaleStatus ?? readTailscaleStatus;
    const nodesByName = new Map<string, MeshNode>(existingNodes.map((n) => [n.name, n]));
    for (const server of inspected) {
      const status = await readStatus(server.remote).catch(() => undefined);
      const ipv4 = status?.self ? pickTailnetIpv4(status.self.tailscaleIps) : undefined;
      if (ipv4 !== undefined) {
        nodesByName.set(server.name, {
          name: server.name,
          address: ipv4,
          ...(status?.self?.dnsName !== undefined ? { dnsName: status.self.dnsName } : {}),
        });
      }
    }
    const nodes = serverNames
      .map((name) => nodesByName.get(name))
      .filter((node): node is MeshNode => node !== undefined);
    const nextMesh: MeshConfig = { ...mesh, nodes };
    plan = withApprovals(
      {
        ...plan,
        network: {
          ...(plan.network as NonNullable<DeployPlan["network"]>),
          mesh: nextMesh,
        },
      },
      outcomes,
    );
    await writePlanIfChanged(deps, plan);
  }
  deps.reporter.info(["Operator device setup:", ...guidanceLines.map((l) => `  ${l}`)].join("\n"));

  return {
    provider: mesh.provider,
    ...(mesh.provider === "headscale" ? { controlUrl: mesh.controlUrl } : {}),
    tags,
    operatorTags,
    notice,
    aclPolicy,
    ...(headscaleConfig !== undefined ? { headscaleConfig } : {}),
    ...(headscaleCompose !== undefined ? { headscaleCompose } : {}),
    joinGuidance: guidanceLines,
    hostPlanHashes,
    ...(policyPlanHash !== undefined ? { policyPlanHash } : {}),
    ...(policyApplied ? { policyApplied: true } : {}),
    applied,
  };
}
