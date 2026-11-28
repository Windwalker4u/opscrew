import type { FetchLike } from "@opscrew/contracts";
import { describe, expect, it } from "vitest";
import { VultrClient } from "./client";
import { vultrServerApi } from "./servers";

const INSTANCE_ID = "11111111-2222-4333-8444-555555555555";
const SNAP_ID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

describe("vultrServerApi", () => {
  it("finds app servers by tag, takes/polls snapshots, lists, restores, halts, and deletes snapshots", async () => {
    let snapPolls = 0;
    let powerState = "running";
    const calls: string[] = [];

    const fetchStub: FetchLike = async (input, init) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      calls.push(`${method} ${url.pathname}`);

      if (method === "GET" && url.pathname === "/v2/instances") {
        return json({
          instances: [
            {
              id: INSTANCE_ID,
              label: "shop",
              status: "active",
              power_status: powerState,
              tags: ["opscrew-app:shop", "managed-by:opscrew"],
            },
            {
              id: "99999999-2222-4333-8444-555555555555",
              label: "other",
              status: "active",
              power_status: "running",
              tags: ["opscrew-app:shop"],
            },
          ],
          meta: { links: { next: "" } },
        });
      }
      if (method === "POST" && url.pathname === "/v2/snapshots") {
        return json({
          snapshot: {
            id: SNAP_ID,
            date_created: "2026-11-28T10:00:00Z",
            description: `opscrew-shop:${INSTANCE_ID} before destroy`,
            status: "pending",
          },
        });
      }
      if (method === "GET" && url.pathname === `/v2/snapshots/${SNAP_ID}`) {
        snapPolls++;
        return json({
          snapshot: {
            id: SNAP_ID,
            date_created: "2026-11-28T10:00:00Z",
            description: `opscrew-shop:${INSTANCE_ID} before destroy`,
            compressed_size: 2 * 1024 ** 3,
            status: snapPolls >= 2 ? "complete" : "pending",
          },
        });
      }
      if (method === "GET" && url.pathname === "/v2/snapshots") {
        return json({
          snapshots: [
            {
              id: SNAP_ID,
              date_created: "2026-11-28T10:00:00Z",
              description: `opscrew-shop:${INSTANCE_ID} before destroy`,
              compressed_size: 2 * 1024 ** 3,
              status: "complete",
            },
          ],
          meta: { links: { next: "" } },
        });
      }
      if (method === "POST" && url.pathname === `/v2/instances/${INSTANCE_ID}/restore`) {
        return new Response("", { status: 202 });
      }
      if (method === "POST" && url.pathname === `/v2/instances/${INSTANCE_ID}/halt`) {
        powerState = "stopped";
        return new Response(null, { status: 204 });
      }
      if (method === "GET" && url.pathname === `/v2/instances/${INSTANCE_ID}`) {
        return json({
          instance: {
            id: INSTANCE_ID,
            label: "shop",
            status: "active",
            power_status: powerState,
            server_status: "ok",
          },
        });
      }
      if (method === "DELETE" && url.pathname === `/v2/snapshots/${SNAP_ID}`) {
        return new Response(null, { status: 204 });
      }
      throw new Error(`Unexpected call: ${method} ${url.pathname}`);
    };

    const api = vultrServerApi(
      new VultrClient({
        apiKey: "SYNTHETICVULTRKEY0000000000000000004",
        fetch: fetchStub,
        sleep: async () => {},
      }),
    );

    const servers = await api.findAppServers("shop");
    expect(servers).toEqual([{ id: INSTANCE_ID, name: "shop", status: "running" }]);

    const snap = await api.snapshotServer(INSTANCE_ID, {
      name: "opscrew-shop",
      description: "before destroy",
      labels: {},
    });
    expect(snap.snapshotId).toBe(SNAP_ID);
    expect(snapPolls).toBe(2);

    const listed = await api.listSnapshots(INSTANCE_ID);
    expect(listed).toEqual([{ id: SNAP_ID, createdAt: "2026-11-28T10:00:00Z", sizeGb: 2 }]);

    await api.rebuild(INSTANCE_ID, SNAP_ID);
    await api.powerOff(INSTANCE_ID);
    await api.deleteSnapshot(SNAP_ID);
    expect(calls).toContain(`POST /v2/instances/${INSTANCE_ID}/halt`);
    expect(calls).toContain(`DELETE /v2/snapshots/${SNAP_ID}`);
  });
});
