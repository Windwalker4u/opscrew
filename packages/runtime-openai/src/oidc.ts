/**
 * OpenAI Workload Identity Federation (GitHub Actions OIDC -> `openai` SDK `WorkloadIdentity`)
 * integration for Feature 053 / Issue #79.
 */
import type { FetchLike } from "@opscrew/contracts";
import { fetchGitHubOidcToken, type OpenAIOidcConfig, type SecretRegistrar } from "@opscrew/core";
import type { WorkloadIdentity } from "openai/auth";

/** Official OpenAI OAuth token-exchange endpoint used by `openai/auth` `WorkloadIdentityAuth`. */
export const OPENAI_OIDC_TOKEN_EXCHANGE_URL = "https://auth.openai.com/oauth/token";

export interface OpenAIOidcClientOptions {
  readonly workloadIdentity: WorkloadIdentity;
  readonly fetch: typeof globalThis.fetch;
}

/**
 * Wraps `baseFetch` so any `access_token` returned by OpenAI's workload-identity token endpoint
 * (`https://auth.openai.com/oauth/token`) is registered immediately via `onSecret` before the
 * OpenAI SDK caches or uses it.
 */
export function wrapOpenAIOidcFetch(
  baseFetch: FetchLike,
  onSecret?: SecretRegistrar,
): typeof globalThis.fetch {
  return (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const rawUrl =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const response = await baseFetch(
      typeof input === "string" || input instanceof URL ? input : input.url,
      init,
    );
    if (onSecret === undefined || !response.ok) return response;

    let isTokenEndpoint = false;
    try {
      const parsed = new URL(rawUrl);
      isTokenEndpoint =
        parsed.origin === "https://auth.openai.com" && parsed.pathname === "/oauth/token";
    } catch {
      isTokenEndpoint = false;
    }
    if (!isTokenEndpoint) return response;

    const bytes = await response.arrayBuffer();
    try {
      const text = new TextDecoder().decode(bytes);
      const parsed = JSON.parse(text) as Record<string, unknown>;
      if (
        typeof parsed === "object" &&
        parsed !== null &&
        typeof parsed.access_token === "string" &&
        parsed.access_token.trim() !== ""
      ) {
        onSecret(parsed.access_token, "openai-oidc-access-token");
      }
    } catch {
      // Leave response validation to the OpenAI SDK's WorkloadIdentityAuth.
    }

    return new Response(bytes, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  }) as typeof globalThis.fetch;
}

/**
 * Builds the `workloadIdentity` and token-redacting `fetch` options for `new OpenAI(...)`.
 * Each refresh obtains a fresh GitHub Actions OIDC JWT, validates its claims fail-closed, and
 * registers both the GitHub OIDC JWT and the minted OpenAI access token via `onSecret`.
 */
export function createOpenAIOidcClientOptions(options: {
  readonly env: Record<string, string | undefined>;
  readonly config: OpenAIOidcConfig;
  readonly fetch?: FetchLike;
  readonly onSecret?: SecretRegistrar;
  readonly now?: () => Date;
}): OpenAIOidcClientOptions {
  const baseFetch: FetchLike = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
  const workloadIdentity: WorkloadIdentity = {
    identityProviderId: options.config.identityProviderId,
    serviceAccountId: options.config.serviceAccountId,
    ...(options.config.clientId === undefined ? {} : { clientId: options.config.clientId }),
    provider: {
      tokenType: "jwt",
      getToken: async () => {
        const { token } = await fetchGitHubOidcToken({
          env: options.env,
          audience: options.config.audience,
          fetch: baseFetch,
          ...(options.onSecret === undefined ? {} : { onSecret: options.onSecret }),
          ...(options.now === undefined ? {} : { now: options.now }),
        });
        return token;
      },
    },
  };
  return {
    workloadIdentity,
    fetch: wrapOpenAIOidcFetch(baseFetch, options.onSecret),
  };
}
