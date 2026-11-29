import type { ComputeCatalog, ComputeOffer, ProviderExtras } from "@opscrew/contracts";
import type { LinodeClient, LinodeType } from "./client";
import {
  SNAPSHOT_PER_GB_HOUR,
  SNAPSHOT_PER_GB_MONTH,
  STATIC_BACKUP_PERCENT,
  STATIC_LOCATIONS,
  STATIC_PRICES_AS_OF,
  staticLinodeOffers,
} from "./static-prices";

const INCLUDED_CLASSES = new Set(["nanode", "standard", "dedicated"]);

function toOffers(type: LinodeType, locations: readonly string[], asOf: string): ComputeOffer[] {
  if (!INCLUDED_CLASSES.has(type.class) || type.memory < 1024) return [];
  const overrides = new Map((type.region_prices ?? []).map((r) => [r.id, r]));
  const cpuType = type.class === "dedicated" ? "dedicated" : "shared";
  const memoryGb = Math.round((type.memory / 1024) * 10) / 10;
  const diskGb = Math.round(type.disk / 1024);

  return locations.map((location) => {
    const regional = overrides.get(location);
    const monthly = regional?.monthly ?? type.price.monthly;
    const hourly = regional?.hourly ?? type.price.hourly;
    return {
      provider: "linode",
      id: type.id,
      description:
        type.label ?? `${type.id} (${type.vcpus} vCPU, ${memoryGb} GB RAM, ${diskGb} GB SSD)`,
      vcpus: type.vcpus,
      memoryGb,
      diskGb,
      cpuType,
      architecture: "x86",
      location,
      monthly: { amount: monthly, currency: "USD" },
      billing: "hourly",
      hourly: { amount: hourly, currency: "USD" },
      pricesIncludeVat: false,
      deprecated: false,
      available: true,
      source: "live",
      asOf,
    };
  });
}

/** Live Linode pricing catalog backed by public `GET /v4/linode/types`. */
export class LinodeCatalog implements ComputeCatalog {
  readonly provider = "linode" as const;

  constructor(
    private readonly client: LinodeClient,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async listOffers(location?: string): Promise<ComputeOffer[]> {
    const types = await this.client.listTypes();
    const asOf = this.now().toISOString();
    const locations = location !== undefined ? [location] : [...STATIC_LOCATIONS];
    return types.flatMap((type) => toOffers(type, locations, asOf));
  }

  async extras(_location: string): Promise<ProviderExtras> {
    const asOf = this.now().toISOString();
    return {
      backupPercent: STATIC_BACKUP_PERCENT,
      snapshotPerGbMonth: SNAPSHOT_PER_GB_MONTH,
      snapshotPerGbHour: SNAPSHOT_PER_GB_HOUR,
      snapshotRateAsOf: STATIC_PRICES_AS_OF,
      pricesIncludeVat: false,
      source: "live",
      asOf,
    };
  }
}

/** Offline static fallback catalog for Linode. */
export class StaticLinodeCatalog implements ComputeCatalog {
  readonly provider = "linode" as const;

  async listOffers(location?: string): Promise<ComputeOffer[]> {
    return staticLinodeOffers(location);
  }

  async extras(_location: string): Promise<ProviderExtras> {
    return {
      backupPercent: STATIC_BACKUP_PERCENT,
      snapshotPerGbMonth: SNAPSHOT_PER_GB_MONTH,
      snapshotPerGbHour: SNAPSHOT_PER_GB_HOUR,
      snapshotRateAsOf: STATIC_PRICES_AS_OF,
      pricesIncludeVat: false,
      source: "static",
      asOf: STATIC_PRICES_AS_OF,
    };
  }
}
