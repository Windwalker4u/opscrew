/**
 * The network's filter with a PostgreSQL standby (057, T5712): the primary's 5432 admits the
 * standby's server, which copies and streams from it, and the standby's own published port admits
 * the app's and the copies' servers, as the primary's does. Without `replica` nothing changes.
 */
import type { DeployPlan } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { networked, splitPlan } from "./__fixtures__/plans";
import { serverNetworkInputs } from "./inputs";
import { networkFilterRules } from "./steps";

const HETZNER = {
  provider: "hetzner",
  mode: "vps-compose",
  location: "nbg1",
  serverType: "cx23",
  backups: true,
} as const;

/**
 * {@link splitPlan} (`db` on server `data`) with a web copy on server `web-2` and, unless
 * `replica` is false, `db`'s standby on server `standby` (or on `app`, after a promotion).
 */
function replicaPlan(replica: "standby" | "app" | false = "standby"): DeployPlan {
  const base = splitPlan();
  const plan: Omit<DeployPlan, "network"> = {
    ...base,
    app: { ...base.app, servers: ["web-2"] },
    servers: [
      ...(base.servers ?? []),
      { name: "web-2", target: HETZNER },
      ...(replica === "standby" ? [{ name: "standby", target: HETZNER }] : []),
    ],
    services: base.services.map((s) =>
      s.name === "db" && replica !== false ? { ...s, replica: { server: replica } } : s,
    ),
    // A standby on the app's server only follows a promotion, which deployment.replicas records.
    ...(replica === "app"
      ? {
          deployment: {
            ...base.deployment,
            replicas: { db: { server: "app", major: 17, fencedAt: "2026-12-01T00:00:00.000Z" } },
          },
        }
      : {}),
  };
  return networked(plan).plan;
}

/** The private address of the member `name`. */
function address(plan: DeployPlan, name: string): string {
  const found = plan.network?.members.find((m) => m.name === name)?.address;
  if (found === undefined) throw new Error(name);
  return found;
}

/** The server's filter rules, from the ports its inputs publish. */
function rules(plan: DeployPlan, server: string) {
  return networkFilterRules(plan, server, serverNetworkInputs(plan, server, true).published);
}

describe("the network's filter with a standby", () => {
  it("admits the standby's server to the primary's 5432", () => {
    const plan = replicaPlan();
    expect(rules(plan, "data")).toEqual([
      {
        port: 5432,
        sources: [address(plan, "app"), address(plan, "web-2"), address(plan, "standby")],
      },
    ]);
  });

  it("publishes the standby's port on its server and admits the app's and the copies' servers", () => {
    const plan = replicaPlan();
    const inputs = serverNetworkInputs(plan, "standby", true);
    expect(inputs.published).toEqual([
      { service: "db", port: 5432, address: address(plan, "standby") },
    ]);
    expect(inputs.localPorts).toEqual([5432]);
    expect(rules(plan, "standby")).toEqual([
      { port: 5432, sources: [address(plan, "app"), address(plan, "web-2")] },
    ]);
  });

  it("publishes a standby on the app's server after a promotion, and admits it to the primary", () => {
    const plan = replicaPlan("app");
    expect(serverNetworkInputs(plan, "app", true).published).toEqual([
      { service: "db", port: 5432, address: address(plan, "app") },
    ]);
    expect(rules(plan, "app")).toEqual([
      { port: 5432, sources: [address(plan, "app"), address(plan, "web-2")] },
    ]);
    expect(rules(plan, "data")).toEqual([
      { port: 5432, sources: [address(plan, "app"), address(plan, "web-2")] },
    ]);
  });

  it("is unchanged without a replica", () => {
    const plan = replicaPlan(false);
    expect(serverNetworkInputs(plan, "app", true).published).toEqual([]);
    expect(rules(plan, "data")).toEqual([
      { port: 5432, sources: [address(plan, "app"), address(plan, "web-2")] },
    ]);
    expect(rules(plan, "web-2").map((rule) => rule.port)).not.toContain(5432);
  });
});
