import { OpsCrewError } from "@opscrew/core";
import { describe, expect, it } from "vitest";
import { fakeManagedZone } from "../shared/__fixtures__/cloudflare-zone";
import { createTestPhaseDeps } from "../testing";
import { managedCloudflareZone } from "./managed-dns";

const plan = (domain: string) =>
  ({ dns: { provider: "cloudflare", domain, proxied: false } }) as const;

describe("managedCloudflareZone", () => {
  it("finds the domain's zone and gives the client that writes its records", async () => {
    const { managed, zone } = fakeManagedZone();
    const deps = await createTestPhaseDeps();
    const found = await managedCloudflareZone(deps, plan("shop.example.com") as never, {
      sharedCloudflare: managed.client as never,
    });
    expect(found).toMatchObject({ zoneId: zone.id, zoneName: "example.com" });
  });

  it("stops in plain words, before anything changes, without a Cloudflare token", async () => {
    const deps = await createTestPhaseDeps();
    const error = await managedCloudflareZone(deps, plan("shop.example.com") as never, {}).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(OpsCrewError);
    expect((error as OpsCrewError).message).toContain("Cloudflare");
    expect((error as OpsCrewError).message).toContain("Nothing was changed");
  });

  it("stops in plain words when the token sees no zone for the domain", async () => {
    const { managed } = fakeManagedZone();
    const deps = await createTestPhaseDeps();
    const error = await managedCloudflareZone(deps, plan("shop.example.org") as never, {
      sharedCloudflare: managed.client as never,
    }).catch((e: unknown) => e);
    expect((error as OpsCrewError).message).toContain(
      "Cloudflare: no zone for shop.example.org is visible to this token",
    );
  });

  it("needs no zone when the domain's DNS is elsewhere", async () => {
    const deps = await createTestPhaseDeps();
    expect(
      await managedCloudflareZone(
        deps,
        { dns: { provider: "none", domain: "shop.example.com" } } as never,
        {},
      ),
    ).toBeUndefined();
  });
});
