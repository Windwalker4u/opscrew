import { OpsCrewError } from "@opscrew/core";
import { fakeToken } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import { ScalewayCatalog } from "./catalog";
import { ScalewayClient } from "./client";
import { scalewayServerApi } from "./servers";
import { SUPPORTED_ZONES } from "./static-prices";

const TEST_CREDS = {
  accessKey: fakeToken("SCW{{upper:17}}", "servers"),
  secretKey: fakeToken("{{hex:8}}-{{hex:4}}-4{{hex:3}}-8{{hex:3}}-{{hex:12}}", "servers-secret"),
  projectId: fakeToken("{{hex:8}}-{{hex:4}}-4{{hex:3}}-8{{hex:3}}-{{hex:12}}", "servers-project"),
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("scalewayServerApi", () => {
  it("finds app servers across zones, snapshots local SSD, lists, restores by volume swap, controls power, and deletes snapshots", async () => {
    const calls: string[] = [];
    let snapPolls = 0;
    let serverState = "running";
    let attachedRootId = "vol-old";

    const fetchStub: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      calls.push(`${method} ${url.pathname}`);

      if (method === "GET" && url.pathname === "/instance/v1/zones/fr-par-1/servers") {
        return json({
          servers: [
            {
              id: "srv-1",
              name: "shop",
              state: serverState,
              zone: "fr-par-1",
              tags: ["opscrew-app:shop"],
            },
            {
              id: "srv-other",
              name: "other",
              state: "running",
              zone: "fr-par-1",
              tags: ["opscrew-app:other"],
            },
          ],
          total_count: 2,
        });
      }
      if (method === "GET" && url.pathname === "/instance/v1/zones/nl-ams-1/servers") {
        return json({ servers: [], total_count: 0 });
      }
      if (method === "GET" && url.pathname === "/instance/v1/zones/fr-par-1/servers/srv-1") {
        return json({
          server: {
            id: "srv-1",
            name: "shop",
            state: serverState,
            zone: "fr-par-1",
            volumes: {
              "0": {
                id: attachedRootId,
                volume_type: "l_ssd",
                size: 20_000_000_000,
                state: "available",
              },
            },
          },
        });
      }
      if (method === "POST" && url.pathname === "/instance/v1/zones/fr-par-1/snapshots") {
        const body = JSON.parse(String(init?.body)) as { volume_id: string; tags: string[] };
        expect(body.volume_id).toBe("vol-old");
        expect(body.tags).toContain("opscrew-server:fr-par-1/srv-1");
        return json({
          snapshot: {
            id: "snap-1",
            name: "opscrew-shop",
            state: "snapshotting",
            size: 20_000_000_000,
            creation_date: "2026-11-29T10:00:00Z",
            tags: body.tags,
          },
        });
      }
      if (method === "GET" && url.pathname === "/instance/v1/zones/fr-par-1/snapshots/snap-1") {
        snapPolls += 1;
        return json({
          snapshot: {
            id: "snap-1",
            name: "opscrew-shop",
            state: snapPolls >= 2 ? "available" : "snapshotting",
            size: 20_000_000_000,
            creation_date: "2026-11-29T10:00:00Z",
            tags: ["managed-by:opscrew", "opscrew-server:fr-par-1/srv-1"],
          },
        });
      }
      if (method === "GET" && url.pathname === "/instance/v1/zones/fr-par-1/snapshots") {
        return json({
          snapshots: [
            {
              id: "snap-1",
              name: "opscrew-shop",
              state: "available",
              size: 20_000_000_000,
              creation_date: "2026-11-29T10:00:00Z",
              tags: ["managed-by:opscrew", "opscrew-server:fr-par-1/srv-1"],
            },
          ],
          total_count: 1,
        });
      }
      if (
        method === "POST" &&
        url.pathname === "/instance/v1/zones/fr-par-1/servers/srv-1/action"
      ) {
        const body = JSON.parse(String(init?.body)) as { action: string };
        if (body.action === "poweroff") serverState = "stopped";
        if (body.action === "poweron") serverState = "running";
        return json({ task: { id: "t1" } });
      }
      if (method === "POST" && url.pathname === "/instance/v1/zones/fr-par-1/volumes") {
        const body = JSON.parse(String(init?.body)) as { base_snapshot: string };
        expect(body.base_snapshot).toBe("snap-1");
        return json({
          volume: { id: "vol-new", volume_type: "l_ssd", size: 20_000_000_000, state: "available" },
        });
      }
      if (method === "GET" && url.pathname === "/instance/v1/zones/fr-par-1/volumes/vol-new") {
        return json({
          volume: { id: "vol-new", volume_type: "l_ssd", size: 20_000_000_000, state: "available" },
        });
      }
      if (method === "PATCH" && url.pathname === "/instance/v1/zones/fr-par-1/servers/srv-1") {
        attachedRootId = "vol-new";
        return json({ server: { id: "srv-1", name: "shop", state: serverState } });
      }
      if (method === "DELETE" && url.pathname === "/instance/v1/zones/fr-par-1/volumes/vol-old") {
        return new Response(null, { status: 204 });
      }
      if (method === "DELETE" && url.pathname === "/instance/v1/zones/fr-par-1/snapshots/snap-1") {
        return new Response(null, { status: 204 });
      }
      throw new Error(`Unexpected call: ${method} ${url.pathname}`);
    };

    const api = scalewayServerApi(
      new ScalewayClient({ credentials: TEST_CREDS, fetch: fetchStub, sleep: async () => {} }),
      { sleep: async () => {}, zones: ["fr-par-1", "nl-ams-1"] },
    );

    expect(await api.findAppServers("shop")).toEqual([
      { id: "fr-par-1/srv-1", name: "shop", status: "running" },
    ]);

    const snap = await api.snapshotServer("fr-par-1/srv-1", {
      name: "opscrew-shop",
      description: "before destroy",
      labels: {},
    });
    expect(snap).toEqual({ snapshotId: "fr-par-1/snap-1" });
    expect(snapPolls).toBe(2);

    expect(await api.listSnapshots("fr-par-1/srv-1")).toEqual([
      { id: "fr-par-1/snap-1", createdAt: "2026-11-29T10:00:00Z", sizeGb: 20 },
    ]);

    await api.rebuild("fr-par-1/srv-1", "fr-par-1/snap-1");
    expect(attachedRootId).toBe("vol-new");
    expect(calls).toContain("DELETE /instance/v1/zones/fr-par-1/volumes/vol-old");
    // Replacement volume is prepared and waited on BEFORE stopping the live server.
    const createVolAt = calls.indexOf("POST /instance/v1/zones/fr-par-1/volumes");
    const waitVolAt = calls.indexOf("GET /instance/v1/zones/fr-par-1/volumes/vol-new");
    const firstActionAt = calls.indexOf("POST /instance/v1/zones/fr-par-1/servers/srv-1/action");
    expect(createVolAt).toBeGreaterThan(-1);
    expect(waitVolAt).toBeGreaterThan(createVolAt);
    expect(firstActionAt).toBeGreaterThan(waitVolAt);

    await api.powerOff("fr-par-1/srv-1");
    await api.powerOn("fr-par-1/srv-1");
    await api.deleteSnapshot("fr-par-1/snap-1");
    expect(calls).toContain("DELETE /instance/v1/zones/fr-par-1/snapshots/snap-1");
  });

  it("refuses to snapshot or rebuild a multi-volume instance without making any mutations", async () => {
    const mutations: string[] = [];
    let extraVolumeAttached = true;

    const fetchStub: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      if (method !== "GET") mutations.push(`${method} ${url.pathname}`);

      if (url.pathname === "/instance/v1/zones/fr-par-1/servers/srv-1") {
        return json({
          server: {
            id: "srv-1",
            name: "shop",
            state: "running",
            volumes: {
              "0": {
                id: "vol-root",
                volume_type: "l_ssd",
                size: 20_000_000_000,
                state: "available",
              },
              ...(extraVolumeAttached
                ? {
                    "1": {
                      id: "vol-data",
                      volume_type: "l_ssd",
                      size: 80_000_000_000,
                      state: "available",
                    },
                  }
                : {}),
            },
          },
        });
      }
      if (url.pathname === "/instance/v1/zones/fr-par-1/snapshots/snap-1") {
        return json({
          snapshot: { id: "snap-1", name: "opscrew-shop", state: "available" },
        });
      }
      throw new Error(`Unexpected call: ${method} ${url.pathname}`);
    };

    const api = scalewayServerApi(
      new ScalewayClient({ credentials: TEST_CREDS, fetch: fetchStub, sleep: async () => {} }),
      { sleep: async () => {} },
    );

    const snapErr = await api
      .snapshotServer("fr-par-1/srv-1", { name: "opscrew-shop", description: "test", labels: {} })
      .catch((e: unknown) => e);
    expect(snapErr).toBeInstanceOf(OpsCrewError);
    expect((snapErr as OpsCrewError).message).toContain("2 attached volumes");

    const rebuildErr = await api
      .rebuild("fr-par-1/srv-1", "fr-par-1/snap-1")
      .catch((e: unknown) => e);
    expect(rebuildErr).toBeInstanceOf(OpsCrewError);
    expect((rebuildErr as OpsCrewError).message).toContain("refusing to rebuild");
    expect(mutations).toEqual([]);

    extraVolumeAttached = false;
    const crossZoneErr = await api
      .rebuild("fr-par-1/srv-1", "nl-ams-1/snap-1")
      .catch((e: unknown) => e);
    expect(crossZoneErr).toBeInstanceOf(OpsCrewError);
    expect((crossZoneErr as OpsCrewError).code).toBe("INVALID_INPUT");
    expect(mutations).toEqual([]);
  });

  it.each(["starting", "stopping"])(
    "refuses to rebuild while instance is in transitional state %s without mutating anything",
    async (transitionalState) => {
      const mutations: string[] = [];
      const fetchStub: typeof fetch = async (input, init) => {
        const url = new URL(String(input));
        const method = init?.method ?? "GET";
        if (method !== "GET") mutations.push(`${method} ${url.pathname}`);
        if (url.pathname === "/instance/v1/zones/fr-par-1/servers/srv-1") {
          return json({
            server: {
              id: "srv-1",
              name: "shop",
              state: transitionalState,
              volumes: {
                "0": {
                  id: "vol-root",
                  volume_type: "l_ssd",
                  size: 20_000_000_000,
                  state: "available",
                },
              },
            },
          });
        }
        if (url.pathname === "/instance/v1/zones/fr-par-1/snapshots/snap-1") {
          return json({
            snapshot: { id: "snap-1", name: "opscrew-shop", state: "available" },
          });
        }
        throw new Error(`Unexpected call: ${method} ${url.pathname}`);
      };

      const api = scalewayServerApi(
        new ScalewayClient({ credentials: TEST_CREDS, fetch: fetchStub, sleep: async () => {} }),
        { sleep: async () => {} },
      );

      const err = await api.rebuild("fr-par-1/srv-1", "fr-par-1/snap-1").catch((e: unknown) => e);
      expect(err).toBeInstanceOf(OpsCrewError);
      expect((err as OpsCrewError).message).toContain(`state "${transitionalState}"`);
      expect((err as OpsCrewError).hint).toContain("wait for it to finish starting or stopping");
      expect((err as OpsCrewError).hint).toContain('"stopped in place" or "locked"');
      expect((err as OpsCrewError).hint).toContain("retry");
      expect(mutations).toEqual([]);
    },
  );

  it("leaves the live server running when replacement volume allocation is rejected", async () => {
    const actions: string[] = [];
    const fetchStub: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      if (method === "GET" && url.pathname === "/instance/v1/zones/fr-par-1/servers/srv-1") {
        return json({
          server: {
            id: "srv-1",
            name: "shop",
            state: "running",
            volumes: {
              "0": {
                id: "vol-old",
                volume_type: "l_ssd",
                size: 20_000_000_000,
                state: "available",
              },
            },
          },
        });
      }
      if (method === "GET" && url.pathname === "/instance/v1/zones/fr-par-1/snapshots/snap-1") {
        return json({ snapshot: { id: "snap-1", name: "snap", state: "available" } });
      }
      if (method === "POST" && url.pathname === "/instance/v1/zones/fr-par-1/volumes") {
        return json({ message: "quota exceeded for local storage", type: "quotas_exceeded" }, 403);
      }
      if (method === "POST" && url.pathname.endsWith("/action")) {
        actions.push((JSON.parse(String(init?.body)) as { action: string }).action);
        return json({ task: { id: "t" } });
      }
      throw new Error(`Unexpected call: ${method} ${url.pathname}`);
    };

    const api = scalewayServerApi(
      new ScalewayClient({ credentials: TEST_CREDS, fetch: fetchStub, sleep: async () => {} }),
      { sleep: async () => {} },
    );

    const err = await api.rebuild("fr-par-1/srv-1", "fr-par-1/snap-1").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(OpsCrewError);
    expect((err as OpsCrewError).message).toContain("quota exceeded");
    expect(actions).toEqual([]);
  });

  it("aborts without swapping, removes unused replacement, and powers back on if layout changes after stop", async () => {
    let serverState = "running";
    let patched = false;
    const deletedVolumes: string[] = [];
    const actions: string[] = [];

    const fetchStub: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      if (method === "GET" && url.pathname === "/instance/v1/zones/fr-par-1/servers/srv-1") {
        return json({
          server: {
            id: "srv-1",
            name: "shop",
            state: serverState,
            volumes: {
              "0": {
                id: "vol-old",
                volume_type: "l_ssd",
                size: 20_000_000_000,
                state: "available",
              },
              // Extra volume appears once stopped before the volume map is overwritten.
              ...(serverState === "stopped"
                ? {
                    "1": {
                      id: "vol-extra",
                      volume_type: "l_ssd",
                      size: 50_000_000_000,
                      state: "available",
                    },
                  }
                : {}),
            },
          },
        });
      }
      if (method === "GET" && url.pathname === "/instance/v1/zones/fr-par-1/snapshots/snap-1") {
        return json({ snapshot: { id: "snap-1", name: "snap", state: "available" } });
      }
      if (method === "POST" && url.pathname === "/instance/v1/zones/fr-par-1/volumes") {
        return json({
          volume: { id: "vol-new", volume_type: "l_ssd", size: 20_000_000_000, state: "available" },
        });
      }
      if (method === "GET" && url.pathname === "/instance/v1/zones/fr-par-1/volumes/vol-new") {
        return json({
          volume: { id: "vol-new", volume_type: "l_ssd", size: 20_000_000_000, state: "available" },
        });
      }
      if (
        method === "POST" &&
        url.pathname === "/instance/v1/zones/fr-par-1/servers/srv-1/action"
      ) {
        const action = (JSON.parse(String(init?.body)) as { action: string }).action;
        actions.push(action);
        if (action === "poweroff") serverState = "stopped";
        if (action === "poweron") serverState = "running";
        return json({ task: { id: "t" } });
      }
      if (method === "PATCH" && url.pathname === "/instance/v1/zones/fr-par-1/servers/srv-1") {
        patched = true;
        return json({ server: { id: "srv-1", name: "shop", state: serverState } });
      }
      if (method === "DELETE" && url.pathname.startsWith("/instance/v1/zones/fr-par-1/volumes/")) {
        deletedVolumes.push(url.pathname.split("/").pop() as string);
        return new Response(null, { status: 204 });
      }
      throw new Error(`Unexpected call: ${method} ${url.pathname}`);
    };

    const api = scalewayServerApi(
      new ScalewayClient({ credentials: TEST_CREDS, fetch: fetchStub, sleep: async () => {} }),
      { sleep: async () => {} },
    );

    const err = await api.rebuild("fr-par-1/srv-1", "fr-par-1/snap-1").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(OpsCrewError);
    expect((err as OpsCrewError).message).toContain("layout changed after stopping");
    expect((err as OpsCrewError).message).toContain("Powered fr-par-1/srv-1 back on");
    expect(patched).toBe(false);
    expect(deletedVolumes).toEqual(["vol-new"]);
    expect(actions).toEqual(["poweroff", "poweron"]);
    expect(serverState).toBe("running");
  });

  it("reconciles lost poweroff replies by restarting the original server once settled, and keeps manual guidance when state is unconfirmed", async () => {
    const runPoweroffScenario = async (
      mode: "stopped-immediately" | "stopping-then-stopped" | "stuck-stopping" | "inspect-fails",
    ) => {
      let serverState = "running";
      let getCountAfterPoweroff = 0;
      let poweroffSeen = false;
      const deletedVolumes: string[] = [];
      const actions: string[] = [];
      let clockMs = 0;

      const fetchStub: typeof fetch = async (input, init) => {
        const url = new URL(String(input));
        const method = init?.method ?? "GET";
        if (method === "GET" && url.pathname === "/instance/v1/zones/fr-par-1/servers/srv-1") {
          if (poweroffSeen) {
            getCountAfterPoweroff += 1;
            if (mode === "inspect-fails") {
              throw new TypeError("socket closed reading server");
            }
            if (mode === "stopping-then-stopped" && getCountAfterPoweroff === 1) {
              serverState = "stopping";
            } else if (mode === "stopping-then-stopped" && getCountAfterPoweroff === 2) {
              serverState = "stopped";
            } else if (mode === "stuck-stopping") {
              serverState = "stopping";
            }
          }
          return json({
            server: {
              id: "srv-1",
              name: "shop",
              state: serverState,
              volumes: {
                "0": {
                  id: "vol-old",
                  volume_type: "l_ssd",
                  size: 20_000_000_000,
                  state: "available",
                },
              },
            },
          });
        }
        if (method === "GET" && url.pathname === "/instance/v1/zones/fr-par-1/snapshots/snap-1") {
          return json({ snapshot: { id: "snap-1", name: "snap", state: "available" } });
        }
        if (method === "POST" && url.pathname === "/instance/v1/zones/fr-par-1/volumes") {
          return json({
            volume: {
              id: "vol-new",
              volume_type: "l_ssd",
              size: 20_000_000_000,
              state: "available",
            },
          });
        }
        if (method === "GET" && url.pathname === "/instance/v1/zones/fr-par-1/volumes/vol-new") {
          return json({
            volume: {
              id: "vol-new",
              volume_type: "l_ssd",
              size: 20_000_000_000,
              state: "available",
            },
          });
        }
        if (
          method === "POST" &&
          url.pathname === "/instance/v1/zones/fr-par-1/servers/srv-1/action"
        ) {
          const action = (JSON.parse(String(init?.body)) as { action: string }).action;
          actions.push(action);
          if (action === "poweroff") {
            poweroffSeen = true;
            if (mode === "stopped-immediately") serverState = "stopped";
            throw new TypeError("connection reset after poweroff accepted");
          }
          if (action === "poweron") {
            serverState = "running";
            return json({ task: { id: "t-on" } });
          }
        }
        if (
          method === "DELETE" &&
          url.pathname.startsWith("/instance/v1/zones/fr-par-1/volumes/")
        ) {
          deletedVolumes.push(url.pathname.split("/").pop() as string);
          return new Response(null, { status: 204 });
        }
        throw new Error(`Unexpected call: ${method} ${url.pathname}`);
      };

      const api = scalewayServerApi(
        new ScalewayClient({
          credentials: TEST_CREDS,
          fetch: fetchStub,
          sleep: async () => {},
          maxRetries: 0,
        }),
        {
          now: () => clockMs,
          sleep: async (ms) => {
            clockMs += ms;
          },
        },
      );

      const err = await api.rebuild("fr-par-1/srv-1", "fr-par-1/snap-1").catch((e: unknown) => e);
      return { err: err as OpsCrewError, deletedVolumes, actions, serverState };
    };

    const immediate = await runPoweroffScenario("stopped-immediately");
    expect(immediate.err).toBeInstanceOf(OpsCrewError);
    expect(immediate.err.message).toContain(
      "Powered fr-par-1/srv-1 back on and confirmed it is running with fr-par-1/vol-old",
    );
    expect(immediate.deletedVolumes).toEqual(["vol-new"]);
    expect(immediate.actions).toEqual(["poweroff", "poweron"]);
    expect(immediate.serverState).toBe("running");

    const transitional = await runPoweroffScenario("stopping-then-stopped");
    expect(transitional.err).toBeInstanceOf(OpsCrewError);
    expect(transitional.err.message).toContain(
      "Powered fr-par-1/srv-1 back on and confirmed it is running with fr-par-1/vol-old",
    );
    expect(transitional.deletedVolumes).toEqual(["vol-new"]);
    expect(transitional.actions).toEqual(["poweroff", "poweron"]);
    expect(transitional.serverState).toBe("running");

    const stuck = await runPoweroffScenario("stuck-stopping");
    expect(stuck.err).toBeInstanceOf(OpsCrewError);
    expect(stuck.err.message).toContain('Current instance state is "stopping"');
    expect(stuck.err.hint).toContain("Scaleway Console");
    expect(stuck.deletedVolumes).toEqual(["vol-new"]);
    expect(stuck.actions).toEqual(["poweroff"]);

    const unreadable = await runPoweroffScenario("inspect-fails");
    expect(unreadable.err).toBeInstanceOf(OpsCrewError);
    expect(unreadable.err.message).toContain("Could not re-read instance state");
    expect(unreadable.err.hint).toContain("Scaleway Console");
    expect(unreadable.deletedVolumes).toEqual(["vol-new"]);
    expect(unreadable.actions).toEqual(["poweroff"]);
  });

  it("reconciles confirmed replacement boots on lost PATCH/poweron or failed old-root cleanup, and throws when ownership or boot is unconfirmed", async () => {
    const runScenario = async (
      mode:
        | "patch-unapplied"
        | "patch-applied-reconciled"
        | "patch-applied-boot-fails"
        | "patch-inspect-fails"
        | "poweron-lost-confirmed-running"
        | "poweron-lost-still-stopped"
        | "delete-old-root-fails",
    ) => {
      let serverState = "running";
      let attachedRootId = "vol-old";
      let patchSeen = false;
      let poweronSeen = false;
      let getCountAfterPoweron = 0;
      const deletedVolumes: string[] = [];
      const actions: string[] = [];
      let clockMs = 0;

      const fetchStub: typeof fetch = async (input, init) => {
        const url = new URL(String(input));
        const method = init?.method ?? "GET";
        if (method === "GET" && url.pathname === "/instance/v1/zones/fr-par-1/servers/srv-1") {
          if (mode === "patch-inspect-fails" && patchSeen) {
            throw new TypeError("socket closed during inspection");
          }
          if (mode === "poweron-lost-confirmed-running" && poweronSeen) {
            getCountAfterPoweron += 1;
            serverState = getCountAfterPoweron === 1 ? "starting" : "running";
          }
          return json({
            server: {
              id: "srv-1",
              name: "shop",
              state: serverState,
              volumes: {
                "0": {
                  id: attachedRootId,
                  volume_type: "l_ssd",
                  size: 20_000_000_000,
                  state: "available",
                },
              },
            },
          });
        }
        if (method === "GET" && url.pathname === "/instance/v1/zones/fr-par-1/snapshots/snap-1") {
          return json({ snapshot: { id: "snap-1", name: "snap", state: "available" } });
        }
        if (method === "POST" && url.pathname === "/instance/v1/zones/fr-par-1/volumes") {
          return json({
            volume: {
              id: "vol-new",
              volume_type: "l_ssd",
              size: 20_000_000_000,
              state: "available",
            },
          });
        }
        if (method === "GET" && url.pathname === "/instance/v1/zones/fr-par-1/volumes/vol-new") {
          return json({
            volume: {
              id: "vol-new",
              volume_type: "l_ssd",
              size: 20_000_000_000,
              state: "available",
            },
          });
        }
        if (
          method === "POST" &&
          url.pathname === "/instance/v1/zones/fr-par-1/servers/srv-1/action"
        ) {
          const action = (JSON.parse(String(init?.body)) as { action: string }).action;
          actions.push(action);
          if (action === "poweroff") {
            serverState = "stopped";
            return json({ task: { id: "t-off" } });
          }
          if (action === "poweron") {
            poweronSeen = true;
            if (
              mode === "poweron-lost-still-stopped" ||
              mode === "poweron-lost-confirmed-running" ||
              mode === "patch-applied-boot-fails"
            ) {
              throw new TypeError("connection reset after poweron");
            }
            serverState = "running";
            return json({ task: { id: "t-on" } });
          }
        }
        if (method === "PATCH" && url.pathname === "/instance/v1/zones/fr-par-1/servers/srv-1") {
          patchSeen = true;
          if (mode === "patch-unapplied") {
            throw new TypeError("connection reset before swap applied");
          }
          if (mode === "patch-applied-reconciled" || mode === "patch-applied-boot-fails") {
            attachedRootId = "vol-new";
            throw new TypeError("connection reset after swap applied");
          }
          if (mode === "patch-inspect-fails") {
            throw new TypeError("connection reset during swap");
          }
          attachedRootId = "vol-new";
          return json({ server: { id: "srv-1", name: "shop", state: serverState } });
        }
        if (
          method === "DELETE" &&
          url.pathname.startsWith("/instance/v1/zones/fr-par-1/volumes/")
        ) {
          const volId = url.pathname.split("/").pop() as string;
          if (mode === "delete-old-root-fails" && volId === "vol-old") {
            return json({ message: "volume still busy" }, 409);
          }
          deletedVolumes.push(volId);
          return new Response(null, { status: 204 });
        }
        throw new Error(`Unexpected call: ${method} ${url.pathname}`);
      };

      const api = scalewayServerApi(
        new ScalewayClient({
          credentials: TEST_CREDS,
          fetch: fetchStub,
          sleep: async () => {},
          maxRetries: 0,
        }),
        {
          now: () => clockMs,
          sleep: async (ms) => {
            clockMs += ms;
          },
        },
      );

      try {
        const result = await api.rebuild("fr-par-1/srv-1", "fr-par-1/snap-1");
        return { result, err: undefined, deletedVolumes, actions, serverState, attachedRootId };
      } catch (err) {
        return {
          result: undefined,
          err: err as OpsCrewError,
          deletedVolumes,
          actions,
          serverState,
          attachedRootId,
        };
      }
    };

    // 1. Lost PATCH where inspection confirms original root still attached -> deletes vol-new, powers back on, throws.
    const unapplied = await runScenario("patch-unapplied");
    expect(unapplied.err).toBeInstanceOf(OpsCrewError);
    expect(unapplied.err?.message).toContain(
      "original root volume fr-par-1/vol-old is still attached",
    );
    expect(unapplied.deletedVolumes).toEqual(["vol-new"]);
    expect(unapplied.serverState).toBe("running");

    // 2. Lost PATCH where inspection confirms replacement attached & boots running -> resolves cleanly so caller runs relogin/health.
    const applied = await runScenario("patch-applied-reconciled");
    expect(applied.err).toBeUndefined();
    expect(applied.result?.warnings).toBeUndefined();
    expect(applied.deletedVolumes).toEqual(["vol-old"]);
    expect(applied.serverState).toBe("running");
    expect(applied.attachedRootId).toBe("vol-new");

    // 3. Lost PATCH where replacement is attached but boot fails -> throws and preserves vol-old.
    const bootFails = await runScenario("patch-applied-boot-fails");
    expect(bootFails.err).toBeInstanceOf(OpsCrewError);
    expect(bootFails.err?.message).toContain("boot could not be confirmed");
    expect(bootFails.err?.message).toContain("Preserved original root volume fr-par-1/vol-old");
    expect(bootFails.deletedVolumes).toEqual([]);

    // 4. Lost PATCH where inspection also fails -> keeps BOTH volumes untouched and throws.
    const uncertain = await runScenario("patch-inspect-fails");
    expect(uncertain.err).toBeInstanceOf(OpsCrewError);
    expect(uncertain.err?.message).toContain("fr-par-1/vol-old");
    expect(uncertain.err?.message).toContain("fr-par-1/vol-new");
    expect(uncertain.err?.hint).toContain("Scaleway Console");
    expect(uncertain.deletedVolumes).toEqual([]);

    // 5. Lost poweron reply where instance transitions starting -> running on sole vol-new -> reconciles and resolves.
    const poweronConfirmed = await runScenario("poweron-lost-confirmed-running");
    expect(poweronConfirmed.err).toBeUndefined();
    expect(poweronConfirmed.result?.warnings).toBeUndefined();
    expect(poweronConfirmed.deletedVolumes).toEqual(["vol-old"]);
    expect(poweronConfirmed.serverState).toBe("running");

    // 6. Lost poweron reply where instance stays stopped -> throws and preserves vol-old.
    const poweronLost = await runScenario("poweron-lost-still-stopped");
    expect(poweronLost.err).toBeInstanceOf(OpsCrewError);
    expect(poweronLost.err?.message).toContain('state "stopped"');
    expect(poweronLost.err?.message).toContain("Preserved original root volume fr-par-1/vol-old");
    expect(poweronLost.err?.hint).toContain("Scaleway Console");
    expect(poweronLost.deletedVolumes).toEqual([]);

    // 7. Confirmed swap & boot, but deleting retired vol-old fails -> resolves with actionable cleanup warning.
    const cleanupFailed = await runScenario("delete-old-root-fails");
    expect(cleanupFailed.err).toBeUndefined();
    expect(cleanupFailed.result?.warnings).toHaveLength(1);
    expect(cleanupFailed.result?.warnings?.[0]).toContain("fr-par-1/vol-old");
    expect(cleanupFailed.result?.warnings?.[0]).toContain("Scaleway Console");
    expect(cleanupFailed.deletedVolumes).toEqual([]);
    expect(cleanupFailed.serverState).toBe("running");
  });

  it("selects and discovers servers consistently outside the primary zone (fr-par-2)", async () => {
    const fetchStub: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      const zoneMatch = url.pathname.match(/^\/instance\/v1\/zones\/([^/]+)\/(.+)$/);
      if (zoneMatch) {
        const [, zone, rest] = zoneMatch;
        if (method === "GET" && rest === "products/servers") {
          return json({
            servers: {
              "DEV1-S": {
                arch: "x86_64",
                ncpus: 2,
                ram: 2_147_483_648,
                gpu: 0,
                volumes_constraint: { min_size: 0, max_size: 20_000_000_000 },
              },
            },
          });
        }
        if (method === "GET" && rest === "products/servers/availability") {
          return json({
            servers: {
              // Primary zone fr-par-1 is in shortage; secondary zone fr-par-2 is available.
              "DEV1-S": { availability: zone === "fr-par-2" ? "available" : "shortage" },
            },
          });
        }
        if (method === "GET" && rest === "servers") {
          return json({
            servers:
              zone === "fr-par-2"
                ? [
                    {
                      id: "srv-par2",
                      name: "shop",
                      state: "running",
                      zone: "fr-par-2",
                      tags: ["opscrew-app:shop"],
                    },
                  ]
                : [],
            total_count: zone === "fr-par-2" ? 1 : 0,
          });
        }
      }
      if (url.pathname === "/product-catalog/v2alpha1/public-catalog/products") {
        const zone = url.searchParams.get("zone") ?? "fr-par-1";
        return json({
          products: [
            {
              sku: `/instance/server/dev1_s/${zone}`,
              status: "general_availability",
              unit_of_measure: { unit: "hour", size: 1 },
              price: { retail_price: { currency_code: "EUR", units: 0, nanos: 8_976_000 } },
              properties: { instance: { offer_id: "DEV1-S" } },
            },
            {
              sku: `/instance/volume/l_ssd/${zone}`,
              status: "general_availability",
              unit_of_measure: { unit: "gigabyte", size: 1 },
              price: { retail_price: { currency_code: "EUR", units: 0, nanos: 49_000 } },
            },
          ],
          total_count: 2,
        });
      }
      throw new Error(`Unexpected call: ${method} ${url.pathname}`);
    };

    const client = new ScalewayClient({
      credentials: TEST_CREDS,
      fetch: fetchStub,
      sleep: async () => {},
    });
    const catalog = new ScalewayCatalog(client, () => new Date("2026-11-29T12:00:00.000Z"));
    const allOffers = await catalog.listOffers();
    const chosen = allOffers.find((o) => o.available);
    expect(chosen).toMatchObject({
      id: "DEV1-S",
      location: "fr-par-2",
      monthly: { amount: 7.27, currency: "EUR" },
    });

    // Default scalewayServerApi (using SUPPORTED_ZONES, no zone override) discovers the fr-par-2 server.
    expect(SUPPORTED_ZONES).toContain("fr-par-2");
    const api = scalewayServerApi(client, { sleep: async () => {} });
    expect(await api.findAppServers("shop")).toEqual([
      { id: "fr-par-2/srv-par2", name: "shop", status: "running" },
    ]);
  });
});
