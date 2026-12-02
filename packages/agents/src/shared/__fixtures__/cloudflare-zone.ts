import { CloudflareClient } from "@opscrew/connector-cloudflare";
import { fakeCloudflareAccounts } from "@opscrew/connector-cloudflare/testing";
import { fakeSecret } from "@opscrew/core/testing";
import type { ManagedDnsZone } from "../managed-dns";

/**
 * A fake Cloudflare with one account and the zone `zoneName`, the managed-cloud zone for it
 * (`managed`), its token, and the calls that changed something in it (`writes`).
 */
export function fakeManagedZone(zoneName = "example.com") {
  const token = fakeSecret("cloudflare-token", "managed-zone");
  const fake = fakeCloudflareAccounts({
    accounts: [{ name: "Main", token }],
    zones: [{ name: zoneName, account: "Main" }],
  });
  const zone = fake.zone(zoneName, "Main");
  const client = new CloudflareClient({ token, fetch: fake.fetch, sleep: async () => {} });
  const managed: ManagedDnsZone = { client, zoneId: zone.id, zoneName };
  const writes = () => fake.calls.filter((call) => call.method !== "GET");
  /** The zone's records as `<type> <name> <content>`, sorted. */
  const records = () =>
    zone.records
      .map((record) => `${record.type} ${record.name} ${record.content}${record.proxied ? " proxied" : ""}`)
      .sort();
  return { fake, zone, token, managed, writes, records };
}
