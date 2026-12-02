import { describe, expect, it } from "vitest";
import { ScalewayCatalog, StaticScalewayCatalog } from "./catalog";
import { ScalewayClient } from "./client";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("ScalewayCatalog and StaticScalewayCatalog", () => {
  it("joins live Product Catalog EUR prices, Instance specs, and zonal availability while rejecting unknown zones", async () => {
    const fetchStub: typeof fetch = async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/instance/v1/zones/unknown-1/products/servers") {
        return json({ message: "unknown zone" }, 400);
      }
      if (url.pathname === "/instance/v1/zones/unknown-1/products/servers/availability") {
        return json({ message: "unknown zone" }, 400);
      }
      if (url.pathname === "/instance/v1/zones/fr-par-1/products/servers") {
        return json({
          servers: {
            "DEV1-S": {
              arch: "x86_64",
              ncpus: 2,
              ram: 2_147_483_648,
              gpu: 0,
              end_of_service: false,
              volumes_constraint: { min_size: 0, max_size: 20_000_000_000 },
            },
            "GP1-XS": {
              arch: "x86_64",
              ncpus: 4,
              ram: 17_179_869_184,
              gpu: 0,
              end_of_service: false,
              volumes_constraint: { min_size: 0, max_size: 150_000_000_000 },
            },
            // Skipped: ARM64 SBS-only type with null/zero local volume constraints
            "BASIC2-A2C-4G": {
              arch: "arm64",
              ncpus: 2,
              ram: 4_294_967_296,
              gpu: null,
              volumes_constraint: { min_size: 0, max_size: 0 },
            },
          },
        });
      }
      if (url.pathname === "/instance/v1/zones/fr-par-1/products/servers/availability") {
        return json({
          servers: {
            "DEV1-S": { availability: "available" },
            "GP1-XS": { availability: "shortage" },
            "BASIC2-A2C-4G": { availability: "available" },
          },
        });
      }
      if (url.pathname === "/product-catalog/v2alpha1/public-catalog/products") {
        const zone = url.searchParams.get("zone");
        if (zone === "unknown-1") return json({ products: [], total_count: 0 });
        return json({
          products: [
            {
              sku: `/instance/server/dev1_s/${zone}`,
              status: "general_availability",
              unit_of_measure: { unit: "hour", size: 1 },
              price: { retail_price: { currency_code: "EUR", units: 0, nanos: 8_976_000 } },
              properties: { instance: { offer_id: "DEV1-S" } },
            },
            {
              sku: `/instance/server/gp1_xs/${zone}`,
              status: "general_availability",
              unit_of_measure: { unit: "hour", size: 1 },
              price: { retail_price: { currency_code: "EUR", units: 0, nanos: 92_820_000 } },
              properties: { instance: { offer_id: "GP1-XS" } },
            },
            // Retired offer with nullable price must not crash catalog parsing.
            {
              sku: `/instance/server/vc1s/${zone}`,
              status: "retired",
              unit_of_measure: { unit: "hour", size: 1 },
              price: { retail_price: null },
              properties: { instance: { offer_id: "VC1S" } },
            },
            {
              sku: `/instance/volume/l_ssd/${zone}`,
              status: "general_availability",
              unit_of_measure: { unit: "gigabyte", size: 1 },
              price: { retail_price: { currency_code: "EUR", units: 0, nanos: 49_000 } },
            },
            {
              sku: `/network/ipam/ipv4/${zone}`,
              status: "general_availability",
              unit_of_measure: { unit: "ip", size: 1 },
              price: { retail_price: { currency_code: "EUR", units: 0, nanos: 5_000_000 } },
            },
            {
              sku: `/instance/snapshot/l_ssd/${zone}`,
              status: "general_availability",
              unit_of_measure: { unit: "gigabyte", size: 1 },
              price: { retail_price: { currency_code: "EUR", units: 0, nanos: 49_000 } },
            },
          ],
          total_count: 6,
        });
      }
      throw new Error(`Unexpected call: ${url.pathname}${url.search}`);
    };

    const catalog = new ScalewayCatalog(
      new ScalewayClient({ fetch: fetchStub, sleep: async () => {} }),
      () => new Date("2026-11-29T12:00:00.000Z"),
    );

    const offers = await catalog.listOffers("fr-par-1");
    expect(offers.map((o) => o.id)).toEqual(["DEV1-S", "GP1-XS"]);
    // DEV1-S: €0.008976/hr compute + 20 GB * €0.000049/GB/hr l_ssd = €0.009956/hr (€7.27/mo at 730h).
    expect(offers[0]).toMatchObject({
      provider: "scaleway",
      id: "DEV1-S",
      vcpus: 2,
      memoryGb: 2,
      diskGb: 20,
      cpuType: "shared",
      location: "fr-par-1",
      hourly: { amount: 0.009956, currency: "EUR" },
      monthly: { amount: 7.27, currency: "EUR" },
      available: true,
      source: "live",
    });
    // GP1-XS: €0.09282/hr compute + 150 GB * €0.000049/GB/hr l_ssd = €0.10017/hr (€73.12/mo at 730h).
    // Shortage status in availability endpoint marks GP1-XS unavailable despite valid EUR price.
    expect(offers[1]).toMatchObject({
      id: "GP1-XS",
      cpuType: "dedicated",
      hourly: { amount: 0.10017, currency: "EUR" },
      monthly: { amount: 73.12, currency: "EUR" },
      available: false,
    });

    // Unsupported/unknown zones return [] consistently without quoting zones discovery cannot find.
    expect(await catalog.listOffers("unknown-1")).toEqual([]);
    expect(await catalog.listOffers("it-mil-1")).toEqual([]);
    expect(await catalog.listOffers("fr-par-3")).toEqual([]);

    const extras = await catalog.extras("fr-par-1");
    expect(extras.ipv4Hourly).toEqual({ amount: 0.005, currency: "EUR" });
    expect(extras.ipv4Monthly).toEqual({ amount: 3.65, currency: "EUR" });
    expect(extras.snapshotPerGbHour).toEqual({ amount: 0.000049, currency: "EUR" });
    expect(extras.snapshotPerGbMonth).toEqual({ amount: 0.0358, currency: "EUR" });
  });

  it("returns dated static EUR offers including provisioned l_ssd root disk across all supported zones", async () => {
    const catalog = new StaticScalewayCatalog();
    const par2Offers = await catalog.listOffers("fr-par-2");
    expect(par2Offers.length).toBeGreaterThanOrEqual(5);
    expect(par2Offers.every((o) => o.location === "fr-par-2" && o.source === "static")).toBe(true);
    const dev1s = par2Offers.find((o) => o.id === "DEV1-S");
    expect(dev1s).toMatchObject({
      diskGb: 20,
      hourly: { amount: 0.009956, currency: "EUR" },
      monthly: { amount: 7.27, currency: "EUR" },
    });
    expect(await catalog.listOffers("nonexistent")).toEqual([]);
    expect(await catalog.listOffers("it-mil-1")).toEqual([]);
  });
});
