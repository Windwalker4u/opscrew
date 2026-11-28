import type { FetchLike } from "@opscrew/contracts";
import { describe, expect, it } from "vitest";
import { VultrClient } from "./client";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("VultrClient", () => {
  it("sends Bearer auth, paginates cursor results, and retries HTTP 503 with backoff", async () => {
    const urls: string[] = [];
    const authHeaders: (string | null)[] = [];
    let attempt = 0;
    const fetchStub: FetchLike = async (input, init) => {
      const url = String(input);
      urls.push(url);
      authHeaders.push(new Headers(init?.headers).get("Authorization"));
      attempt++;
      if (attempt === 1) return jsonResponse({ error: "Rate limit" }, 503);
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
    expect(urls).toHaveLength(3);
    expect(authHeaders.every((h) => h === "Bearer SYNTHETICVULTRKEY0000000000000000001")).toBe(
      true,
    );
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
