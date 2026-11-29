import type { ComputeCatalog, ComputeOffer, ProviderExtras } from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import type { VultrClient, VultrPlan } from "./client";
import {
  BACKUP_PERCENT,
  SNAPSHOT_PER_GB_HOUR,
  SNAPSHOT_PER_GB_MONTH,
  SNAPSHOT_PRICE_AS_OF,
  STATIC_PLANS,
  STATIC_PRICES_AS_OF,
  STATIC_REGIONS,
} from "./static-prices";

/** Regular Cloud Compute shared-CPU plans (`vc2-<n>c-<m>gb`). */
const SHARED_PLAN_ID = /^vc2-\d+c-\d+gb$/;
/** CPU-Optimized Dedicated plans (`voc-c-<n>c-<m>gb-<d>s`). */
const DEDICATED_PLAN_ID = /^voc-c-\d+c-\d+gb/;
/** Vultr monthly cap hours for deriving hourly price if `hourly_cost` is absent. */
const HOURS_PER_MONTH = 672;

export interface VultrCatalogOptions {
  /** Injectable clock for `asOf`. */
  now?: () => Date;
}

/** OpsCrew CPU type of a Vultr plan, or `undefined` when OpsCrew does not offer it. */
function cpuTypeOf(plan: VultrPlan): ComputeOffer["cpuType"] | undefined {
  if (SHARED_PLAN_ID.test(plan.id) && plan.ram >= 1024) return "shared";
  if (DEDICATED_PLAN_ID.test(plan.id) && plan.ram >= 2048) return "dedicated";
  return undefined;
}

function publishedExtras(): ProviderExtras {
  return {
    backupPercent: BACKUP_PERCENT,
    snapshotPerGbMonth: { amount: SNAPSHOT_PER_GB_MONTH, currency: "USD" },
    snapshotPerGbHour: { amount: SNAPSHOT_PER_GB_HOUR, currency: "USD" },
    snapshotRateAsOf: SNAPSHOT_PRICE_AS_OF,
    pricesIncludeVat: false,
    source: "static",
    asOf: STATIC_PRICES_AS_OF,
  };
}

/**
 * Live Vultr catalogue read from `GET /v2/plans`: Cloud Compute Regular Performance (`vc2-*`,
 * shared CPU) and CPU-Optimized Dedicated (`voc-c-*`, dedicated CPU), only in regions where Vultr
 * lists them available. Prices in USD, excluding tax.
 */
export class VultrCatalog implements ComputeCatalog {
  readonly provider = "vultr" as const;
  private readonly now: () => Date;
  private plans?: Promise<VultrPlan[]>;

  constructor(
    private readonly client: VultrClient,
    options: VultrCatalogOptions = {},
  ) {
    this.now = options.now ?? (() => new Date());
  }

  async listOffers(location?: string): Promise<ComputeOffer[]> {
    this.plans ??= this.client.listPlans();
    const plans = await this.plans.catch((error: unknown) => {
      this.plans = undefined;
      throw error;
    });
    const asOf = this.now().toISOString();
    const offers: ComputeOffer[] = [];
    for (const plan of plans) {
      const cpuType = cpuTypeOf(plan);
      if (cpuType === undefined) continue;
      const hourly =
        plan.hourly_cost !== undefined && plan.hourly_cost > 0
          ? plan.hourly_cost
          : Math.round((plan.monthly_cost / HOURS_PER_MONTH) * 10_000) / 10_000;
      for (const region of plan.locations) {
        if (location !== undefined && region !== location) continue;
        offers.push({
          provider: "vultr",
          id: plan.id,
          description:
            cpuType === "dedicated" ? "Optimized Cloud Compute (CPU)" : "Cloud Compute (Regular)",
          vcpus: plan.vcpu_count,
          memoryGb: Math.round((plan.ram / 1024) * 100) / 100,
          diskGb: plan.disk,
          cpuType,
          architecture: "x86",
          location: region,
          monthly: { amount: plan.monthly_cost, currency: "USD" },
          billing: "hourly",
          hourly: { amount: hourly, currency: "USD" },
          pricesIncludeVat: false,
          deprecated: false,
          available: true,
          source: "live",
          asOf,
        });
      }
    }
    return offers;
  }

  async extras(_location: string): Promise<ProviderExtras> {
    return publishedExtras();
  }
}

/**
 * Offline catalogue over the dated `vc2` table in `static-prices.ts` (`source: "static"`) for all
 * Vultr regions OpsCrew maps.
 */
export class StaticVultrCatalog implements ComputeCatalog {
  readonly provider = "vultr" as const;
  readonly asOf = STATIC_PRICES_AS_OF;

  async listOffers(location?: string): Promise<ComputeOffer[]> {
    const offers: ComputeOffer[] = [];
    for (const region of STATIC_REGIONS) {
      if (location !== undefined && region !== location) continue;
      for (const plan of STATIC_PLANS) {
        offers.push({
          provider: "vultr",
          id: plan.id,
          description: "Cloud Compute (Regular)",
          vcpus: plan.vcpus,
          memoryGb: plan.memoryGb,
          diskGb: plan.diskGb,
          cpuType: "shared",
          architecture: "x86",
          location: region,
          monthly: { amount: plan.monthly, currency: "USD" },
          billing: "hourly",
          hourly: { amount: plan.hourly, currency: "USD" },
          pricesIncludeVat: false,
          deprecated: false,
          available: true,
          source: "static",
          asOf: STATIC_PRICES_AS_OF,
        });
      }
    }
    return offers;
  }

  async extras(location: string): Promise<ProviderExtras> {
    if (!STATIC_REGIONS.includes(location)) {
      throw new OpsCrewError(
        "INVALID_INPUT",
        `Unknown Vultr region "${location}" in the offline price table.`,
        { hint: `Choose one of: ${STATIC_REGIONS.join(", ")}.` },
      );
    }
    return publishedExtras();
  }
}
