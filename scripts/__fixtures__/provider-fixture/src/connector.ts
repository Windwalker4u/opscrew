import type {
  ComputeCatalog,
  ComputeOffer,
  CredentialRequirement,
  ProviderConnectorDeps,
  ProviderExtras,
  VpsConnector,
} from "@opscrew/contracts";
import { OpsCrewError, Redactor } from "@opscrew/core";
import {
  BACKUP_PERCENT,
  SNAPSHOT_PER_GB_HOUR,
  SNAPSHOT_PER_GB_MONTH,
  STATIC_LOCATIONS,
  STATIC_PRICES_AS_OF,
  STATIC_SIZE,
} from "./static-prices";

/** The variable that holds a FixtureCloud token. */
export const FIXTURECLOUD_TOKEN_ENV = "FIXTURECLOUD_TOKEN";

/** Where a FixtureCloud token would be created. */
export const FIXTURECLOUD_TOKEN_URL = "https://console.fixturecloud.example/tokens";

/** Credentials OpsCrew would need for FixtureCloud: one token. */
export const FIXTURECLOUD_CREDENTIALS: CredentialRequirement = {
  envVars: [FIXTURECLOUD_TOKEN_ENV],
  description: "A FixtureCloud API token. FixtureCloud is a test fixture, so no token works.",
  scopes: [],
  createUrl: FIXTURECLOUD_TOKEN_URL,
};

/** The static price list as offers, in every location or one. */
export class StaticFixtureCloudCatalog implements ComputeCatalog {
  readonly provider = "fixturecloud" as const;

  async listOffers(location?: string): Promise<ComputeOffer[]> {
    return STATIC_LOCATIONS.filter((where) => location === undefined || where === location).map(
      (where) => ({
        provider: "fixturecloud",
        id: STATIC_SIZE.id,
        description: "Fixture server",
        vcpus: STATIC_SIZE.vcpus,
        memoryGb: STATIC_SIZE.memoryGb,
        diskGb: STATIC_SIZE.diskGb,
        cpuType: "shared",
        architecture: "x86",
        location: where,
        monthly: { amount: STATIC_SIZE.monthly, currency: "EUR" },
        billing: "hourly",
        hourly: { amount: STATIC_SIZE.hourly, currency: "EUR" },
        pricesIncludeVat: false,
        deprecated: false,
        available: true,
        source: "static",
        asOf: STATIC_PRICES_AS_OF,
      }),
    );
  }

  async extras(location: string): Promise<ProviderExtras> {
    if (!STATIC_LOCATIONS.includes(location)) {
      throw new OpsCrewError("INVALID_INPUT", `FixtureCloud has no location "${location}".`, {
        hint: `Choose one of: ${STATIC_LOCATIONS.join(", ")}.`,
      });
    }
    return {
      backupPercent: BACKUP_PERCENT,
      snapshotPerGbMonth: { amount: SNAPSHOT_PER_GB_MONTH, currency: "EUR" },
      snapshotPerGbHour: { amount: SNAPSHOT_PER_GB_HOUR, currency: "EUR" },
      pricesIncludeVat: false,
      source: "static",
      asOf: STATIC_PRICES_AS_OF,
    };
  }
}

/**
 * FixtureCloud's connector: the static price list, and no API. A token is registered with the
 * redactor and counts as configured, but no check passes and there are no servers to reach.
 */
export function fixtureCloudConnector(deps: ProviderConnectorDeps): VpsConnector {
  const token = deps.env[FIXTURECLOUD_TOKEN_ENV]?.trim();
  if (token) (deps.redactor ?? new Redactor()).addLiteral(token, FIXTURECLOUD_TOKEN_ENV);
  return {
    id: "fixturecloud",
    displayName: "FixtureCloud",
    credentials: FIXTURECLOUD_CREDENTIALS,
    configured: Boolean(token),
    servers: undefined,
    catalog: () => new StaticFixtureCloudCatalog(),
    verifyCredentials: async () => ({
      ok: false,
      message: token
        ? "FixtureCloud is a test fixture with no API, so its token can't be checked."
        : `${FIXTURECLOUD_TOKEN_ENV} is not set. FixtureCloud is a test fixture with no API.`,
    }),
  };
}
