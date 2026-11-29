import { describe, expect, it } from "vitest";
import { LinodeCatalog, StaticLinodeCatalog } from "./catalog";
import { LinodeClient } from "./client";

describe("LinodeCatalog and StaticLinodeCatalog", () => {
  it("maps live /v4/linode/types including regional price overrides and skips GPU/highmem", async () => {
    const fetchStub: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          data: [
            {
              id: "g6-standard-1",
              label: "Linode 2GB",
              class: "standard",
              vcpus: 1,
              memory: 2048,
              disk: 51200,
              price: { hourly: 0.018, monthly: 12 },
              region_prices: [{ id: "br-gru", hourly: 0.025, monthly: 16.8 }],
            },
            {
              id: "g6-dedicated-2",
              label: "Dedicated 4GB",
              class: "dedicated",
              vcpus: 2,
              memory: 4096,
              disk: 81920,
              price: { hourly: 0.054, monthly: 36 },
            },
            {
              id: "g2-gpu-rtx4000a1-s",
              class: "gpu",
              vcpus: 4,
              memory: 16384,
              disk: 327680,
              price: { hourly: 0.52, monthly: 350 },
            },
          ],
          page: 1,
          pages: 1,
          results: 3,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );

    const catalog = new LinodeCatalog(
      new LinodeClient({ fetch: fetchStub, sleep: async () => {} }),
      () => new Date("2026-11-29T12:00:00.000Z"),
    );

    const fraOffers = await catalog.listOffers("eu-central");
    expect(fraOffers).toHaveLength(2);
    expect(fraOffers[0]).toMatchObject({
      provider: "linode",
      id: "g6-standard-1",
      vcpus: 1,
      memoryGb: 2,
      diskGb: 50,
      cpuType: "shared",
      location: "eu-central",
      monthly: { amount: 12, currency: "USD" },
      hourly: { amount: 0.018, currency: "USD" },
      source: "live",
    });
    expect(fraOffers[1]).toMatchObject({
      id: "g6-dedicated-2",
      cpuType: "dedicated",
      monthly: { amount: 36, currency: "USD" },
    });

    const gruOffers = await catalog.listOffers("br-gru");
    expect(gruOffers[0]?.monthly).toEqual({ amount: 16.8, currency: "USD" });

    const extras = await catalog.extras("eu-central");
    expect(extras.backupPercent).toBe(21);
    expect(extras.snapshotPerGbMonth).toEqual({ amount: 0.1, currency: "USD" });
  });

  it("returns dated static offers and extras when offline", async () => {
    const catalog = new StaticLinodeCatalog();
    const offers = await catalog.listOffers("se-sto");
    expect(offers.length).toBeGreaterThanOrEqual(5);
    expect(offers.every((o) => o.location === "se-sto" && o.source === "static")).toBe(true);
    expect(await catalog.listOffers("nonexistent")).toEqual([]);
  });
});
