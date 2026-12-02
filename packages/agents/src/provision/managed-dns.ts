/**
 * The Cloudflare zone of an app on a managed cloud (AWS, Azure, Google Cloud; issue #86), found
 * before anything changes so that a missing token or zone stops the run at once instead of leaving
 * a deployment whose domain never reaches the app.
 */
import { cloudflareConnector } from "@opscrew/connector-cloudflare";
import { OpsCrewError } from "@opscrew/core";
import type { DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import type { ManagedDnsZone } from "../shared/managed-dns";
import { sharedCloudflareClient } from "./shared-cloudflare";
import type { ProvisionServices } from "./types";

/**
 * The plan's Cloudflare zone and the client that writes its records (`services.sharedCloudflare`,
 * else `CLOUDFLARE_API_TOKEN`'s); `undefined` when the domain's DNS is not on Cloudflare.
 * @throws OpsCrewError when no token is set, or when the token sees no zone for the domain.
 */
export async function managedCloudflareZone(
  deps: Pick<PhaseDeps, "env" | "fetch" | "redactor" | "version">,
  plan: Pick<DeployPlan, "dns">,
  services: Pick<ProvisionServices, "sharedCloudflare">,
): Promise<ManagedDnsZone | undefined> {
  const { domain, provider } = plan.dns;
  if (provider !== "cloudflare" || domain === undefined) return undefined;
  const client = sharedCloudflareClient(deps, services);
  const zone = await client.findZone(domain);
  if (zone === undefined) {
    const scopes = cloudflareConnector(deps).credentials.scopes;
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `Cloudflare: no zone for ${domain} is visible to this token, so OpsCrew could not write the records the domain needs. Nothing was changed.`,
      {
        hint: `Add the domain to Cloudflare (and point its nameservers there), or give the token access to that zone with: ${scopes.join(", ")}. Then run \`opscrew provision\` again.`,
      },
    );
  }
  return { client, zoneId: zone.id, zoneName: zone.name };
}
