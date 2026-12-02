import { TOKEN_PATTERNS } from "@opscrew/core";
import { describe, expect, it } from "vitest";
import declaration from "../declaration.json";
import { StaticDigitalOceanCatalog } from "./catalog";
import { definition } from "./definition";

/** `template` with each `{{hex:N}}` and `{{alnum:N}}` filled with N letters. */
const fill = (template: string) =>
  template.replace(/\{\{(?:hex|alnum):(\d+)\}\}/g, (_, n: string) => "a".repeat(Number(n)));

describe("DigitalOcean's declaration", () => {
  it("declares its order, image, prefixes, redaction and agent policy", () => {
    const core = TOKEN_PATTERNS["digitalocean-token"];
    expect(declaration).toEqual({
      contractVersion: 1,
      id: "digitalocean",
      order: 20,
      defaultImage: "ubuntu-24-04-x64",
      credentials: {
        envPrefixes: ["DIGITALOCEAN"],
        redaction: [
          {
            id: "digitalocean-token",
            pattern: { source: core.source, flags: core.flags },
            sample: "dop_v1_{{hex:64}}",
          },
        ],
      },
      agentPolicy: { commands: ["doctl"], configDirs: ["doctl"] },
    });
  });

  it("is what the definition is built from", () => {
    expect(definition.id).toBe(declaration.id);
    expect(definition.offering.defaultImage).toBe(declaration.defaultImage);
    expect(definition.credentials.envPrefixes).toEqual(declaration.credentials.envPrefixes);
    const [declared] = declaration.credentials.redaction;
    const [rule] = definition.credentials.tokenRules;
    expect(rule).toMatchObject({ id: declared?.id, sample: declared?.sample });
    expect(rule?.pattern.source).toBe(declared?.pattern.source);
    expect(rule?.pattern.flags).toBe(declared?.pattern.flags);
  });

  it("gives every token rule a sample its pattern matches once filled", () => {
    for (const { id, pattern, sample } of definition.credentials.tokenRules) {
      expect([...fill(sample ?? "").matchAll(pattern)], id).toHaveLength(1);
    }
  });

  it("samples a server type its static price list offers in its location", async () => {
    const samples = definition.samples;
    const offers = await new StaticDigitalOceanCatalog().listOffers(samples?.location);
    expect(offers.find((offer) => offer.id === samples?.serverType)).toMatchObject({
      // Not samples.monthly: the shared fakes price it at 15.6, not the list's 12, and the
      // snapshots show it (the lead decides between them).
      pricesIncludeVat: samples?.pricesIncludeVat,
    });
  });
});
