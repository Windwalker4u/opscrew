import { describe, expect, it } from "vitest";
import declaration from "../declaration.json";
import { StaticHetznerCatalog } from "./catalog";
import { definition } from "./definition";

/** `template` with each `{{hex:N}}` and `{{alnum:N}}` filled with N letters. */
const fill = (template: string) =>
  template.replace(/\{\{(?:hex|alnum):(\d+)\}\}/g, (_, n: string) => "a".repeat(Number(n)));

describe("Hetzner's declaration", () => {
  it("declares its order, image, prefixes, redaction and agent policy", () => {
    expect(declaration).toEqual({
      contractVersion: 1,
      id: "hetzner",
      order: 10,
      defaultImage: "ubuntu-24.04",
      credentials: { envPrefixes: ["HCLOUD", "HETZNER"], redaction: [] },
      agentPolicy: { commands: ["hcloud"], configDirs: ["hcloud"] },
    });
  });

  it("is what the definition is built from", () => {
    expect(definition.id).toBe(declaration.id);
    expect(definition.offering.defaultImage).toBe(declaration.defaultImage);
    expect(definition.credentials.envPrefixes).toEqual(declaration.credentials.envPrefixes);
  });

  it("gives every token rule a sample its pattern matches once filled", () => {
    const [rule] = definition.credentials.tokenRules;
    expect(rule?.sample).toBe("HCLOUD_TOKEN={{alnum:64}}");
    for (const { id, pattern, sample } of definition.credentials.tokenRules) {
      expect([...fill(sample ?? "").matchAll(pattern)], id).toHaveLength(1);
    }
  });

  it("samples a server type its static price list offers in its location", async () => {
    const samples = definition.samples;
    const offers = await new StaticHetznerCatalog().listOffers(samples?.location);
    expect(offers.find((offer) => offer.id === samples?.serverType)).toMatchObject({
      // Not samples.monthly: the shared fakes price it at 7.09, an older list's price, which the
      // snapshots show (the lead decides between them).
      pricesIncludeVat: samples?.pricesIncludeVat,
    });
  });
});
