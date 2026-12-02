import { describe, expect, it } from "vitest";
import declaration from "../declaration.json";
import { StaticContaboCatalog } from "./catalog";
import { definition } from "./definition";

describe("Contabo's declaration", () => {
  it("declares its order, image, prefixes, redaction and agent policy", () => {
    expect(declaration).toEqual({
      contractVersion: 1,
      id: "contabo",
      order: 30,
      defaultImage: "d64d5c6c-9dda-4e38-8174-0ee282474d8a",
      credentials: { envPrefixes: ["CNTB", "CONTABO"], redaction: [] },
      agentPolicy: { commands: ["cntb"], configDirs: [] },
    });
  });

  it("is what the definition is built from", () => {
    expect(definition.id).toBe(declaration.id);
    expect(definition.offering.defaultImage).toBe(declaration.defaultImage);
    expect(definition.credentials.envPrefixes).toEqual(declaration.credentials.envPrefixes);
  });

  it("samples a server type its static price list offers in its location", async () => {
    const samples = definition.samples;
    const offers = await new StaticContaboCatalog().listOffers(samples?.location);
    expect(offers.find((offer) => offer.id === samples?.serverType)).toMatchObject({
      // To the cent, as plans show it.
      monthly: { amount: expect.closeTo(samples?.monthly ?? Number.NaN, 2) },
      // Not samples.pricesIncludeVat: the shared fakes say Contabo's prices include VAT, the
      // catalogue says they don't (the lead decides between them).
    });
  });
});
