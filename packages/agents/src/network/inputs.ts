import { publishedOnNetwork, serviceSpec } from "@opscrew/iac-templates";
import { APP_SERVER, type DeployPlan, replicasOn } from "@opscrew/plan-schema";

/**
 * What a server's `network` and `network-filter` steps are planned from besides the plan, as
 * provision and drift both plan them:
 * - `dashboardsOnNetwork`: Beszel's and Portainer's dashboards are published on the app server's
 *   private address for the devices, only when the network has devices and that server hosts this
 *   app alone (`alone`: always on a server OpsCrew created);
 * - `published`: each port published on the server's private address (`publishedOnNetwork`), then
 *   each PostgreSQL standby's there ({@link standbysPublished});
 * - `localPorts`: the services' TCP ports among them (not the dashboards'), which the server's own
 *   Docker networks may reach.
 */
export function serverNetworkInputs(
  plan: DeployPlan,
  server: string,
  alone: boolean,
): {
  dashboardsOnNetwork: boolean;
  published: ReturnType<typeof publishedOnNetwork>;
  localPorts: number[];
} {
  const dashboardsOnNetwork =
    server === APP_SERVER && (plan.network?.devices.length ?? 0) > 0 && alone;
  const published = [
    ...publishedOnNetwork(plan, server, { dashboardsOnNetwork }),
    ...standbysPublished(plan, server),
  ];
  const localPorts = [
    ...new Set(published.filter((entry) => entry.dashboard !== true).map((entry) => entry.port)),
  ];
  return { dashboardsOnNetwork, published, localPorts };
}

/**
 * The PostgreSQL standbys on `server` (057), each on that server's private address and its
 * primary's port, as the server's Compose file publishes them: every service whose `replica` runs
 * there, on the app's server or one of the plan's extra servers, other than the primary's own.
 * `publishedOnNetwork` leaves them out, as it leaves out every standby.
 */
function standbysPublished(
  plan: DeployPlan,
  server: string,
): ReturnType<typeof publishedOnNetwork> {
  const placed = server === APP_SERVER || (plan.servers ?? []).some((s) => s.name === server);
  const address = plan.network?.members.find((m) => m.name === server)?.address;
  if (!placed || address === undefined) return [];
  return replicasOn(plan, server)
    .filter((service) => (service.server ?? APP_SERVER) !== server)
    .map((service) => ({ service: service.name, port: serviceSpec(service.kind).port, address }));
}
