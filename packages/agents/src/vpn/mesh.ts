/**
 * `opscrew vpn mesh` (feature 056): configure a Tailscale or self-hosted Headscale private mesh
 * network in `opscrew/plan.yaml`, render least-privilege HuJSON ACLs and Headscale configuration,
 * and join or leave each app server via a hash-approved `tailscale-mesh` host plan.
 *
 * Pre-auth keys are read only at apply time from `OPSCREW_MESH_AUTHKEY`, `TS_AUTHKEY`, or a masked
 * prompt — never from CLI flags, never written into `plan.yaml`, host plans, or logs.
 */
import { OpsCrewError } from "@opscrew/core";
import {
  defaultMeshOperatorTag,
  defaultMeshServerTag,
  HEADSCALE_PINNED_VERSION,
  renderHeadscaleCompose,
  renderHeadscaleConfig,
  renderMeshAclPolicy,
  renderMeshJoinGuidance,
  TAILSCALE_PERSONAL_NOTICE,
} from "@opscrew/iac-templates";
import {
  type DeployPlan,
  type MeshConfig,
  MeshConfigSchema,
  readArtifact,
} from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { commandFlags } from "../environments/choice";
import { allocateNetwork, tailscaleMeshHostPlan, x25519KeyPair } from "../network";
import { type HostPlanOutcome, outcomeSummary, withApprovals, writePlanIfChanged } from "../shared";
import { recordGeneratedEntries } from "../shared/app-secrets";
import { approveAndApplyHostPlan } from "../shared/host-plan";
import { appServers } from "../shared/servers";
import { networkServer, requireServers, VPN_PHASE, type VpnServices } from "./servers";

/** Options for {@link vpnMesh}. Never accepts a plaintext auth key flag. */
export interface VpnMeshOptions {
  provider: "tailscale" | "headscale";
  /** Required for Headscale (HTTPS control plane URL). Refused for Tailscale. */
  controlUrl?: string;
  /** Server ACL tags (`tag:...`). Defaults to `tag:opscrew-<app>`. */
  tags?: string[];
  /** Operator ACL tags (`tag:...`). Defaults to `tag:opscrew-<app>-ops`. */
  operatorTags?: string[];
  /** Whether servers accept MagicDNS/mesh DNS (default `false`). */
  acceptDns?: boolean;
  /** Render and return/print only; do not apply changes to servers. */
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
  applied: boolean;
  removed?: boolean;
}

function validateMeshConfig(
  plan: DeployPlan,
  options: VpnMeshOptions,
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
    ...(options.provider === "headscale" ? { version: HEADSCALE_PINNED_VERSION } : {}),
    tags,
    ...(operatorTags[0] !== undefined ? { operatorTag: operatorTags[0] } : {}),
    acceptDns: options.acceptDns === true,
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
            ? "Pass an HTTPS --control-url such as https://headscale.example.com and valid tag:<name> tags."
            : "Use valid tag:<name> tags and omit --control-url for Tailscale.",
      },
    );
  }
  return { mesh: parsed.data, tags, operatorTags };
}

/**
 * Configures Tailscale or Headscale in `opscrew/plan.yaml` and joins (or removes) every app server
 * through a hash-approved `tailscale-mesh` host plan.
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
      const { mesh: _removed, ...restNetwork } = plan.network;
      plan = withApprovals({ ...plan, network: restNetwork }, outcomes);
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

  const { mesh, tags, operatorTags } = validateMeshConfig(plan, options);
  const serverNames = appServers(plan);
  const inspected = [];
  for (const name of serverNames) {
    inspected.push(await networkServer(deps, plan, name, services));
  }

  let allocatedPrivateKeys: Record<string, string> | undefined;
  if (plan.network === undefined) {
    const keys = services.keys ?? x25519KeyPair;
    const facts = Object.fromEntries(inspected.map((s) => [s.name, s.facts]));
    const allocated = allocateNetwork(plan, facts, keys);
    allocatedPrivateKeys = allocated.privateKeys;
    plan = { ...plan, network: { ...allocated.network, mesh } };
  } else {
    plan = { ...plan, network: { ...plan.network, mesh } };
  }

  const aclPolicy = renderMeshAclPolicy(plan, { sshPort: inspected[0]?.sshPort ?? 22 });
  const headscaleConfig =
    mesh.provider === "headscale"
      ? renderHeadscaleConfig({ serverUrl: mesh.controlUrl })
      : undefined;
  const headscaleCompose =
    mesh.provider === "headscale" ? renderHeadscaleCompose({ version: mesh.version }) : undefined;
  const guidanceLines = renderMeshJoinGuidance(mesh).split("\n");

  // Resolve the auth key at most once, lazily after the user approves the first host plan.
  let cachedAuthKey: string | undefined;
  const resolveAuthKey = async (): Promise<string> => {
    if (cachedAuthKey !== undefined) return cachedAuthKey;
    const raw =
      (await options.readAuthKey?.()) ?? deps.env.OPSCREW_MESH_AUTHKEY ?? deps.env.TS_AUTHKEY;
    const key = raw?.trim();
    if (key === undefined || key === "") {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `Joining ${mesh.provider === "headscale" ? "Headscale" : "Tailscale"} requires a pre-auth key, and none was supplied. Nothing on the server was changed.`,
        {
          hint: "Export OPSCREW_MESH_AUTHKEY (or TS_AUTHKEY) in your shell before running `opscrew vpn mesh`, or run interactively to enter it at a hidden prompt. Never pass an auth key as a command-line argument.",
        },
      );
    }
    deps.redactor.addLiteral(key, "tailscale-auth-key");
    cachedAuthKey = key;
    return key;
  };

  const outcomes: HostPlanOutcome[] = [];
  for (const server of inspected) {
    const hostPlan = tailscaleMeshHostPlan(
      plan,
      server.name,
      server.facts,
      { sshPort: server.sshPort },
      command,
    );
    outcomes.push(
      await approveAndApplyHostPlan(deps, {
        plan: hostPlan,
        remote: server.remote,
        apply: server.apply,
        verifyLogin: server.verifyLogin,
        title: `Join ${mesh.provider === "headscale" ? "Headscale" : "Tailscale"} mesh on server ${server.name}`,
        server: `server ${server.name}`,
        planOf: `server ${server.name}`,
        upToDate: `Server ${server.name} is already joined to the mesh.`,
        command,
        phase: VPN_PHASE,
        ...(options.planOnly === true ? { planOnly: true } : {}),
        secrets: async () => ({ tailscaleAuthKey: await resolveAuthKey() }),
      }),
    );
  }

  const { hostPlanHashes, applied } = outcomeSummary(outcomes);
  if (options.planOnly !== true) {
    if (allocatedPrivateKeys !== undefined) {
      await recordGeneratedEntries(deps, "network", allocatedPrivateKeys);
    }
    plan = withApprovals(plan, outcomes);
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
    applied,
  };
}
