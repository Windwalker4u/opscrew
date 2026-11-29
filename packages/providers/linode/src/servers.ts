import { randomBytes } from "node:crypto";
import type {
  AppServer,
  ServerSnapshot,
  ServerSnapshotApi,
  SnapshotRequest,
} from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import type { LinodeClient } from "./client";

const POLL_INTERVAL_MS = 3_000;
const SNAPSHOT_TIMEOUT_MS = 20 * 60_000;
const POWER_TIMEOUT_MS = 5 * 60_000;
const REBUILD_TIMEOUT_MS = 10 * 60_000;

export interface LinodeServerApiOptions {
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

/**
 * Generates a high-entropy one-time password solely to satisfy Linode's `/rebuild` API contract
 * (root SSH password login stays disabled inside the restored hardened image). Never logged.
 */
function ephemeralRootPassword(): string {
  return `${randomBytes(24).toString("base64url")}Aa1!`;
}

/** Server lookup, custom-image snapshots, rebuild and shutdown for Akamai Cloud (Linode). */
export function linodeServerApi(
  client: LinodeClient,
  options: LinodeServerApiOptions = {},
): ServerSnapshotApi {
  const sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const now = options.now ?? (() => Date.now());

  async function waitForImage(imageId: string) {
    const deadline = now() + SNAPSHOT_TIMEOUT_MS;
    for (;;) {
      const image = await client.getImage(imageId);
      if (image.status === "available") return image;
      if (image.status === "deleted" || image.status === "failed") {
        throw new OpsCrewError(
          "PROVIDER_ERROR",
          `Linode snapshot image ${imageId} ended in status "${image.status}".`,
        );
      }
      if (now() >= deadline) {
        throw new OpsCrewError(
          "PROVIDER_ERROR",
          `Timed out waiting for Linode snapshot image ${imageId} to become available.`,
        );
      }
      await sleep(POLL_INTERVAL_MS);
    }
  }

  async function waitForInstanceStatus(serverId: string, wanted: string, timeoutMs: number) {
    const deadline = now() + timeoutMs;
    for (;;) {
      const instance = await client.getInstance(serverId);
      if (instance.status === wanted) return;
      if (now() >= deadline) {
        throw new OpsCrewError(
          "PROVIDER_ERROR",
          `Timed out waiting for Linode ${serverId} to reach status "${wanted}" (current: "${instance.status}").`,
        );
      }
      await sleep(POLL_INTERVAL_MS);
    }
  }

  return {
    async findAppServers(app: string): Promise<AppServer[]> {
      const appTag = `opscrew-app:${app}`;
      const instances = await client.listInstances({ tags: appTag });
      return instances
        .filter((i) => (i.tags ?? []).includes(appTag))
        .map((i) => ({
          id: String(i.id),
          name: i.label,
          status: i.status,
        }));
    },

    async snapshotServer(
      serverId: string,
      request: SnapshotRequest,
    ): Promise<{ snapshotId: string }> {
      const disks = await client.listInstanceDisks(serverId);
      const rootDisk =
        disks
          .filter((d) => d.filesystem !== "swap" && d.status === "ready")
          .sort((a, b) => b.size - a.size)[0] ?? disks[0];
      if (!rootDisk) {
        throw new OpsCrewError(
          "PROVIDER_ERROR",
          `Linode ${serverId} has no disk available to snapshot.`,
        );
      }
      const created = await client.createImage({
        disk_id: rootDisk.id,
        label: request.name.slice(0, 50),
        description: request.description,
        cloud_init: true,
        tags: ["managed-by:opscrew", `opscrew-server:${serverId}`],
      });
      const ready = await waitForImage(created.id);
      return { snapshotId: ready.id };
    },

    async listSnapshots(serverId: string): Promise<ServerSnapshot[]> {
      const serverTag = `opscrew-server:${serverId}`;
      const images = await client.listPrivateImages();
      return images
        .filter((img) => img.status === "available" && (img.tags ?? []).includes(serverTag))
        .map((img) => ({
          id: img.id,
          createdAt: img.created ?? new Date(0).toISOString(),
          sizeGb: Math.max(1, Math.ceil(img.size / 1024)),
        }));
    },

    async deleteSnapshot(snapshotId: string): Promise<void> {
      await client.deleteImage(snapshotId);
    },

    async rebuild(serverId: string, snapshotId: string): Promise<void> {
      await client.rebuildInstance(serverId, {
        image: snapshotId,
        root_pass: ephemeralRootPassword(),
      });
      await waitForInstanceStatus(serverId, "running", REBUILD_TIMEOUT_MS);
    },

    async powerOff(serverId: string): Promise<void> {
      await client.shutdownInstance(serverId);
      await waitForInstanceStatus(serverId, "offline", POWER_TIMEOUT_MS);
    },

    async powerOn(serverId: string): Promise<void> {
      await client.bootInstance(serverId);
      await waitForInstanceStatus(serverId, "running", POWER_TIMEOUT_MS);
    },

    async restart(serverId: string): Promise<void> {
      await client.rebootInstance(serverId);
    },
  };
}
