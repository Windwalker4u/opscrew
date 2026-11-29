import type {
  AppServer,
  ServerSnapshot,
  ServerSnapshotApi,
  SnapshotRequest,
} from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import type { VultrClient, VultrInstance, VultrSnapshot } from "./client";

/** Default wait for a snapshot or restore to finish (15 minutes). */
const ACTION_TIMEOUT_MS = 15 * 60_000;
/** How long a graceful halt/start may take before OpsCrew stops waiting. */
const POWER_TIMEOUT_MS = 5 * 60_000;
/** Prefix on snapshot descriptions created by OpsCrew (`opscrew-<app>-...`). */
const SNAPSHOT_PREFIX = "opscrew-";
/** Tag every OpsCrew-managed Vultr instance carries. */
const MANAGED_TAG = "managed-by:opscrew";
/** Tag naming the app an instance belongs to. */
const appTag = (app: string) => `opscrew-app:${app}`;

/** Validates a Vultr instance UUID (no path traversal or empty values). */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function assertVultrId(id: string, kind: string): string {
  const trimmed = id.trim();
  if (!UUID_RE.test(trimmed)) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `${JSON.stringify(id)} is not a valid Vultr ${kind} ID (expected UUID).`,
    );
  }
  return trimmed;
}

function toAppServer(instance: VultrInstance): AppServer {
  return {
    id: instance.id,
    name: instance.label || instance.hostname || instance.id,
    status: instance.power_status ?? instance.status,
  };
}

function toServerSnapshot(snapshot: VultrSnapshot): ServerSnapshot {
  const bytes = snapshot.compressed_size ?? snapshot.size;
  const sizeGb =
    bytes !== undefined && bytes > 0 ? Math.round((bytes / 1024 ** 3) * 100) / 100 : undefined;
  return {
    id: snapshot.id,
    createdAt: snapshot.date_created,
    ...(sizeGb === undefined ? {} : { sizeGb }),
  };
}

/**
 * Vultr instance lookup, whole-server snapshots, restores, and power actions backed by
 * {@link VultrClient}.
 */
export function vultrServerApi(client: VultrClient): ServerSnapshotApi {
  return {
    async findAppServers(app: string): Promise<AppServer[]> {
      const wantTag = appTag(app);
      const instances = await client.listInstances(wantTag);
      return instances
        .filter((inst) => inst.tags.includes(wantTag) && inst.tags.includes(MANAGED_TAG))
        .map(toAppServer);
    },

    async snapshotServer(
      serverId: string,
      request: SnapshotRequest,
    ): Promise<{ snapshotId: string }> {
      const id = assertVultrId(serverId, "instance");
      const prefix = request.name.startsWith(SNAPSHOT_PREFIX)
        ? request.name
        : `${SNAPSHOT_PREFIX}${request.name}`;
      const description = `${prefix}:${id} ${request.description}`.trim().slice(0, 255);
      const created = await client.createSnapshot(id, description);
      const timeoutMs = request.timeoutMs ?? ACTION_TIMEOUT_MS;
      await client.waitForSnapshot(created.id, timeoutMs);
      return { snapshotId: created.id };
    },

    async listSnapshots(serverId: string): Promise<ServerSnapshot[]> {
      const id = assertVultrId(serverId, "instance");
      const snapshots = await client.listSnapshots();
      return snapshots
        .filter(
          (snap) =>
            snap.description.startsWith(SNAPSHOT_PREFIX) && snap.description.includes(`:${id}`),
        )
        .map(toServerSnapshot)
        .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
    },

    async deleteSnapshot(snapshotId: string): Promise<void> {
      const id = assertVultrId(snapshotId, "snapshot");
      await client.deleteSnapshot(id);
    },

    async rebuild(serverId: string, snapshotId: string): Promise<void> {
      const id = assertVultrId(serverId, "instance");
      const snapId = assertVultrId(snapshotId, "snapshot");
      await client.restoreInstance(id, snapId);
      await client.waitForInstance(
        id,
        (inst) => inst.status === "active" && (inst.server_status ?? "ok") === "ok",
        "finish restoring from snapshot",
        ACTION_TIMEOUT_MS,
      );
    },

    async powerOff(serverId: string): Promise<void> {
      const id = assertVultrId(serverId, "instance");
      const current = await client.getInstance(id);
      if (current.power_status === "stopped") return;
      await client.haltInstance(id);
      await client.waitForInstance(
        id,
        (inst) => inst.power_status === "stopped",
        "power off",
        POWER_TIMEOUT_MS,
      );
    },

    async powerOn(serverId: string): Promise<void> {
      const id = assertVultrId(serverId, "instance");
      const current = await client.getInstance(id);
      if (current.power_status === "running" && current.status === "active") return;
      await client.startInstance(id);
      await client.waitForInstance(
        id,
        (inst) => inst.power_status === "running" && inst.status === "active",
        "power on",
        POWER_TIMEOUT_MS,
      );
    },

    async restart(serverId: string): Promise<void> {
      const id = assertVultrId(serverId, "instance");
      await client.rebootInstance(id);
    },

    async reinstall(serverId: string): Promise<void> {
      const id = assertVultrId(serverId, "instance");
      await client.reinstallInstance(id);
    },
  };
}
