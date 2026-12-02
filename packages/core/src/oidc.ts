/**
 * GitHub Actions OIDC identity token acquisition, fail-closed JWT claim verification, and opt-in
 * configuration parsers for keyless model API authentication (Feature 053 / Issue #79).
 */
import type { FetchLike } from "@opscrew/contracts";
import { z } from "zod";
import { OpsCrewError } from "./errors";

/** Official GitHub Actions OIDC token issuer. */
export const GITHUB_OIDC_ISSUER = "https://token.actions.githubusercontent.com";

/** Default OIDC audience requested for Anthropic Workload Identity Federation. */
export const DEFAULT_ANTHROPIC_OIDC_AUDIENCE = "https://api.anthropic.com";

/** Default OIDC audience requested for OpenAI Workload Identity Federation. */
export const DEFAULT_OPENAI_OIDC_AUDIENCE = "https://api.openai.com/v1";

/** Default Anthropic API base URL for OIDC token exchange. */
export const DEFAULT_ANTHROPIC_BASE_URL = "https://api.anthropic.com";

/** Maximum accepted clock skew (seconds) for the JWT `nbf` (not-before) claim. */
const CLOCK_SKEW_SECONDS = 60;

/** Callback invoked as soon as any credential or OIDC token is read so the redactor masks it. */
export type SecretRegistrar = (value: string, label?: string) => void;

/** Expected GitHub Actions identity claims that an OIDC JWT must satisfy before exchange. */
export interface GitHubOidcScope {
  /** Expected `owner/repo` (compared case-insensitively). */
  readonly repository: string;
  /** Expected GitHub Environment name (matched against `environment` and `sub`). */
  readonly environment?: string;
  /** Expected Git ref (e.g. `refs/heads/main`, matched against `ref`). */
  readonly ref?: string;
  /** Expected workflow ref (matched against `job_workflow_ref` or `workflow_ref`). */
  readonly workflowRef?: string;
}

const GitHubOidcClaimsSchema = z.looseObject({
  iss: z.string().min(1),
  sub: z.string().min(1),
  aud: z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]),
  exp: z.number().finite(),
  nbf: z.number().finite().optional(),
  repository: z.string().min(1).optional(),
  environment: z.string().min(1).optional(),
  ref: z.string().min(1).optional(),
  job_workflow_ref: z.string().min(1).optional(),
  workflow_ref: z.string().min(1).optional(),
});

/** Validated subset of claims from a GitHub Actions OIDC JWT. */
export type GitHubOidcClaims = z.infer<typeof GitHubOidcClaimsSchema>;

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
  readonly baseUrl: string;
}

/** Parsed opt-in OpenAI Workload Identity Federation settings. */
export interface OpenAIOidcConfig {
  readonly identityProviderId: string;
  readonly serviceAccountId: string;
  readonly audience: string;
  readonly clientId?: string;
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
 * True when any Anthropic Workload Identity Federation variable is set in `env`
 * (`ANTHROPIC_FEDERATION_RULE_ID`, `ANTHROPIC_ORGANIZATION_ID`, `ANTHROPIC_SERVICE_ACCOUNT_ID`,
 * or `ANTHROPIC_OIDC_AUDIENCE`).
 */
export function hasAnthropicOidcConfig(env: Record<string, string | undefined>): boolean {
  return [
    "ANTHROPIC_FEDERATION_RULE_ID",
    "ANTHROPIC_ORGANIZATION_ID",
    "ANTHROPIC_SERVICE_ACCOUNT_ID",
    "ANTHROPIC_OIDC_AUDIENCE",
  ].some((name) => readTrimmed(env, name) !== undefined);
}

/**
 * Resolves Anthropic Workload Identity Federation settings from `env`.
 * Returns `"disabled"` when no Anthropic OIDC variables are set, `"incomplete"` when only part
 * of the configuration or GitHub Actions OIDC environment is present (fail closed), or `"ready"`.
 */
export function resolveAnthropicOidcConfig(
  env: Record<string, string | undefined>,
): OidcConfigResolution<AnthropicOidcConfig> {
  if (!hasAnthropicOidcConfig(env)) return { status: "disabled" };
  const federationRuleId = readTrimmed(env, "ANTHROPIC_FEDERATION_RULE_ID");
  const organizationId = readTrimmed(env, "ANTHROPIC_ORGANIZATION_ID");
  const missing: string[] = [];
  if (federationRuleId === undefined) missing.push("ANTHROPIC_FEDERATION_RULE_ID");
  if (organizationId === undefined) missing.push("ANTHROPIC_ORGANIZATION_ID");
  const gha = hasGitHubOidcRuntimeEnv(env);
  missing.push(...gha.missing);
  if (missing.length > 0 || federationRuleId === undefined || organizationId === undefined) {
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
  const audience = readTrimmed(env, "ANTHROPIC_OIDC_AUDIENCE") ?? DEFAULT_ANTHROPIC_OIDC_AUDIENCE;
  const baseUrl = (readTrimmed(env, "ANTHROPIC_BASE_URL") ?? DEFAULT_ANTHROPIC_BASE_URL).replace(
    /\/+$/,
    "",
  );
  return {
    status: "ready",
    config: {
      federationRuleId,
      organizationId,
      ...(serviceAccountId === undefined ? {} : { serviceAccountId }),
      ...(workspaceId === undefined ? {} : { workspaceId }),
      audience,
      baseUrl,
    },
  };
}

/**
 * True when any OpenAI Workload Identity Federation variable is set in `env`
 * (`OPENAI_IDENTITY_PROVIDER_ID`, `OPENAI_SERVICE_ACCOUNT_ID`, `OPENAI_OIDC_AUDIENCE`,
 * or `OPENAI_OIDC_CLIENT_ID`).
 */
export function hasOpenAIOidcConfig(env: Record<string, string | undefined>): boolean {
  return [
    "OPENAI_IDENTITY_PROVIDER_ID",
    "OPENAI_SERVICE_ACCOUNT_ID",
    "OPENAI_OIDC_AUDIENCE",
    "OPENAI_OIDC_CLIENT_ID",
  ].some((name) => readTrimmed(env, name) !== undefined);
}

/**
 * Resolves OpenAI Workload Identity Federation settings from `env`.
 * Returns `"disabled"` when no OpenAI OIDC variables are set, `"incomplete"` when only part
 * of the configuration or GitHub Actions OIDC environment is present (fail closed), or `"ready"`.
 */
export function resolveOpenAIOidcConfig(
  env: Record<string, string | undefined>,
): OidcConfigResolution<OpenAIOidcConfig> {
  if (!hasOpenAIOidcConfig(env)) return { status: "disabled" };
  const identityProviderId = readTrimmed(env, "OPENAI_IDENTITY_PROVIDER_ID");
  const serviceAccountId = readTrimmed(env, "OPENAI_SERVICE_ACCOUNT_ID");
  const missing: string[] = [];
  if (identityProviderId === undefined) missing.push("OPENAI_IDENTITY_PROVIDER_ID");
  if (serviceAccountId === undefined) missing.push("OPENAI_SERVICE_ACCOUNT_ID");
  const gha = hasGitHubOidcRuntimeEnv(env);
  missing.push(...gha.missing);
  if (missing.length > 0 || identityProviderId === undefined || serviceAccountId === undefined) {
    const needsPermission = gha.missing.length > 0;
    return {
      status: "incomplete",
      missing,
      reason: `OpenAI OIDC federation is partially configured, but ${missing.join(" and ")} ${missing.length > 1 ? "are" : "is"} not set.`,
      hint: needsPermission
        ? "Grant `permissions: { id-token: write }` in your GitHub Actions job and set OPENAI_IDENTITY_PROVIDER_ID and OPENAI_SERVICE_ACCOUNT_ID (or set OPENAI_API_KEY instead)."
        : "Set both OPENAI_IDENTITY_PROVIDER_ID and OPENAI_SERVICE_ACCOUNT_ID (and optionally OPENAI_OIDC_AUDIENCE), or set OPENAI_API_KEY instead.",
    };
  }
  const audience = readTrimmed(env, "OPENAI_OIDC_AUDIENCE") ?? DEFAULT_OPENAI_OIDC_AUDIENCE;
  const clientId = readTrimmed(env, "OPENAI_OIDC_CLIENT_ID");
  return {
    status: "ready",
    config: {
      identityProviderId,
      serviceAccountId,
      audience,
      ...(clientId === undefined ? {} : { clientId }),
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
 * Resolves the expected GitHub Actions repository and scope (environment or workflow/ref) from
 * `env`. Fails closed if either the repository or all scope qualifiers are absent so an OIDC
 * token can never be exchanged without verifying both repository and execution context.
 */
export function resolveExpectedGitHubOidcScope(env: Record<string, string | undefined>):
  | { readonly ok: true; readonly scope: GitHubOidcScope }
  | {
      readonly ok: false;
      readonly reason: string;
      readonly hint: string;
    } {
  const repository =
    readTrimmed(env, "OPSCREW_OIDC_REPOSITORY") ?? readTrimmed(env, "GITHUB_REPOSITORY");
  if (repository === undefined || !/^[^/\s]+\/[^/\s]+$/.test(repository)) {
    return {
      ok: false,
      reason:
        "Cannot verify the GitHub Actions OIDC identity because no repository (OPSCREW_OIDC_REPOSITORY or GITHUB_REPOSITORY) is set.",
      hint: "Run inside GitHub Actions (which sets GITHUB_REPOSITORY) or set OPSCREW_OIDC_REPOSITORY=owner/repo.",
    };
  }
  const explicitEnv = readTrimmed(env, "OPSCREW_OIDC_ENVIRONMENT");
  const explicitRef = readTrimmed(env, "OPSCREW_OIDC_REF");
  const explicitWorkflowRef = readTrimmed(env, "OPSCREW_OIDC_WORKFLOW_REF");
  const hasExplicitScope =
    explicitEnv !== undefined || explicitRef !== undefined || explicitWorkflowRef !== undefined;

  const environment = explicitEnv;
  const ref = explicitRef ?? (hasExplicitScope ? undefined : readTrimmed(env, "GITHUB_REF"));
  const workflowRef =
    explicitWorkflowRef ?? (hasExplicitScope ? undefined : readTrimmed(env, "GITHUB_WORKFLOW_REF"));

  if (environment === undefined && ref === undefined && workflowRef === undefined) {
    return {
      ok: false,
      reason:
        "Cannot verify the GitHub Actions OIDC identity because no environment, ref, or workflow ref is set.",
      hint: "Scope OIDC trust by setting OPSCREW_OIDC_ENVIRONMENT, OPSCREW_OIDC_REF, or OPSCREW_OIDC_WORKFLOW_REF (or run in a GitHub Actions job where GITHUB_REF / GITHUB_WORKFLOW_REF is set).",
    };
  }
  return {
    ok: true,
    scope: {
      repository,
      ...(environment === undefined ? {} : { environment }),
      ...(ref === undefined ? {} : { ref }),
      ...(workflowRef === undefined ? {} : { workflowRef }),
    },
  };
}

/**
 * Checks whether a GitHub OIDC `sub` claim belongs to `expectedRepository` (`owner/repo`).
 * Supports both the classic `repo:owner/repo:...` format and GitHub's immutable-ID format
 * `repo:owner@<id>/repo@<id>:...`.
 */
function subjectMatchesRepository(sub: string, expectedRepository: string): boolean {
  if (!sub.startsWith("repo:")) return false;
  const rest = sub.slice("repo:".length);
  const colonIdx = rest.indexOf(":");
  if (colonIdx <= 0) return false;
  const rawRepo = rest.slice(0, colonIdx);
  const slashIdx = rawRepo.indexOf("/");
  if (slashIdx <= 0 || slashIdx === rawRepo.length - 1) return false;
  const stripImmutableId = (part: string) => {
    const at = part.indexOf("@");
    return at >= 0 ? part.slice(0, at) : part;
  };
  const normalized = `${stripImmutableId(rawRepo.slice(0, slashIdx))}/${stripImmutableId(rawRepo.slice(slashIdx + 1))}`;
  return normalized.toLowerCase() === expectedRepository.toLowerCase();
}

function decodeJwtPayload(token: string): unknown {
  const parts = token.split(".");
  if (parts.length !== 3 || parts.some((part) => part.length === 0)) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "The GitHub OIDC identity token is not a valid three-part JWT.",
    );
  }
  const payloadSegment = parts[1] as string;
  let decoded: string;
  try {
    decoded = Buffer.from(payloadSegment, "base64url").toString("utf8");
  } catch {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "Could not decode the GitHub OIDC identity token payload.",
    );
  }
  try {
    return JSON.parse(decoded);
  } catch {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "The GitHub OIDC identity token payload is not valid JSON.",
    );
  }
}

/**
 * Decodes and validates a GitHub Actions OIDC JWT against the expected issuer, audience,
 * expiration, repository, and environment/ref/workflow scope. Fails closed on any mismatch and
 * never includes the raw JWT in error messages.
 */
export function verifyGitHubOidcJwt(
  token: string,
  expected: {
    readonly audience: string;
    readonly scope: GitHubOidcScope;
    readonly nowSeconds?: number;
  },
): GitHubOidcClaims {
  const rawPayload = decodeJwtPayload(token);
  const parsed = GitHubOidcClaimsSchema.safeParse(rawPayload);
  if (!parsed.success) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "The GitHub OIDC identity token is missing required claims (iss, sub, aud, exp).",
    );
  }
  const claims = parsed.data;
  if (claims.iss !== GITHUB_OIDC_ISSUER) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `Refused OIDC token from unexpected issuer "${claims.iss}" (expected "${GITHUB_OIDC_ISSUER}").`,
    );
  }
  const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!audiences.includes(expected.audience)) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `Refused OIDC token whose audience does not match "${expected.audience}".`,
    );
  }
  const nowSeconds = expected.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (claims.exp <= nowSeconds) {
    throw new OpsCrewError("PHASE_PRECONDITION", "The GitHub OIDC identity token has expired.");
  }
  if (claims.nbf !== undefined && claims.nbf > nowSeconds + CLOCK_SKEW_SECONDS) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "The GitHub OIDC identity token is not valid yet (nbf is in the future).",
    );
  }
  if (
    claims.repository === undefined ||
    claims.repository.toLowerCase() !== expected.scope.repository.toLowerCase()
  ) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `Refused OIDC token for repository "${claims.repository ?? "(missing)"}" (expected "${expected.scope.repository}").`,
    );
  }
  if (!subjectMatchesRepository(claims.sub, expected.scope.repository)) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `Refused OIDC token whose subject does not match repository "${expected.scope.repository}".`,
    );
  }
  if (expected.scope.environment !== undefined) {
    const envMarker = `:environment:${expected.scope.environment}`;
    if (claims.environment !== expected.scope.environment || !claims.sub.includes(envMarker)) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `Refused OIDC token for environment "${claims.environment ?? "(none)"}" (expected "${expected.scope.environment}").`,
      );
    }
  }
  if (expected.scope.ref !== undefined && claims.ref !== expected.scope.ref) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `Refused OIDC token for ref "${claims.ref ?? "(none)"}" (expected "${expected.scope.ref}").`,
    );
  }
  if (expected.scope.workflowRef !== undefined) {
    const actualWorkflowRef = claims.job_workflow_ref ?? claims.workflow_ref;
    if (actualWorkflowRef !== expected.scope.workflowRef) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `Refused OIDC token for workflow "${actualWorkflowRef ?? "(none)"}" (expected "${expected.scope.workflowRef}").`,
      );
    }
  }
  return claims;
}

export interface FetchGitHubOidcTokenOptions {
  readonly env: Record<string, string | undefined>;
  readonly audience: string;
  readonly fetch?: FetchLike;
  /** Called immediately with `ACTIONS_ID_TOKEN_REQUEST_TOKEN` and the returned JWT for redaction. */
  readonly onSecret?: SecretRegistrar;
  readonly now?: () => Date;
}

/**
 * Requests a GitHub Actions OIDC JWT for `audience`, registers both the request token and the
 * returned JWT via `onSecret`, and validates its claims fail-closed before returning.
 */
export async function fetchGitHubOidcToken(
  options: FetchGitHubOidcTokenOptions,
): Promise<{ readonly token: string; readonly claims: GitHubOidcClaims }> {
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

  const scopeCheck = resolveExpectedGitHubOidcScope(options.env);
  if (!scopeCheck.ok) {
    throw new OpsCrewError("PHASE_PRECONDITION", scopeCheck.reason, { hint: scopeCheck.hint });
  }

  const url = requireSecureEndpointUrl(requestUrlRaw, "ACTIONS_ID_TOKEN_REQUEST_URL");
  url.searchParams.set("audience", options.audience);

  const fetchImpl: FetchLike = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
  let response: Response;
  try {
    response = await fetchImpl(url.toString(), {
      method: "GET",
      headers: {
        Authorization: `Bearer ${requestToken}`,
        Accept: "application/json; api-version=2.0",
      },
      redirect: "manual",
    });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new OpsCrewError(
      "PROVIDER_ERROR",
      `Could not reach the GitHub Actions OIDC endpoint: ${detail}`,
    );
  }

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
    body = await response.json();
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
  // Register immediately before validation so no downstream error can leak the raw JWT.
  options.onSecret?.(token, "github-oidc-token");

  const nowSeconds = Math.floor((options.now?.().getTime() ?? Date.now()) / 1000);
  const claims = verifyGitHubOidcJwt(token, {
    audience: options.audience,
    scope: scopeCheck.scope,
    nowSeconds,
  });
  return { token, claims };
}
