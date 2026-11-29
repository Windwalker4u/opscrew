import type {
  ComputeCatalog,
  CredentialCheck,
  CredentialRequirement,
  ProviderConnectorDeps,
  VpsConnector,
} from "@opscrew/contracts";
import { errorText, Redactor } from "@opscrew/core";
import { StaticVultrCatalog, VultrCatalog } from "./catalog";
import {
  VULTR_API_KEY_ENV,
  VULTR_CREDENTIALS_HINT,
  VULTR_TOKEN_URL,
  type VultrAccount,
  VultrClient,
} from "./client";
import { vultrFirewallApi } from "./firewalls";
import { vultrServerApi } from "./servers";

/** Credentials OpsCrew needs for Vultr: one API key with IP Access Control configured. */
export const VULTR_CREDENTIALS: CredentialRequirement = {
  envVars: [VULTR_API_KEY_ENV],
  description:
    "A Vultr API key created in Account → API with your machine's IP (or Allow All IPv4/IPv6 for CI) enabled under Access Control.",
  scopes: ["provisioning", "subscriptions", "subscriptions_view", "firewall"],
  createUrl: VULTR_TOKEN_URL,
};

/** The Vultr connector plus direct access to its typed client. */
export interface VultrConnector extends VpsConnector {
  readonly id: "vultr";
  readonly client: VultrClient | undefined;
}

/**
 * Creates the Vultr connector: credential check (`GET /v2/account`), live (or dated static)
 * catalogue, instance/snapshot API, and stateful Cloud Firewall adapter (ADR 0029 D8).
 */
export function vultrConnector(deps: ProviderConnectorDeps): VultrConnector {
  const redactor = deps.redactor ?? new Redactor();
  const apiKey = deps.env[VULTR_API_KEY_ENV]?.trim();
  if (apiKey) redactor.addLiteral(apiKey, VULTR_API_KEY_ENV);
  const now = deps.now ?? (() => new Date());
  const client =
    apiKey === undefined || apiKey === ""
      ? undefined
      : new VultrClient({
          apiKey,
          ...(deps.fetch && { fetch: deps.fetch }),
          ...(deps.version && { version: deps.version }),
          ...(deps.sleep && { sleep: deps.sleep }),
          now: () => now().getTime(),
        });

  let catalog: ComputeCatalog | undefined;

  return {
    id: "vultr",
    displayName: "Vultr",
    credentials: VULTR_CREDENTIALS,
    configured: client !== undefined,
    client,
    servers: client === undefined ? undefined : vultrServerApi(client),
    firewalls: client === undefined ? undefined : vultrFirewallApi(client),
    catalog: () => {
      catalog ??=
        client === undefined
          ? new StaticVultrCatalog()
          : new VultrCatalog(client, deps.now ? { now: deps.now } : {});
      return catalog;
    },
    async verifyCredentials(): Promise<CredentialCheck> {
      if (client === undefined) {
        return {
          ok: false,
          message: `${VULTR_API_KEY_ENV} is not set. ${VULTR_CREDENTIALS_HINT}`,
        };
      }
      let account: VultrAccount;
      try {
        account = await client.getAccount();
      } catch (error) {
        const message = errorText(error, "Could not check the Vultr API key.");
        return { ok: false, message: redactor.redact(message) };
      }
      const identity = account.name?.trim() || undefined;
      return redactor.redactDeep({
        ok: true,
        ...(identity === undefined ? {} : { identity }),
        message: identity
          ? `The Vultr API key works (account: ${identity}).`
          : "The Vultr API key works.",
      });
    },
  };
}
