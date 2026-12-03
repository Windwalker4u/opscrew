/**
 * OpenAI Workload Identity Federation (GitHub Actions OIDC -> `openai` SDK `WorkloadIdentity`)
 * integration for Feature 053 / Issue #79.
 */
import type { FetchLike } from "@opscrew/contracts";
import {
  DEFAULT_OIDC_FETCH_TIMEOUT_MS,
  fetchGitHubOidcToken,
  type OpenAIOidcConfig,
  type SecretRegistrar,
} from "@opscrew/core";
import type { WorkloadIdentity } from "openai/auth";

/** Official OpenAI OAuth token-exchange endpoint used by `openai/auth` `WorkloadIdentityAuth`. */
export const OPENAI_OIDC_TOKEN_EXCHANGE_URL = "https://auth.openai.com/oauth/token";

export interface OpenAIOidcClientOptions {
  readonly workloadIdentity: WorkloadIdentity;
  readonly fetch: typeof globalThis.fetch;
}

function isOpenAITokenExchangeUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return parsed.origin === "https://auth.openai.com" && parsed.pathname === "/oauth/token";
  } catch {
    return false;
  }
}

async function buildFetchInit(
  input: string | URL | Request,
  init: RequestInit | undefined,
  timeoutMs: number,
  isTokenEndpoint: boolean,
): Promise<{ url: string | URL; init: RequestInit | undefined }> {
  const signal =
    init?.signal ??
    (input instanceof Request ? input.signal : undefined) ??
    (isTokenEndpoint ? AbortSignal.timeout(timeoutMs) : undefined);

  if (!(input instanceof Request)) {
    if (signal === undefined || init?.signal !== undefined) {
      return { url: input, init };
    }
    return { url: input, init: { ...init, signal } };
  }

  const headers = new Headers(input.headers);
  if (init?.headers !== undefined) {
    new Headers(init.headers).forEach((value, key) => {
      headers.set(key, value);
    });
  }
  const body =
    init?.body !== undefined
      ? init.body
      : input.body !== null
        ? await input.clone().arrayBuffer()
        : undefined;
  const merged: RequestInit = {
    method: init?.method ?? input.method,
    headers,
    ...(body === undefined ? {} : { body }),
    redirect: init?.redirect ?? input.redirect,
    ...(signal === undefined ? {} : { signal }),
  };
  return { url: input.url, init: merged };
}

/**
 * Wraps `baseFetch` so any `access_token` returned by OpenAI's workload-identity token endpoint
 * (`https://auth.openai.com/oauth/token`) is registered immediately via `onSecret` before the
 * OpenAI SDK caches or uses it. Preserves `Request` method, headers, and body.
 */
export function wrapOpenAIOidcFetch(
  baseFetch: FetchLike,
  onSecret?: SecretRegistrar,
  timeoutMs = DEFAULT_OIDC_FETCH_TIMEOUT_MS,
): typeof globalThis.fetch {
  return (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const rawUrl =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const isTokenEndpoint = isOpenAITokenExchangeUrl(rawUrl);
    const prepared = await buildFetchInit(input, init, timeoutMs, isTokenEndpoint);
    const response = await baseFetch(prepared.url, prepared.init);
    if (onSecret === undefined || !response.ok || !isTokenEndpoint) return response;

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
 * Each refresh obtains a fresh GitHub Actions OIDC JWT and registers both the GitHub OIDC JWT
 * and the minted OpenAI access token via `onSecret`.
 */
export function createOpenAIOidcClientOptions(options: {
  readonly env: Record<string, string | undefined>;
  readonly config: OpenAIOidcConfig;
  readonly fetch?: FetchLike;
  readonly onSecret?: SecretRegistrar;
  readonly timeoutMs?: number;
}): OpenAIOidcClientOptions {
  const baseFetch: FetchLike = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
  const workloadIdentity: WorkloadIdentity = {
    identityProviderId: options.config.identityProviderId,
    serviceAccountId: options.config.serviceAccountId,
    provider: {
      tokenType: "jwt",
      getToken: async () => {
        const { token } = await fetchGitHubOidcToken({
          env: options.env,
          audience: options.config.audience,
          fetch: baseFetch,
          ...(options.onSecret === undefined ? {} : { onSecret: options.onSecret }),
          ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
        });
        return token;
      },
    },
  };
  return {
    workloadIdentity,
    fetch: wrapOpenAIOidcFetch(baseFetch, options.onSecret, options.timeoutMs),
  };
}
