import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import declaration from "../declaration.json";
import { StaticOvhcloudCatalog } from "./catalog";
import { definition } from "./definition";
import { LOAD_BALANCER_MODULE_FILES } from "./generated/load-balancer-module";
import {
  STATIC_LB_PRICES_AS_OF,
  STATIC_LB_PRICES_EUR,
  STATIC_LB_PRICING_SOURCE,
} from "./static-prices";

const PACKAGE_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");

describe("OVHcloud's declaration", () => {
  it("declares its order, image, prefixes, redaction and agent policy", () => {
    expect(declaration).toEqual({
      contractVersion: 1,
      id: "ovhcloud",
      order: 40,
      defaultImage: "Ubuntu 24.04",
      credentials: { envPrefixes: ["OVH"], redaction: [] },
      agentPolicy: { commands: ["ovhcloud", "openstack"], configDirs: [] },
      loadBalancer: {
        defaultSize: "small",
        priceKey: "ovhcloud-lb",
        currency: "EUR",
        pricesAsOf: STATIC_LB_PRICES_AS_OF,
        pricingSource: STATIC_LB_PRICING_SOURCE,
        sizes: STATIC_LB_PRICES_EUR,
        minHealthIntervalSeconds: 5,
      },
    });
  });

  it("keeps generated load-balancer-module.ts in sync with load-balancer/", () => {
    const dir = join(PACKAGE_DIR, "load-balancer");
    const onDisk = Object.fromEntries(
      readdirSync(dir)
        .sort()
        .map((file) => [file, readFileSync(join(dir, file), "utf8").replace(/\r\n/g, "\n")]),
    );
    expect(LOAD_BALANCER_MODULE_FILES).toEqual(onDisk);
  });

  it("is what the definition is built from", () => {
    expect(definition.id).toBe(declaration.id);
    expect(definition.offering.defaultImage).toBe(declaration.defaultImage);
    expect(definition.credentials.envPrefixes).toEqual(declaration.credentials.envPrefixes);
  });

  it("samples a server type of its static price list at its price", async () => {
    const samples = definition.samples;
    const offers = await new StaticOvhcloudCatalog().listOffers(samples?.location);
    expect(offers.find((offer) => offer.id === samples?.serverType)).toMatchObject({
      // To the cent, as plans show it.
      monthly: { amount: expect.closeTo(samples?.monthly ?? Number.NaN, 2) },
      pricesIncludeVat: samples?.pricesIncludeVat,
    });
  });
});
