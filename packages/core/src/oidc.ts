/**
 * GitHub Actions OIDC identity token acquisition and opt-in configuration parsers for keyless
 * model API authentication (Feature 053 / Issue #79).
 */
import type { FetchLike } from "@opscrew/contracts";
import { z } from "zod";
import { OpsCrewError } from "./errors";
import { fetchText } from "./http";

/** Fixed OIDC audience requested for Anthropic Workload Identity Federation. */
export const ANTHROPIC_OIDC_AUDIENCE = "https://api.anthropic.com";

/** Basename prefix for temporary Anthropic OIDC identity token files (denied by `isSecretPath`). */
export const ANTHROPIC_IDENTITY_TOKEN_FILE_PREFIX = "opscrew-anthropic-oidc-";

/** Basename prefix for per-phase Claude Code federation cache directories (denied by `isSecretPath`). */
export const ANTHROPIC_FEDERATION_CACHE_DIR_PREFIX = "opscrew-anthropic-oidc-cache-";

/** Default timeout (ms) for GitHub Actions OIDC identity token requests. */
export const DEFAULT_OIDC_FETCH_TIMEOUT_MS = 30_000;

/** Callback invoked as soon as any credential or OIDC token is read so the redactor masks it. */
export type SecretRegistrar = (value: string, label?: string) => void;

const GitHubOidcResponseSchema = z.object({
  value: z.string().min(1),
});

/** Parsed opt-in Anthropic Workload Identity Federation settings. */
export interface AnthropicOidcConfig {
  readonly federationRuleId: string;
  readonly organizationId: string;
  readonly serviceAccountId?: string;
  readonly workspaceId?: string;
  readonly audience: string;
}

/** Parsed opt-in OpenAI Workload Identity Federation settings. */
export interface OpenAIOidcConfig {
  readonly identityProviderId: string;
  readonly serviceAccountId: string;
  readonly audience: string;
}

export type OidcConfigResolution<T> =
  | { readonly status: "disabled" }
  | {
      readonly status: "incomplete";
      readonly missing: readonly string[];
      readonly reason: string;
      readonly hint: string;
    }
  | { readonly status: "ready"; readonly config: T };

function readTrimmed(env: Record<string, string | undefined>, name: string): string | undefined {
  const value = env[name]?.trim();
  return value === undefined || value === "" ? undefined : value;
}

function hasGitHubOidcRuntimeEnv(env: Record<string, string | undefined>): {
  ok: boolean;
  missing: string[];
} {
  const missing: string[] = [];
  if (readTrimmed(env, "ACTIONS_ID_TOKEN_REQUEST_URL") === undefined) {
    missing.push("ACTIONS_ID_TOKEN_REQUEST_URL");
  }
  if (readTrimmed(env, "ACTIONS_ID_TOKEN_REQUEST_TOKEN") === undefined) {
    missing.push("ACTIONS_ID_TOKEN_REQUEST_TOKEN");
  }
  return { ok: missing.length === 0, missing };
}

/**
 * True when both required Anthropic Workload Identity Federation variables
 * (`ANTHROPIC_FEDERATION_RULE_ID` and `ANTHROPIC_ORGANIZATION_ID`) are set in `env`, matching
 * Claude Code's native federation trigger. A stray `ANTHROPIC_ORGANIZATION_ID` alone does not
 * select Claude over another configured runtime.
 */
export function hasAnthropicOidcConfig(env: Record<string, string | undefined>): boolean {
  return (
    readTrimmed(env, "ANTHROPIC_FEDERATION_RULE_ID") !== undefined &&
    readTrimmed(env, "ANTHROPIC_ORGANIZATION_ID") !== undefined
  );
}

/**
 * Resolves Anthropic Workload Identity Federation settings from `env`.
 * Returns `"disabled"` when `ANTHROPIC_FEDERATION_RULE_ID` is not set (so a stray
 * `ANTHROPIC_ORGANIZATION_ID` alone does not enable OIDC), `"incomplete"` when federation is
 * partially configured or GitHub Actions OIDC environment variables are missing, or `"ready"`.
 */
export function resolveAnthropicOidcConfig(
  env: Record<string, string | undefined>,
): OidcConfigResolution<AnthropicOidcConfig> {
  const federationRuleId = readTrimmed(env, "ANTHROPIC_FEDERATION_RULE_ID");
  if (federationRuleId === undefined) return { status: "disabled" };
  const organizationId = readTrimmed(env, "ANTHROPIC_ORGANIZATION_ID");
  const missing: string[] = [];
  if (organizationId === undefined) missing.push("ANTHROPIC_ORGANIZATION_ID");
  const gha = hasGitHubOidcRuntimeEnv(env);
  missing.push(...gha.missing);
  if (missing.length > 0 || organizationId === undefined) {
    const needsPermission = gha.missing.length > 0;
    return {
      status: "incomplete",
      missing,
      reason: `Anthropic OIDC federation is partially configured, but ${missing.join(" and ")} ${missing.length > 1 ? "are" : "is"} not set.`,
      hint: needsPermission
        ? "Grant `permissions: { id-token: write }` in your GitHub Actions job and set ANTHROPIC_ORGANIZATION_ID and ANTHROPIC_FEDERATION_RULE_ID (or set ANTHROPIC_API_KEY instead)."
        : "Set both ANTHROPIC_ORGANIZATION_ID and ANTHROPIC_FEDERATION_RULE_ID (and optionally ANTHROPIC_SERVICE_ACCOUNT_ID and ANTHROPIC_WORKSPACE_ID), or set ANTHROPIC_API_KEY instead.",
    };
  }
  const serviceAccountId = readTrimmed(env, "ANTHROPIC_SERVICE_ACCOUNT_ID");
  const workspaceId = readTrimmed(env, "ANTHROPIC_WORKSPACE_ID");
  return {
    status: "ready",
    config: {
      federationRuleId,
      organizationId,
      ...(serviceAccountId === undefined ? {} : { serviceAccountId }),
      ...(workspaceId === undefined ? {} : { workspaceId }),
      audience: ANTHROPIC_OIDC_AUDIENCE,
    },
  };
}

/**
 * True when both OpenAI Workload Identity Federation identifiers
 * (`OPENAI_IDENTITY_PROVIDER_ID` and `OPENAI_SERVICE_ACCOUNT_ID`) are set in `env`. A stray
 * `OPENAI_WIF_AUDIENCE` alone does not select OpenAI over another configured runtime (such as
 * Gemini or an OpenAI-compatible server), while {@link resolveOpenAIOidcConfig} still reports
 * partial configurations when OpenAI is selected explicitly.
 */
export function hasOpenAIOidcConfig(env: Record<string, string | undefined>): boolean {
  return (
    readTrimmed(env, "OPENAI_IDENTITY_PROVIDER_ID") !== undefined &&
    readTrimmed(env, "OPENAI_SERVICE_ACCOUNT_ID") !== undefined
  );
}

/**
 * Resolves OpenAI Workload Identity Federation settings from `env`.
 * Returns `"disabled"` when no OpenAI OIDC variables are set, `"incomplete"` when any required
 * variable (`OPENAI_IDENTITY_PROVIDER_ID`, `OPENAI_SERVICE_ACCOUNT_ID`, `OPENAI_WIF_AUDIENCE`)
 * or GitHub Actions OIDC environment variable is missing (fail closed), or `"ready"`.
 */
export function resolveOpenAIOidcConfig(
  env: Record<string, string | undefined>,
): OidcConfigResolution<OpenAIOidcConfig> {
  const anySet = [
    "OPENAI_IDENTITY_PROVIDER_ID",
    "OPENAI_SERVICE_ACCOUNT_ID",
    "OPENAI_WIF_AUDIENCE",
  ].some((name) => readTrimmed(env, name) !== undefined);
  if (!anySet) return { status: "disabled" };
  const identityProviderId = readTrimmed(env, "OPENAI_IDENTITY_PROVIDER_ID");
  const serviceAccountId = readTrimmed(env, "OPENAI_SERVICE_ACCOUNT_ID");
  const audience = readTrimmed(env, "OPENAI_WIF_AUDIENCE");
  const missing: string[] = [];
  if (identityProviderId === undefined) missing.push("OPENAI_IDENTITY_PROVIDER_ID");
  if (serviceAccountId === undefined) missing.push("OPENAI_SERVICE_ACCOUNT_ID");
  if (audience === undefined) missing.push("OPENAI_WIF_AUDIENCE");
  const gha = hasGitHubOidcRuntimeEnv(env);
  missing.push(...gha.missing);
  if (
    missing.length > 0 ||
    identityProviderId === undefined ||
    serviceAccountId === undefined ||
    audience === undefined
  ) {
    const needsPermission = gha.missing.length > 0;
    return {
      status: "incomplete",
      missing,
      reason: `OpenAI OIDC federation is partially configured, but ${missing.join(" and ")} ${missing.length > 1 ? "are" : "is"} not set.`,
      hint: needsPermission
        ? "Grant `permissions: { id-token: write }` in your GitHub Actions job and set OPENAI_IDENTITY_PROVIDER_ID, OPENAI_SERVICE_ACCOUNT_ID and OPENAI_WIF_AUDIENCE (or set OPENAI_API_KEY instead)."
        : "Set OPENAI_IDENTITY_PROVIDER_ID, OPENAI_SERVICE_ACCOUNT_ID and OPENAI_WIF_AUDIENCE (matching your OpenAI Workload Identity Provider's configured audience), or set OPENAI_API_KEY instead.",
    };
  }
  return {
    status: "ready",
    config: {
      identityProviderId,
      serviceAccountId,
      audience,
    },
  };
}

/**
 * Ensures an OIDC or token-exchange endpoint URL uses HTTPS (allowing plain HTTP only on loopback
 * hosts `localhost`, `127.0.0.1`, or `::1` for local tests) and carries no embedded credentials.
 */
export function requireSecureEndpointUrl(rawUrl: string, label: string): URL {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new OpsCrewError("INVALID_INPUT", `${label} is not a valid URL.`);
  }
  if (url.username !== "" || url.password !== "") {
    throw new OpsCrewError("INVALID_INPUT", `${label} must not contain embedded credentials.`);
  }
  if (url.protocol === "https:") return url;
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (
    url.protocol === "http:" &&
    (host === "localhost" || host === "127.0.0.1" || host === "::1")
  ) {
    return url;
  }
  throw new OpsCrewError(
    "INVALID_INPUT",
    `Refusing to send OIDC credentials over a non-HTTPS ${label}.`,
    { hint: "Use an https:// endpoint." },
  );
}

/**
 * Refuses OIDC federation when a custom API base URL (`ANTHROPIC_BASE_URL`, `OPENAI_BASE_URL`)
 * points anywhere other than `https://<expectedHost>` on the default HTTPS port without embedded
 * credentials, so federated tokens are never sent to a third-party gateway or proxy. Never echoes
 * the raw URL value (which may contain embedded credentials).
 */
export function validateOidcBaseUrl(
  rawBaseUrl: string | undefined,
  expectedHost: string,
  providerLabel: string,
  envVarName: string,
): string | undefined {
  const trimmed = rawBaseUrl?.trim();
  if (trimmed === undefined || trimmed === "") return undefined;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return `Refusing to use ${providerLabel} OIDC federation with an invalid ${envVarName}.`;
  }
  const hasNonDefaultPort = parsed.port !== "" && parsed.port !== "443";
  if (
    parsed.protocol !== "https:" ||
    parsed.hostname.toLowerCase() !== expectedHost.toLowerCase() ||
    hasNonDefaultPort ||
    parsed.username !== "" ||
    parsed.password !== ""
  ) {
    return `Refusing to use ${providerLabel} OIDC federation with ${envVarName}: federated ${providerLabel} tokens may only be sent to https://${expectedHost} (default port, no embedded credentials).`;
  }
  return undefined;
}

export interface FetchGitHubOidcTokenOptions {
  readonly env: Record<string, string | undefined>;
  readonly audience: string;
  readonly fetch?: FetchLike;
  /** Called immediately with `ACTIONS_ID_TOKEN_REQUEST_TOKEN` and the returned JWT for redaction. */
  readonly onSecret?: SecretRegistrar;
  /** Timeout in milliseconds for the OIDC token request (default 30 s). */
  readonly timeoutMs?: number;
}

/**
 * Requests a GitHub Actions OIDC JWT for `audience`, registers both the request token and the
 * returned JWT via `onSecret`, and validates the response shape (`{ value }`) with Zod.
 */
export async function fetchGitHubOidcToken(
  options: FetchGitHubOidcTokenOptions,
): Promise<{ readonly token: string }> {
  const requestUrlRaw = readTrimmed(options.env, "ACTIONS_ID_TOKEN_REQUEST_URL");
  const requestToken = readTrimmed(options.env, "ACTIONS_ID_TOKEN_REQUEST_TOKEN");
  if (requestToken !== undefined) {
    options.onSecret?.(requestToken, "ACTIONS_ID_TOKEN_REQUEST_TOKEN");
  }
  if (requestUrlRaw === undefined || requestToken === undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "GitHub Actions OIDC token endpoint variables (ACTIONS_ID_TOKEN_REQUEST_URL and ACTIONS_ID_TOKEN_REQUEST_TOKEN) are not set.",
      {
        hint: "Grant `permissions: { id-token: write }` on the GitHub Actions job that runs OpsCrew.",
      },
    );
  }

  const url = requireSecureEndpointUrl(requestUrlRaw, "ACTIONS_ID_TOKEN_REQUEST_URL");
  url.searchParams.set("audience", options.audience);

  const response = await fetchText(
    options.fetch,
    url.toString(),
    {
      method: "GET",
      headers: {
        Authorization: `Bearer ${requestToken}`,
        Accept: "application/json; api-version=2.0",
      },
      redirect: "manual",
    },
    {
      service: "GitHub Actions OIDC endpoint",
      what: "request an OIDC identity token",
      write: false,
      timeoutMs: options.timeoutMs ?? DEFAULT_OIDC_FETCH_TIMEOUT_MS,
    },
  );

  if (response.status >= 300 && response.status < 400) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `Refused redirect (HTTP ${response.status}) from the GitHub Actions OIDC endpoint.`,
    );
  }
  if (!response.ok) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `GitHub Actions OIDC endpoint returned HTTP ${response.status}.`,
      {
        hint: "Verify that the workflow job grants `permissions: { id-token: write }`.",
      },
    );
  }

  let body: unknown;
  try {
    body = JSON.parse(response.text);
  } catch {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "GitHub Actions OIDC endpoint returned a non-JSON response.",
    );
  }
  const parsed = GitHubOidcResponseSchema.safeParse(body);
  if (!parsed.success) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "GitHub Actions OIDC endpoint response did not include a token value.",
    );
  }

  const token = parsed.data.value;
  options.onSecret?.(token, "github-oidc-token");
  return { token };
}
