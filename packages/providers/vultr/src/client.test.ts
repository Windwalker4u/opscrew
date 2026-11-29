import type { FetchLike } from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import { describe, expect, it } from "vitest";
import { VultrClient } from "./client";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("VultrClient", () => {
  it("retries safe GET reads on transient network errors and HTTP 503 with backoff", async () => {
    const urls: string[] = [];
    const authHeaders: (string | null)[] = [];
    let attempt = 0;
    const fetchStub: FetchLike = async (input, init) => {
      const url = String(input);
      urls.push(url);
      authHeaders.push(new Headers(init?.headers).get("Authorization"));
      attempt++;
      if (attempt === 1) throw new Error("socket hang up");
      if (attempt === 2) return jsonResponse({ error: "Rate limit" }, 503);
      if (!url.includes("cursor=")) {
        return jsonResponse({
          plans: [
            {
              id: "vc2-1c-2gb",
              vcpu_count: 1,
              ram: 2048,
              disk: 55,
              monthly_cost: 10,
              hourly_cost: 0.015,
              locations: ["fra"],
            },
          ],
          meta: { links: { next: "page2" } },
        });
      }
      return jsonResponse({
        plans: [
          {
            id: "vc2-2c-4gb",
            vcpu_count: 2,
            ram: 4096,
            disk: 80,
            monthly_cost: 20,
            hourly_cost: 0.03,
            locations: ["ewr"],
          },
        ],
        meta: { links: { next: "" } },
      });
    };

    const client = new VultrClient({
      apiKey: "SYNTHETICVULTRKEY0000000000000000001",
      fetch: fetchStub,
      sleep: async () => {},
    });

    const plans = await client.listPlans();
    expect(plans.map((p) => p.id)).toEqual(["vc2-1c-2gb", "vc2-2c-4gb"]);
    expect(urls).toHaveLength(4);
    expect(authHeaders.every((h) => h === "Bearer SYNTHETICVULTRKEY0000000000000000001")).toBe(
      true,
    );
  });

  it("never retries mutating POST requests after a lost response or HTTP 5xx (unknown outcome)", async () => {
    let networkCalls = 0;
    const lostResponseClient = new VultrClient({
      apiKey: "SYNTHETICVULTRKEY0000000000000000007",
      fetch: async () => {
        networkCalls++;
        throw new Error("connection reset after write");
      },
      sleep: async () => {},
    });
    const netErr = await lostResponseClient
      .createSnapshot("11111111-2222-4333-8444-555555555555", "before-destroy")
      .catch((e: unknown) => e);
    expect(netErr).toBeInstanceOf(OpsCrewError);
    expect((netErr as OpsCrewError).code).toBe("PROVIDER_ERROR");
    expect((netErr as OpsCrewError).message).toContain("outcome on Vultr is unknown");
    expect(networkCalls).toBe(1);

    let serverErrorCalls = 0;
    const serverErrorClient = new VultrClient({
      apiKey: "SYNTHETICVULTRKEY0000000000000000008",
      fetch: async () => {
        serverErrorCalls++;
        return jsonResponse({ error: "Upstream gateway timeout" }, 504);
      },
      sleep: async () => {},
    });
    const httpErr = await serverErrorClient
      .createSnapshot("11111111-2222-4333-8444-555555555555", "before-destroy")
      .catch((e: unknown) => e);
    expect(httpErr).toBeInstanceOf(OpsCrewError);
    expect((httpErr as OpsCrewError).code).toBe("PROVIDER_ERROR");
    expect((httpErr as OpsCrewError).message).toContain("outcome on Vultr is unknown");
    expect(serverErrorCalls).toBe(1);
  });

  it("reports incomplete pagination on cursor cycles and nonterminal final allowed pages", async () => {
    // Cursor cycle: page 1 -> cursor "c1" -> page 2 -> cursor "c1" (repeated)
    const cycleClient = new VultrClient({
      apiKey: "SYNTHETICVULTRKEY0000000000000000009",
      fetch: async () =>
        jsonResponse({
          firewall_groups: [{ id: "g1", description: "fw-1", max_rule_count: 50 }],
          meta: { links: { next: "c1" } },
        }),
      sleep: async () => {},
    });
    await expect(cycleClient.listFirewallGroups()).rejects.toThrow(/repeated cursor/);

    // Nonterminal final allowed page: every page has a fresh next cursor beyond maxPages.
    let pageNum = 0;
    const truncatedClient = new VultrClient({
      apiKey: "SYNTHETICVULTRKEY0000000000000000010",
      maxPages: 3,
      fetch: async () => {
        pageNum++;
        return jsonResponse({
          firewall_groups: [
            { id: `g${pageNum}`, description: `fw-${pageNum}`, max_rule_count: 50 },
          ],
          meta: { links: { next: `cursor-${pageNum}` } },
        });
      },
      sleep: async () => {},
    });
    await expect(truncatedClient.listFirewallGroups()).rejects.toThrow(/incomplete inventory/);
    expect(pageNum).toBe(3);
  });

  it("maps HTTP 401 and 403 to CREDENTIALS_INVALID with Access Control guidance", async () => {
    const make = (status: number) =>
      new VultrClient({
        apiKey: "SYNTHETICVULTRKEY0000000000000000002",
        fetch: async () => jsonResponse({ error: "Invalid API token" }, status),
        sleep: async () => {},
      });

    await expect(make(401).getAccount()).rejects.toMatchObject({ code: "CREDENTIALS_INVALID" });
    await expect(make(403).getAccount()).rejects.toThrow(/IP address/);
  });
});
