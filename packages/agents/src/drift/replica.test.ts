/**
 * Drift and a PostgreSQL standby (057, T5790): the standby's container on its server is one of the
 * plan's components there, so drift never reports it as "not a component".
 */
import { describe, expect, it } from "vitest";
import { replicaWorld } from "../replica/__fixtures__/world";
import { containerDifferences } from "./host";

describe("drift with a PostgreSQL standby", () => {
  it("a standby's container on its server is no difference", async () => {
    const { plan } = await replicaWorld({ record: { server: "standby", major: 17 } });
    const differences = containerDifferences(
      plan,
      [{ name: "shop-db-1", running: true }],
      true,
      "standby",
    );
    expect(differences).toEqual([]);
  });

  it("still reports a container the plan doesn't run there", async () => {
    const { plan } = await replicaWorld({ record: { server: "standby", major: 17 } });
    const details = containerDifferences(
      plan,
      [
        { name: "shop-db-1", running: true },
        { name: "shop-cache-1", running: true },
      ],
      true,
      "standby",
    ).map((difference) => difference.detail);
    expect(details).toEqual([
      "cache runs on the server but is not a component in opscrew/plan.yaml any more (turned off or removed there): the next deploy removes it.",
    ]);
  });
});
