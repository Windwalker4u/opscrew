import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { PlainUrlSchema, ProviderCatalogueSchema } from "./catalogue";
import { catalogueJsonSchema } from "./json-schema";

/** A catalogue with one provider of each kind. */
const credentials = {
  mode: "any",
  variables: [{ name: "EXAMPLE_TOKEN", label: "Example API token", secret: true }],
  createUrl: "https://example.com/tokens",
  steps: ["Create a token at https://example.com/tokens and set EXAMPLE_TOKEN."],
};
const entry = {
  name: "Example",
  consoleUrl: "https://example.com/",
  signupUrl: "https://example.com/signup",
  pricingUrl: "https://example.com/pricing",
  credentials,
  guideUrl: "https://docs.opscrew.dev/example/",
};
const asOf = "2026-11-11T00:00:00.000Z";
const capabilities = {
  resize: true,
  deleteProtection: true,
  providerBackups: true,
  snapshots: "per-gb",
  serverSnapshotsOutliveServer: true,
  removal: "delete",
  firewall: "cloud",
  livePrices: false,
};
const catalogue = {
  catalogueVersion: 2,
  opscrewVersion: "1.2.3",
  providers: [
    {
      kind: "cloud-server",
      id: "example",
      ...entry,
      currency: "EUR",
      billing: { model: "monthly", setupFee: false },
      locations: [{ id: "eu1", name: "Frankfurt", region: "eu-central" }],
      sizes: [{ id: "small", vcpu: 2, memoryMb: 4096, diskGb: 40, monthly: 5, locations: ["eu1"] }],
      priceSource: { kind: "static", asOf },
      capabilities,
    },
    { kind: "cloudflare", id: "cloudflare", ...entry },
    { kind: "registrar", id: "porkbun", ...entry },
  ],
  suggestions: {
    serverWithDatabase: [{ provider: "example", size: "small", location: "eu1" }],
    staticSite: {
      target: "cloudflare-workers",
      provider: "cloudflare",
      monthly: { amount: 0, currency: "USD" },
      priceSource: { kind: "static", asOf },
    },
  },
};

describe("ProviderCatalogueSchema", () => {
  it("accepts a catalogue with a provider of each kind", () => {
    expect(ProviderCatalogueSchema.parse(catalogue)).toEqual(catalogue);
  });

  it("refuses another version, a price read live and a registrar OpsCrew does not know", () => {
    expect(ProviderCatalogueSchema.safeParse({ ...catalogue, catalogueVersion: 1 }).success).toBe(
      false,
    );
    const [cloud, cloudflare] = catalogue.providers;
    const live = { ...cloud, priceSource: { kind: "live", asOf } };
    expect(ProviderCatalogueSchema.safeParse({ ...catalogue, providers: [live] }).success).toBe(
      false,
    );
    const unknown = { ...cloudflare, kind: "registrar", id: "linode" };
    expect(ProviderCatalogueSchema.safeParse({ ...catalogue, providers: [unknown] }).success).toBe(
      false,
    );
  });

  it("wants every cloud server provider's capabilities, each of a value tools can act on", () => {
    const [cloud] = catalogue.providers;
    const { capabilities: _capabilities, ...without } = cloud as typeof cloud & {
      capabilities: unknown;
    };
    for (const entry of [
      without,
      { ...cloud, capabilities: { ...capabilities, snapshots: "free" } },
      { ...cloud, capabilities: { ...capabilities, removal: "cancel" } },
      { ...cloud, capabilities: { ...capabilities, firewall: "none" } },
      { ...cloud, capabilities: { ...capabilities, livePrices: "OPSCREW_LIVE_PRICES" } },
      { ...cloud, capabilities: { ...capabilities, scaling: true } },
    ]) {
      const providers = [entry];
      expect(ProviderCatalogueSchema.safeParse({ ...catalogue, providers }).success).toBe(false);
    }
    const other = {
      ...capabilities,
      resize: false,
      snapshots: "included",
      removal: "cancel-at-term-end",
      firewall: "server",
      livePrices: true,
    };
    const providers = [{ ...cloud, capabilities: other }];
    expect(ProviderCatalogueSchema.safeParse({ ...catalogue, providers }).success).toBe(true);
  });

  it("wants a plain https sign-up page, never one with a referral or affiliate id", () => {
    expect(PlainUrlSchema.safeParse("https://example.com/signup").success).toBe(true);
    for (const url of [
      "http://example.com/signup",
      "https://example.com/signup?ref=abc",
      "https://example.com/signup?aff=1",
      "https://example.com/signup#ref=abc",
    ]) {
      expect(PlainUrlSchema.safeParse(url).success, url).toBe(false);
    }
  });

  it("wants every provider's plain https pricing page", () => {
    const { pricingUrl: _pricingUrl, ...without } = entry;
    for (const page of [
      without,
      { ...entry, pricingUrl: "http://example.com/pricing" },
      { ...entry, pricingUrl: "https://example.com/pricing?ref=abc" },
      { ...entry, pricingUrl: "https://example.com/pricing#ref=abc" },
    ]) {
      const providers = [{ kind: "cloudflare", id: "cloudflare", ...page }];
      expect(ProviderCatalogueSchema.safeParse({ ...catalogue, providers }).success).toBe(false);
    }
  });

  // The committed file is Biome-formatted (the generator runs `biome format`), so compare the
  // parsed content.
  it("schemas/provider-catalogue.schema.json matches the zod schema (regenerate with `pnpm --filter @opscrew/plan-schema gen:schemas`)", async () => {
    const committed = await readFile(
      new URL("../schemas/provider-catalogue.schema.json", import.meta.url),
      "utf8",
    );
    expect(JSON.parse(committed)).toEqual(catalogueJsonSchema());
  });
});
