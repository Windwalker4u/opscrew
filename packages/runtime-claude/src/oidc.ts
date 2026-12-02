/**
 * Anthropic Workload Identity Federation (RFC 7523 jwt-bearer) token exchange for GitHub Actions
 * OIDC runs (Feature 053 / Issue #79).
 */
import type { FetchLike } from "@opscrew/contracts";
import {
  type AnthropicOidcConfig,
  errorMessage,
  fetchGitHubOidcToken,
  OpsCrewError,
  requireSecureEndpointUrl,
  type SecretRegistrar,
} from "@opscrew/core";
import { z } from "zod";

/** Official RFC 7523 grant type used by `@anthropic-ai/sdk` `oidcFederationProvider`. */
export const ANTHROPIC_JWT_BEARER_GRANT_TYPE = "urn:ietf:params:oauth:grant-type:jwt-bearer";

/** Token exchange path under the Anthropic API base URL. */
export const ANTHROPIC_OAUTH_TOKEN_PATH = "/v1/oauth/token";

/** Required `anthropic-beta` header for Anthropic OIDC federation jwt-bearer exchanges. */
export const ANTHROPIC_FEDERATION_BETA_HEADER = "oauth-2025-04-20,oidc-federation-2026-04-01";

/** Maximum assertion size accepted by Anthropic's token endpoint (16 KiB). */
const MAX_ASSERTION_BYTES = 16 * 1024;

const AnthropicTokenResponseSchema = z.looseObject({
  access_token: z.string().min(1),
  token_type: z.string().optional(),
  expires_in: z.number().finite().positive(),
});

export interface ExchangeAnthropicOidcOptions {
  readonly env: Record<string, string | undefined>;
  readonly config: AnthropicOidcConfig;
  readonly fetch?: FetchLike;
  readonly redact?: (text: string) => string;
  readonly onSecret?: SecretRegistrar;
  readonly now?: () => Date;
}

export interface ExchangedAnthropicToken {
  readonly accessToken: string;
  readonly expiresAt: number;
}

function summarizeErrorBody(rawText: string, redact?: (text: string) => string): string {
  const safe = (text: string) => (redact ? redact(text) : text);
  const trimmed = rawText.trim();
  if (trimmed === "") return "";
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      const parts: string[] = [];
      if (typeof parsed.error === "string" && parsed.error !== "") parts.push(parsed.error);
      if (typeof parsed.error_description === "string" && parsed.error_description !== "") {
        parts.push(parsed.error_description);
      }
      if (parts.length > 0) return safe(parts.join(": "));
    }
  } catch {
    // Non-JSON response body; fall through to clipped redacted summary.
  }
  const clipped = trimmed.length > 300 ? `${trimmed.slice(0, 300)}…` : trimmed;
  return safe(clipped);
}

/**
 * Fetches and verifies the GitHub Actions OIDC JWT (fail closed) and exchanges it at
 * `<baseUrl>/v1/oauth/token` for a short-lived Anthropic OAuth bearer token. Both the GitHub OIDC
 * JWT and the minted Anthropic access token are registered via `onSecret`.
 */
export async function exchangeAnthropicOidcToken(
  options: ExchangeAnthropicOidcOptions,
): Promise<ExchangedAnthropicToken> {
  const { config } = options;
  const baseUrl = requireSecureEndpointUrl(config.baseUrl, "ANTHROPIC_BASE_URL");
  const endpoint = new URL(
    ANTHROPIC_OAUTH_TOKEN_PATH,
    `${baseUrl.origin}${baseUrl.pathname.replace(/\/+$/, "")}/`,
  ).toString();

  const { token: assertion } = await fetchGitHubOidcToken({
    env: options.env,
    audience: config.audience,
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    ...(options.onSecret === undefined ? {} : { onSecret: options.onSecret }),
    ...(options.now === undefined ? {} : { now: options.now }),
  });

  if (Buffer.byteLength(assertion, "utf8") > MAX_ASSERTION_BYTES) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "The GitHub OIDC identity token exceeds Anthropic's 16 KiB assertion limit.",
    );
  }

  const payload: Record<string, string> = {
    grant_type: ANTHROPIC_JWT_BEARER_GRANT_TYPE,
    assertion,
    federation_rule_id: config.federationRuleId,
    organization_id: config.organizationId,
  };
  if (config.serviceAccountId !== undefined) {
    payload.service_account_id = config.serviceAccountId;
  }
  if (config.workspaceId !== undefined) {
    payload.workspace_id = config.workspaceId;
  }

  const fetchImpl: FetchLike = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
  let response: Response;
  try {
    response = await fetchImpl(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "anthropic-beta": ANTHROPIC_FEDERATION_BETA_HEADER,
      },
      body: JSON.stringify(payload),
      redirect: "manual",
    });
  } catch (error) {
    throw new OpsCrewError(
      "PROVIDER_ERROR",
      `Could not reach Anthropic's OIDC token endpoint: ${options.redact ? options.redact(errorMessage(error)) : errorMessage(error)}`,
    );
  }

  if (response.status >= 300 && response.status < 400) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `Refused redirect (HTTP ${response.status}) from Anthropic's OIDC token endpoint.`,
    );
  }

  if (!response.ok) {
    const rawBody = await response.text().catch(() => "");
    const detail = summarizeErrorBody(rawBody, options.redact);
    const workspaceHint =
      response.status === 401 && config.workspaceId === undefined
        ? " If your federation rule spans multiple workspaces, set ANTHROPIC_WORKSPACE_ID."
        : "";
    const hint =
      response.status === 401 || response.status === 403
        ? `Check that your Anthropic federation rule (${config.federationRuleId}) matches this repository and environment/ref in Claude Console -> Settings -> Workload identity.${workspaceHint}`
        : undefined;
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `Anthropic OIDC token exchange failed (HTTP ${response.status})${detail === "" ? "." : `: ${detail}`}`,
      hint === undefined ? undefined : { hint },
    );
  }

  let json: unknown;
  try {
    json = await response.json();
  } catch {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "Anthropic's OIDC token endpoint returned a non-JSON response.",
    );
  }

  const parsed = AnthropicTokenResponseSchema.safeParse(json);
  if (!parsed.success) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "Anthropic's OIDC token endpoint returned an invalid token payload.",
    );
  }
  const { access_token: accessToken, token_type: tokenType, expires_in: expiresIn } = parsed.data;
  if (tokenType !== undefined && tokenType.toLowerCase() !== "bearer") {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `Anthropic's OIDC token endpoint returned unsupported token_type "${tokenType}" (expected Bearer).`,
    );
  }

  options.onSecret?.(accessToken, "anthropic-oidc-access-token");

  const nowSeconds = Math.floor((options.now?.().getTime() ?? Date.now()) / 1000);
  return {
    accessToken,
    expiresAt: nowSeconds + expiresIn,
  };
}
