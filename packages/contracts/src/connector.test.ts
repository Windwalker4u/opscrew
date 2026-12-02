// The provider ids are built from the generated list of cloud server providers (ADR 0041 D5) and
// equal the unions kept by hand before it (T3715). tsc checks the type assertions.
import { describe, expect, expectTypeOf, it } from "vitest";
import { CLOUD_PROVIDER_IDS, type CloudProviderId, type ProviderId, type VpsProviderId } from ".";

type BuiltIn =
  | "hetzner"
  | "digitalocean"
  | "contabo"
  | "ovhcloud"
  | "kamatera"
  | "linode"
  | "vultr"
  | "scaleway";

describe("provider ids", () => {
  it("equal the unions kept by hand before the generated list", () => {
    expectTypeOf<CloudProviderId>().toEqualTypeOf<BuiltIn>();
    expectTypeOf<ProviderId>().toEqualTypeOf<
      BuiltIn | "cloudflare" | "github" | "own" | "portainer"
    >();
    expectTypeOf<VpsProviderId>().toEqualTypeOf<BuiltIn | "own">();
    expect(CLOUD_PROVIDER_IDS).toEqual([
      "hetzner",
      "digitalocean",
      "contabo",
      "ovhcloud",
      "kamatera",
      "linode",
      "vultr",
      "scaleway",
    ]);
  });
});
