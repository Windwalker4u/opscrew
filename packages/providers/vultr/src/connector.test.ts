import { Redactor } from "@opscrew/core";
import { describe, expect, it } from "vitest";
import { vultrConnector } from "./connector";

describe("vultrConnector", () => {
  it("reports unconfigured without VULTR_API_KEY and returns offline static catalog", async () => {
    const conn = vultrConnector({ env: {} });
    expect(conn.configured).toBe(false);
    expect(conn.servers).toBeUndefined();
    expect(conn.firewalls).toBeUndefined();
    const check = await conn.verifyCredentials();
    expect(check.ok).toBe(false);
    expect(check.message).toContain("VULTR_API_KEY");
    const offers = await conn.catalog().listOffers("fra");
    expect(offers.length).toBeGreaterThan(0);
    expect(offers[0]?.source).toBe("static");
  });

  it("verifies credentials via GET /v2/account, redacts the key, and omits email", async () => {
    const redactor = new Redactor();
    const key = "SYNTHETICVULTRKEY0000000000000000006";
    const conn = vultrConnector({
      env: { VULTR_API_KEY: key },
      redactor,
      fetch: async () =>
        new Response(
          JSON.stringify({
            account: {
              name: "Acme Ops",
              email: "private@acme.example",
              acls: ["provisioning", "subscriptions", "firewall"],
            },
          }),
          { status: 200 },
        ),
    });

    expect(conn.configured).toBe(true);
    expect(conn.servers).toBeDefined();
    expect(conn.firewalls).toBeDefined();
    const check = await conn.verifyCredentials();
    expect(check.ok).toBe(true);
    expect(check.identity).toBe("Acme Ops");
    expect(check.message).not.toContain("private@acme.example");
    expect(redactor.redact(`leak ${key}`)).not.toContain(key);
  });
});
