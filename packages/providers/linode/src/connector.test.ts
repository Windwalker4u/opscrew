import { describe, expect, it } from "vitest";
import { linodeConnector } from "./connector";

describe("linodeConnector", () => {
  it("reports missing LINODE_TOKEN cleanly while keeping live public catalog available", async () => {
    const connector = linodeConnector({ env: {} });
    expect(connector.id).toBe("linode");
    expect(connector.servers).toBeUndefined();
    const check = await connector.verifyCredentials();
    expect(check.ok).toBe(false);
    expect(check.message).toContain("LINODE_TOKEN");
  });

  it("verifies profile, instances, and firewalls access when LINODE_TOKEN is set", async () => {
    const paths: string[] = [];
    const fetchStub: typeof fetch = async (input) => {
      const url = new URL(String(input));
      paths.push(url.pathname);
      if (url.pathname === "/v4/profile") {
        return new Response(JSON.stringify({ username: "ops-user", email: "ops@example.com" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ data: [], page: 1, pages: 1, results: 0 }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };

    const connector = linodeConnector({
      env: { LINODE_TOKEN: "synthetic-linode-connector-token" },
      fetch: fetchStub,
    });
    expect(connector.servers).toBeDefined();
    const check = await connector.verifyCredentials();
    expect(check).toEqual({
      ok: true,
      identity: "ops-user",
      message: "Authenticated with Akamai Cloud (Linode) as ops-user.",
    });
    expect(paths).toEqual(["/v4/profile", "/v4/linode/instances", "/v4/firewalls"]);
  });
});
