import type {
  AppServer,
  RebuildResult,
  ServerSnapshot,
  ServerSnapshotApi,
  SnapshotRequest,
} from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import type { ScalewayClient, ScalewayServer, ScalewayVolume } from "./client";
import { SUPPORTED_ZONES } from "./static-prices";

const POLL_INTERVAL_MS = 3_000;
const SNAPSHOT_TIMEOUT_MS = 20 * 60_000;
const POWER_TIMEOUT_MS = 5 * 60_000;
const VOLUME_TIMEOUT_MS = 10 * 60_000;
const RECONCILE_TIMEOUT_MS = 60_000;
const TRANSITIONAL_SERVER_STATES = new Set(["stopping", "starting"]);

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function describeVolumes(server: ScalewayServer): string {
  const entries = Object.entries(server.volumes ?? {});
  if (entries.length === 0) return "none";
  return entries.map(([slot, v]) => `slot ${slot}: ${v.id} (${v.volume_type})`).join(", ");
}

function hasSoleRootVolume(server: ScalewayServer, volumeId: string): boolean {
  const entries = Object.entries(server.volumes ?? {});
  return entries.length === 1 && server.volumes?.["0"]?.id === volumeId;
}

export interface ScalewayServerApiOptions {
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  zones?: readonly string[];
}

/** Splits a Scaleway zonal resource id (`<zone>/<uuid>`) into `{ zone, id }`. */
export function parseScalewayZonalId(ref: string, kind: string): { zone: string; id: string } {
  const parts = ref.split("/");
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `Expected Scaleway ${kind} id in "<zone>/<id>" format, received "${ref}".`,
    );
  }
  return { zone: parts[0], id: parts[1] };
}

/**
 * Verifies the instance has a single local SSD (`l_ssd`) root volume at slot `"0"` and no extra
 * attached data volumes. Rejects multi-volume or non-`l_ssd` layouts before snapshot capture and
 * again before destructive volume-swap restore so extra data volumes are never missed or orphaned.
 */
function assertSingleLocalRootVolume(
  server: ScalewayServer,
  serverId: string,
  action: "snapshot" | "rebuild",
): ScalewayVolume {
  const entries = Object.entries(server.volumes ?? {});
  if (entries.length === 0) {
    throw new OpsCrewError(
      "PROVIDER_ERROR",
      `Scaleway instance ${serverId} has no attached volumes; refusing to ${action}.`,
    );
  }
  if (entries.length > 1) {
    const names = entries.map(([slot, v]) => `slot ${slot} (${v.id}, ${v.volume_type})`).join(", ");
    throw new OpsCrewError(
      "PROVIDER_ERROR",
      `Scaleway instance ${serverId} has ${entries.length} attached volumes (${names}); refusing to ${action} because single-volume snapshots only cover the root volume.`,
      {
        hint: "Multi-volume capture and restore are unsupported; back up or detach extra volumes before capturing or restoring.",
      },
    );
  }
  const root = server.volumes?.["0"];
  if (!root) {
    throw new OpsCrewError(
      "PROVIDER_ERROR",
      `Scaleway instance ${serverId} has no root volume at slot 0; refusing to ${action}.`,
    );
  }
  if (root.volume_type !== "l_ssd") {
    throw new OpsCrewError(
      "PROVIDER_ERROR",
      `Scaleway instance ${serverId} root volume ${root.id} has unsupported volume type "${root.volume_type}" (expected "l_ssd"); refusing to ${action}.`,
    );
  }
  if (root.state !== undefined && root.state !== "available" && root.state !== "in_use") {
    throw new OpsCrewError(
      "PROVIDER_ERROR",
      `Scaleway instance ${serverId} root volume ${root.id} is in state "${root.state}" (not ready); refusing to ${action}.`,
    );
  }
  return root;
}

/** Server lookup, local-SSD snapshots, volume-swap restore, and power actions for Scaleway. */
export function scalewayServerApi(
  client: ScalewayClient,
  options: ScalewayServerApiOptions = {},
): ServerSnapshotApi {
  const sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const now = options.now ?? (() => Date.now());
  const zones = options.zones ?? SUPPORTED_ZONES;

  async function tryDeleteVolume(
    zone: string,
    volumeId: string,
  ): Promise<{ deleted: true } | { deleted: false; reason: string }> {
    try {
      await client.deleteVolume(zone, volumeId);
      return { deleted: true };
    } catch (err) {
      return { deleted: false, reason: errorMessage(err) };
    }
  }

  async function observeSettledServer(
    zone: string,
    id: string,
    timeoutMs = RECONCILE_TIMEOUT_MS,
  ): Promise<ScalewayServer | undefined> {
    const deadline = now() + timeoutMs;
    for (;;) {
      let server: ScalewayServer;
      try {
        server = await client.getServer(zone, id);
      } catch {
        return undefined;
      }
      if (!TRANSITIONAL_SERVER_STATES.has(server.state)) return server;
      if (now() >= deadline) return server;
      await sleep(POLL_INTERVAL_MS);
    }
  }

  async function tryPowerOn(
    zone: string,
    id: string,
  ): Promise<{ running: true; server: ScalewayServer } | { running: false; reason: string }> {
    try {
      await client.serverAction(zone, id, "poweron");
      const server = await waitForServerState(zone, id, "running", POWER_TIMEOUT_MS);
      return { running: true, server };
    } catch (err) {
      const settled = await observeSettledServer(zone, id);
      if (settled?.state === "running") {
        return { running: true, server: settled };
      }
      return { running: false, reason: errorMessage(err) };
    }
  }

  async function finalizeConfirmedRestore(
    zone: string,
    serverId: string,
    initialRootId: string,
    replacementId: string,
    runningServer: ScalewayServer,
  ): Promise<RebuildResult> {
    if (runningServer.state !== "running" || !hasSoleRootVolume(runningServer, replacementId)) {
      throw new OpsCrewError(
        "PROVIDER_ERROR",
        `Scaleway instance ${serverId} booted without confirming replacement volume ${zone}/${replacementId} as sole root (state "${runningServer.state}", attachments [${describeVolumes(runningServer)}]); preserved original root volume ${zone}/${initialRootId}.`,
        {
          hint: `Inspect instance ${serverId} in Scaleway Console before deleting ${zone}/${initialRootId}.`,
        },
      );
    }

    const cleanup = await tryDeleteVolume(zone, initialRootId);
    if (!cleanup.deleted) {
      return {
        warnings: [
          `Restored Scaleway instance ${serverId} is running on replacement volume ${zone}/${replacementId}, but OpsCrew could not delete retired original root volume ${zone}/${initialRootId} (${cleanup.reason}). Delete ${zone}/${initialRootId} in Scaleway Console once you verify the app is healthy to avoid ongoing storage charges.`,
        ],
      };
    }
    return {};
  }

  async function waitForSnapshot(zone: string, id: string) {
    const deadline = now() + SNAPSHOT_TIMEOUT_MS;
    for (;;) {
      const snap = await client.getSnapshot(zone, id);
      if (snap.state === "available") return snap;
      if (snap.state === "error") {
        throw new OpsCrewError(
          "PROVIDER_ERROR",
          `Scaleway snapshot ${zone}/${id} ended in state "error".`,
        );
      }
      if (now() >= deadline) {
        throw new OpsCrewError(
          "PROVIDER_ERROR",
          `Timed out waiting for Scaleway snapshot ${zone}/${id} to become available (current: "${snap.state}").`,
        );
      }
      await sleep(POLL_INTERVAL_MS);
    }
  }

  async function waitForVolume(zone: string, id: string) {
    const deadline = now() + VOLUME_TIMEOUT_MS;
    for (;;) {
      const vol = await client.getVolume(zone, id);
      if (vol.state === "available") return vol;
      if (vol.state === "error") {
        throw new OpsCrewError(
          "PROVIDER_ERROR",
          `Scaleway volume ${zone}/${id} ended in state "error".`,
        );
      }
      if (now() >= deadline) {
        throw new OpsCrewError(
          "PROVIDER_ERROR",
          `Timed out waiting for Scaleway volume ${zone}/${id} to become available (current: "${vol.state ?? "unknown"}").`,
        );
      }
      await sleep(POLL_INTERVAL_MS);
    }
  }

  async function waitForServerState(zone: string, id: string, wanted: string, timeoutMs: number) {
    const deadline = now() + timeoutMs;
    for (;;) {
      const server = await client.getServer(zone, id);
      if (server.state === wanted) return server;
      if (now() >= deadline) {
        throw new OpsCrewError(
          "PROVIDER_ERROR",
          `Timed out waiting for Scaleway instance ${zone}/${id} to reach state "${wanted}" (current: "${server.state}").`,
        );
      }
      await sleep(POLL_INTERVAL_MS);
    }
  }

  return {
    async findAppServers(app: string): Promise<AppServer[]> {
      const appTag = `opscrew-app:${app}`;
      const perZone = await Promise.all(
        zones.map(async (zone) => {
          const servers = await client.listServers(zone, appTag);
          return servers
            .filter((s) => (s.tags ?? []).includes(appTag))
            .map((s) => ({
              id: `${s.zone ?? zone}/${s.id}`,
              name: s.name,
              status: s.state,
            }));
        }),
      );
      return perZone.flat();
    },

    async snapshotServer(
      serverId: string,
      request: SnapshotRequest,
    ): Promise<{ snapshotId: string }> {
      const { zone, id } = parseScalewayZonalId(serverId, "server");
      const server = await client.getServer(zone, id);
      const rootVolume = assertSingleLocalRootVolume(server, serverId, "snapshot");

      const created = await client.createSnapshot(zone, {
        name: request.name.slice(0, 64),
        volume_id: rootVolume.id,
        volume_type: rootVolume.volume_type,
        tags: ["managed-by:opscrew", `opscrew-server:${serverId}`],
      });
      const ready = await waitForSnapshot(zone, created.id);
      return { snapshotId: `${zone}/${ready.id}` };
    },

    async listSnapshots(serverId: string): Promise<ServerSnapshot[]> {
      const { zone } = parseScalewayZonalId(serverId, "server");
      const serverTag = `opscrew-server:${serverId}`;
      const snapshots = await client.listSnapshots(zone, serverTag);
      return snapshots
        .filter((s) => s.state === "available" && (s.tags ?? []).includes(serverTag))
        .sort((a, b) => (a.creation_date ?? "").localeCompare(b.creation_date ?? ""))
        .map((s) => ({
          id: `${zone}/${s.id}`,
          createdAt: s.creation_date ?? new Date(0).toISOString(),
          ...(s.size !== undefined
            ? { sizeGb: Math.max(1, Math.ceil(s.size / 1_000_000_000)) }
            : {}),
        }));
    },

    async deleteSnapshot(snapshotId: string): Promise<void> {
      const { zone, id } = parseScalewayZonalId(snapshotId, "snapshot");
      await client.deleteSnapshot(zone, id);
    },

    async rebuild(serverId: string, snapshotId: string): Promise<RebuildResult> {
      const { zone, id } = parseScalewayZonalId(serverId, "server");
      const { zone: snapZone, id: snapId } = parseScalewayZonalId(snapshotId, "snapshot");
      if (snapZone !== zone) {
        throw new OpsCrewError(
          "INVALID_INPUT",
          `Snapshot ${snapshotId} is in zone ${snapZone}, which does not match Scaleway instance ${serverId} in ${zone}.`,
        );
      }

      const [initialServer, snapshot] = await Promise.all([
        client.getServer(zone, id),
        client.getSnapshot(zone, snapId),
      ]);
      // Verify single local root volume and snapshot availability before any mutation.
      const initialRoot = assertSingleLocalRootVolume(initialServer, serverId, "rebuild");
      if (snapshot.state !== "available") {
        throw new OpsCrewError(
          "PROVIDER_ERROR",
          `Scaleway snapshot ${snapshotId} is in state "${snapshot.state}" (expected "available"); refusing to rebuild.`,
        );
      }
      if (initialServer.state !== "running" && initialServer.state !== "stopped") {
        throw new OpsCrewError(
          "PROVIDER_ERROR",
          `Scaleway instance ${serverId} is in state "${initialServer.state}" (expected "running" or "stopped"); refusing to rebuild.`,
          {
            hint: `Bring Scaleway instance ${serverId} to "running" or "stopped" (wait for it to finish starting or stopping, or start or stop it in the Scaleway Console if it is "stopped in place" or "locked"), then retry \`opscrew restore --server\`.`,
          },
        );
      }
      const wasRunning = initialServer.state === "running";

      // 1. Allocate and wait for the replacement root volume BEFORE stopping the live server so a
      //    quota/allocation failure never causes an outage.
      const replacement = await client.createVolumeFromSnapshot(zone, {
        name: `${initialServer.name}-restore-${now()}`,
        volume_type: initialRoot.volume_type,
        base_snapshot: snapId,
      });
      try {
        await waitForVolume(zone, replacement.id);
      } catch (err) {
        const cleanup = await tryDeleteVolume(zone, replacement.id);
        const cleanupNote = cleanup.deleted
          ? `Removed unused replacement volume ${zone}/${replacement.id}.`
          : `Unused replacement volume ${zone}/${replacement.id} could not be deleted automatically (${cleanup.reason}); delete it in Scaleway Console once ready.`;
        throw new OpsCrewError(
          "PROVIDER_ERROR",
          `Scaleway replacement volume ${zone}/${replacement.id} did not become available (${errorMessage(err)}); instance ${serverId} was left untouched. ${cleanupNote}`,
          { cause: err },
        );
      }

      // 2. Stop the server only after the replacement volume is ready.
      if (wasRunning) {
        try {
          await client.serverAction(zone, id, "poweroff");
          await waitForServerState(zone, id, "stopped", POWER_TIMEOUT_MS);
        } catch (err) {
          const cleanup = await tryDeleteVolume(zone, replacement.id);
          const cleanupNote = cleanup.deleted
            ? `Removed unused replacement volume ${zone}/${replacement.id}.`
            : `Kept unused replacement volume ${zone}/${replacement.id} (${cleanup.reason}).`;
          const inspected = await observeSettledServer(zone, id);
          if (inspected && hasSoleRootVolume(inspected, initialRoot.id)) {
            if (inspected.state === "running") {
              throw new OpsCrewError(
                "PROVIDER_ERROR",
                `Could not stop Scaleway instance ${serverId} before swapping volumes (${errorMessage(err)}). Confirmed instance ${serverId} is still running with original root volume ${zone}/${initialRoot.id}. ${cleanupNote}`,
                { cause: err },
              );
            }
            if (inspected.state === "stopped") {
              const recovery = await tryPowerOn(zone, id);
              if (recovery.running && hasSoleRootVolume(recovery.server, initialRoot.id)) {
                throw new OpsCrewError(
                  "PROVIDER_ERROR",
                  `Could not confirm stop of Scaleway instance ${serverId} before swapping volumes (${errorMessage(err)}), and follow-up inspection found it stopped on original root volume ${zone}/${initialRoot.id}. Powered ${serverId} back on and confirmed it is running with ${zone}/${initialRoot.id}. ${cleanupNote}`,
                  { cause: err },
                );
              }
              const recoveryNote = recovery.running
                ? `Powered ${serverId} back on, but attachments changed to [${describeVolumes(recovery.server)}].`
                : `Instance ${serverId} ended up "stopped" with original root volume ${zone}/${initialRoot.id}, and powering it back on failed (${recovery.reason}).`;
              throw new OpsCrewError(
                "PROVIDER_ERROR",
                `Could not stop Scaleway instance ${serverId} before swapping volumes (${errorMessage(err)}). ${recoveryNote} ${cleanupNote}`,
                {
                  cause: err,
                  hint: `Verify instance ${serverId} is running with original root volume ${zone}/${initialRoot.id} in Scaleway Console (or start it if stopped) before retrying restore.`,
                },
              );
            }
          }
          const stateNote = inspected
            ? `Current instance state is "${inspected.state}" with attachments [${describeVolumes(inspected)}].`
            : "Could not re-read instance state after the failed stop.";
          throw new OpsCrewError(
            "PROVIDER_ERROR",
            `Could not stop Scaleway instance ${serverId} before swapping volumes (${errorMessage(err)}). ${stateNote} ${cleanupNote}`,
            {
              cause: err,
              hint: `Verify instance ${serverId} is running with original root volume ${zone}/${initialRoot.id} in Scaleway Console (or start it if stopped) before retrying restore.`,
            },
          );
        }
      }

      // 3. Re-read and re-verify the stopped layout immediately before overwriting the volume map.
      let stoppedServer: ScalewayServer;
      try {
        stoppedServer = await client.getServer(zone, id);
      } catch (err) {
        const cleanup = await tryDeleteVolume(zone, replacement.id);
        const recovery = wasRunning
          ? await tryPowerOn(zone, id)
          : { running: false, reason: "was stopped" };
        const powerNote = wasRunning
          ? recovery.running
            ? `Powered ${serverId} back on with its original root volume.`
            : `Could not power ${serverId} back on (${recovery.reason}); start ${serverId} in Scaleway Console to clear the outage.`
          : `Instance ${serverId} remains stopped.`;
        const cleanupNote = cleanup.deleted
          ? `Removed unused replacement volume ${zone}/${replacement.id}.`
          : `Kept unused replacement volume ${zone}/${replacement.id} (${cleanup.reason}).`;
        throw new OpsCrewError(
          "PROVIDER_ERROR",
          `Could not re-verify Scaleway instance ${serverId} layout after stopping (${errorMessage(err)}); aborted before swapping volumes. ${powerNote} ${cleanupNote}`,
          { cause: err },
        );
      }

      let layoutChangedReason: string | undefined;
      try {
        const currentRoot = assertSingleLocalRootVolume(stoppedServer, serverId, "rebuild");
        if (currentRoot.id !== initialRoot.id) {
          layoutChangedReason = `root volume changed from ${initialRoot.id} to ${currentRoot.id}`;
        }
      } catch (err) {
        layoutChangedReason = errorMessage(err);
      }
      if (layoutChangedReason !== undefined) {
        const cleanup = await tryDeleteVolume(zone, replacement.id);
        const recovery = wasRunning
          ? await tryPowerOn(zone, id)
          : { running: false, reason: "was stopped" };
        const powerNote = wasRunning
          ? recovery.running
            ? `Powered ${serverId} back on with its existing volumes intact.`
            : `Could not power ${serverId} back on (${recovery.reason}); start ${serverId} in Scaleway Console to clear the outage.`
          : `Instance ${serverId} remains stopped with its existing volumes intact.`;
        const cleanupNote = cleanup.deleted
          ? `Removed unused replacement volume ${zone}/${replacement.id}.`
          : `Kept unused replacement volume ${zone}/${replacement.id} (${cleanup.reason}).`;
        throw new OpsCrewError(
          "PROVIDER_ERROR",
          `Scaleway instance ${serverId} volume layout changed after stopping (${layoutChangedReason}); aborted before overwriting its volume map. ${powerNote} ${cleanupNote}`,
          {
            hint: `Inspect the attached volumes of ${serverId} (${describeVolumes(stoppedServer)}) in Scaleway Console before retrying restore.`,
          },
        );
      }

      // 4. Swap slot 0 to the replacement volume; inspect actual attachments on any failure/lost response.
      try {
        await client.updateServerVolumes(zone, id, {
          "0": { id: replacement.id, boot: true },
        });
      } catch (err) {
        const inspected = await observeSettledServer(zone, id);
        if (!inspected) {
          throw new OpsCrewError(
            "PROVIDER_ERROR",
            `Scaleway volume swap for ${serverId} failed or its response was lost (${errorMessage(err)}), and re-reading the instance also failed. Kept both original root volume ${zone}/${initialRoot.id} and replacement volume ${zone}/${replacement.id} untouched because attachment ownership is uncertain.`,
            {
              cause: err,
              hint: `In Scaleway Console, inspect instance ${serverId} in ${zone}, confirm which volume (${initialRoot.id} or ${replacement.id}) is attached at slot 0, power the instance on if stopped, and delete the unattached volume only after verifying the app is healthy.`,
            },
          );
        }
        if (hasSoleRootVolume(inspected, initialRoot.id)) {
          const cleanup = await tryDeleteVolume(zone, replacement.id);
          const recovery =
            wasRunning && inspected.state === "stopped"
              ? await tryPowerOn(zone, id)
              : { running: inspected.state === "running", reason: `state is "${inspected.state}"` };
          const powerNote = wasRunning
            ? recovery.running
              ? `Powered ${serverId} back on with its original root volume ${zone}/${initialRoot.id}.`
              : `Could not power ${serverId} back on (${recovery.reason}); start ${serverId} in Scaleway Console to clear the outage.`
            : `Instance ${serverId} remains stopped with its original root volume ${zone}/${initialRoot.id}.`;
          const cleanupNote = cleanup.deleted
            ? `Removed unattached replacement volume ${zone}/${replacement.id}.`
            : `Kept unattached replacement volume ${zone}/${replacement.id} (${cleanup.reason}).`;
          throw new OpsCrewError(
            "PROVIDER_ERROR",
            `Scaleway volume swap for ${serverId} did not apply (${errorMessage(err)}); verified original root volume ${zone}/${initialRoot.id} is still attached. ${powerNote} ${cleanupNote}`,
            { cause: err },
          );
        }
        if (hasSoleRootVolume(inspected, replacement.id)) {
          if (inspected.state === "running") {
            return finalizeConfirmedRestore(
              zone,
              serverId,
              initialRoot.id,
              replacement.id,
              inspected,
            );
          }
          if (inspected.state === "stopped") {
            const booted = await tryPowerOn(zone, id);
            if (booted.running && hasSoleRootVolume(booted.server, replacement.id)) {
              return finalizeConfirmedRestore(
                zone,
                serverId,
                initialRoot.id,
                replacement.id,
                booted.server,
              );
            }
            const bootNote = booted.running
              ? `Instance ${serverId} booted with unexpected attachments [${describeVolumes(booted.server)}].`
              : `Instance ${serverId} is "${inspected.state}" and could not be started (${booted.reason}); power it on in Scaleway Console to clear the outage.`;
            throw new OpsCrewError(
              "PROVIDER_ERROR",
              `Scaleway volume swap response for ${serverId} was lost (${errorMessage(err)}), and inspection confirmed replacement volume ${zone}/${replacement.id} is attached at slot 0, but boot could not be confirmed. ${bootNote} Preserved original root volume ${zone}/${initialRoot.id}.`,
              {
                cause: err,
                hint: `Check instance ${serverId} in Scaleway Console, start it on ${zone}/${replacement.id} (or re-attach ${zone}/${initialRoot.id}), and delete ${zone}/${initialRoot.id} only after verifying the app is healthy.`,
              },
            );
          }
          throw new OpsCrewError(
            "PROVIDER_ERROR",
            `Scaleway volume swap response for ${serverId} was lost (${errorMessage(err)}), and inspection found replacement volume ${zone}/${replacement.id} at slot 0 while instance state is "${inspected.state}" (boot not confirmed). Preserved original root volume ${zone}/${initialRoot.id}.`,
            {
              cause: err,
              hint: `Inspect instance ${serverId} in Scaleway Console, confirm it is running on ${zone}/${replacement.id}, and delete ${zone}/${initialRoot.id} only after verifying the app is healthy.`,
            },
          );
        }
        throw new OpsCrewError(
          "PROVIDER_ERROR",
          `Scaleway volume swap for ${serverId} failed (${errorMessage(err)}) and inspection showed unexpected attachments [${describeVolumes(inspected)}] (state "${inspected.state}"). Preserved both ${zone}/${initialRoot.id} and ${zone}/${replacement.id} untouched.`,
          {
            cause: err,
            hint: `Inspect instance ${serverId} in Scaleway Console, ensure the intended root volume is attached at slot 0, and power the instance on.`,
          },
        );
      }

      // 5. Boot and confirm replacement attachment on the running instance before deleting the old root.
      let runningServer: ScalewayServer;
      try {
        await client.serverAction(zone, id, "poweron");
        runningServer = await waitForServerState(zone, id, "running", POWER_TIMEOUT_MS);
      } catch (err) {
        const inspected = await observeSettledServer(zone, id);
        if (
          inspected &&
          inspected.state === "running" &&
          hasSoleRootVolume(inspected, replacement.id)
        ) {
          return finalizeConfirmedRestore(
            zone,
            serverId,
            initialRoot.id,
            replacement.id,
            inspected,
          );
        }
        const stateNote = inspected
          ? `Inspection shows state "${inspected.state}" with attachments [${describeVolumes(inspected)}].`
          : "Re-reading the instance also failed, so its power state is unknown.";
        throw new OpsCrewError(
          "PROVIDER_ERROR",
          `Scaleway power-on for ${serverId} failed or its response was lost (${errorMessage(err)}). ${stateNote} Preserved original root volume ${zone}/${initialRoot.id} beside replacement volume ${zone}/${replacement.id}.`,
          {
            cause: err,
            hint: `Check instance ${serverId} in Scaleway Console, start it if stopped (or re-attach ${zone}/${initialRoot.id} if the restored volume does not boot), and delete ${zone}/${initialRoot.id} only after confirming the instance is healthy.`,
          },
        );
      }

      return finalizeConfirmedRestore(
        zone,
        serverId,
        initialRoot.id,
        replacement.id,
        runningServer,
      );
    },

    async powerOff(serverId: string): Promise<void> {
      const { zone, id } = parseScalewayZonalId(serverId, "server");
      await client.serverAction(zone, id, "poweroff");
      await waitForServerState(zone, id, "stopped", POWER_TIMEOUT_MS);
    },

    async powerOn(serverId: string): Promise<void> {
      const { zone, id } = parseScalewayZonalId(serverId, "server");
      await client.serverAction(zone, id, "poweron");
      await waitForServerState(zone, id, "running", POWER_TIMEOUT_MS);
    },

    async restart(serverId: string): Promise<void> {
      const { zone, id } = parseScalewayZonalId(serverId, "server");
      await client.serverAction(zone, id, "reboot");
    },
  };
}
