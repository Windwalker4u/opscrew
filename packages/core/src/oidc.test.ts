import { describe, expect, it } from "vitest";
import {
  DEFAULT_ANTHROPIC_OIDC_AUDIENCE,
  DEFAULT_OPENAI_OIDC_AUDIENCE,
  fetchGitHubOidcToken,
  GITHUB_OIDC_ISSUER,
  hasAnthropicOidcConfig,
  hasOpenAIOidcConfig,
  requireSecureEndpointUrl,
  resolveAnthropicOidcConfig,
  resolveExpectedGitHubOidcScope,
  resolveOpenAIOidcConfig,
  verifyGitHubOidcJwt,
} from "./oidc";
import { Redactor } from "./redact";

function makeJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const sig = Buffer.from("fake-signature-material-for-unit-tests").toString("base64url");
  return `${header}.${body}.${sig}`;
}

const NOW_SECONDS = 1_800_000_000;
const NOW = () => new Date(NOW_SECONDS * 1000);

function validClaims(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    iss: GITHUB_OIDC_ISSUER,
    sub: "repo:acme/shop:environment:production",
    aud: DEFAULT_ANTHROPIC_OIDC_AUDIENCE,
    exp: NOW_SECONDS + 300,
    nbf: NOW_SECONDS - 10,
    repository: "acme/shop",
    environment: "production",
    ref: "refs/heads/main",
    job_workflow_ref: "acme/shop/.github/workflows/opscrew.yml@refs/heads/main",
    ...overrides,
  };
}

describe("OIDC provider config resolution", () => {
  it("reports disabled, incomplete, and ready for Anthropic OIDC", () => {
    expect(hasAnthropicOidcConfig({})).toBe(false);
    expect(resolveAnthropicOidcConfig({})).toEqual({ status: "disabled" });

    const partial = resolveAnthropicOidcConfig({
      ANTHROPIC_FEDERATION_RULE_ID: "fdrl_123",
    });
    expect(partial.status).toBe("incomplete");
    if (partial.status === "incomplete") {
      expect(partial.missing).toEqual([
        "ANTHROPIC_ORGANIZATION_ID",
        "ACTIONS_ID_TOKEN_REQUEST_URL",
        "ACTIONS_ID_TOKEN_REQUEST_TOKEN",
      ]);
      expect(partial.hint).toContain("id-token: write");
    }

    const ready = resolveAnthropicOidcConfig({
      ANTHROPIC_FEDERATION_RULE_ID: "fdrl_123",
      ANTHROPIC_ORGANIZATION_ID: "org-uuid-1",
      ANTHROPIC_SERVICE_ACCOUNT_ID: "svac_456",
      ANTHROPIC_WORKSPACE_ID: "wrkspc_789",
      ACTIONS_ID_TOKEN_REQUEST_URL: "https://token.actions.example/id",
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: "gha-request-token-value",
    });
    expect(ready).toEqual({
      status: "ready",
      config: {
        federationRuleId: "fdrl_123",
        organizationId: "org-uuid-1",
        serviceAccountId: "svac_456",
        workspaceId: "wrkspc_789",
        audience: DEFAULT_ANTHROPIC_OIDC_AUDIENCE,
        baseUrl: "https://api.anthropic.com",
      },
    });
  });

  it("reports disabled, incomplete, and ready for OpenAI OIDC", () => {
    expect(hasOpenAIOidcConfig({})).toBe(false);
    expect(resolveOpenAIOidcConfig({})).toEqual({ status: "disabled" });

    const partial = resolveOpenAIOidcConfig({
      OPENAI_IDENTITY_PROVIDER_ID: "idp_123",
    });
    expect(partial.status).toBe("incomplete");
    if (partial.status === "incomplete") {
      expect(partial.missing).toEqual([
        "OPENAI_SERVICE_ACCOUNT_ID",
        "ACTIONS_ID_TOKEN_REQUEST_URL",
        "ACTIONS_ID_TOKEN_REQUEST_TOKEN",
      ]);
    }

    const ready = resolveOpenAIOidcConfig({
      OPENAI_IDENTITY_PROVIDER_ID: "idp_123",
      OPENAI_SERVICE_ACCOUNT_ID: "sa_456",
      OPENAI_OIDC_CLIENT_ID: "cli_789",
      ACTIONS_ID_TOKEN_REQUEST_URL: "https://token.actions.example/id",
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: "gha-request-token-value",
    });
    expect(ready).toEqual({
      status: "ready",
      config: {
        identityProviderId: "idp_123",
        serviceAccountId: "sa_456",
        audience: DEFAULT_OPENAI_OIDC_AUDIENCE,
        clientId: "cli_789",
      },
    });
  });
});

describe("requireSecureEndpointUrl", () => {
  it("allows https and loopback http, and rejects remote http or embedded credentials", () => {
    expect(requireSecureEndpointUrl("https://api.anthropic.com", "base URL").protocol).toBe(
      "https:",
    );
    expect(requireSecureEndpointUrl("http://127.0.0.1:8080/token", "test URL").hostname).toBe(
      "127.0.0.1",
    );
    expect(() => requireSecureEndpointUrl("http://evil.example/token", "endpoint")).toThrow(
      /non-HTTPS/i,
    );
    expect(() =>
      requireSecureEndpointUrl("https://user:pass@api.anthropic.com", "endpoint"),
    ).toThrow(/embedded credentials/i);
  });
});

describe("resolveExpectedGitHubOidcScope", () => {
  it("fails closed without a repository or without any scope qualifier", () => {
    expect(resolveExpectedGitHubOidcScope({}).ok).toBe(false);
    expect(resolveExpectedGitHubOidcScope({ GITHUB_REPOSITORY: "acme/shop" }).ok).toBe(false);
    expect(
      resolveExpectedGitHubOidcScope({
        GITHUB_REPOSITORY: "acme/shop",
        GITHUB_REF: "refs/heads/main",
      }),
    ).toEqual({
      ok: true,
      scope: { repository: "acme/shop", ref: "refs/heads/main" },
    });
    expect(
      resolveExpectedGitHubOidcScope({
        GITHUB_REPOSITORY: "acme/shop",
        GITHUB_REF: "refs/heads/main",
        OPSCREW_OIDC_ENVIRONMENT: "production",
      }),
    ).toEqual({
      ok: true,
      scope: { repository: "acme/shop", environment: "production" },
    });
  });
});

describe("verifyGitHubOidcJwt", () => {
  it("accepts matching standard and immutable-ID GitHub subjects", () => {
    const standard = makeJwt(validClaims());
    expect(
      verifyGitHubOidcJwt(standard, {
        audience: DEFAULT_ANTHROPIC_OIDC_AUDIENCE,
        scope: { repository: "Acme/Shop", environment: "production" },
        nowSeconds: NOW_SECONDS,
      }).repository,
    ).toBe("acme/shop");

    const immutable = makeJwt(
      validClaims({
        sub: "repo:acme@111/shop@222:environment:production",
        aud: [DEFAULT_ANTHROPIC_OIDC_AUDIENCE, "other"],
      }),
    );
    expect(
      verifyGitHubOidcJwt(immutable, {
        audience: DEFAULT_ANTHROPIC_OIDC_AUDIENCE,
        scope: { repository: "acme/shop", environment: "production" },
        nowSeconds: NOW_SECONDS,
      }).sub,
    ).toContain("acme@111/shop@222");
  });

  it("fails closed on mismatched issuer, audience, expiry, repository, environment, ref, or workflow", () => {
    const scope = { repository: "acme/shop", environment: "production" };
    expect(() =>
      verifyGitHubOidcJwt(makeJwt(validClaims({ iss: "https://evil.example" })), {
        audience: DEFAULT_ANTHROPIC_OIDC_AUDIENCE,
        scope,
        nowSeconds: NOW_SECONDS,
      }),
    ).toThrow(/unexpected issuer/i);

    expect(() =>
      verifyGitHubOidcJwt(makeJwt(validClaims({ aud: "https://other.example" })), {
        audience: DEFAULT_ANTHROPIC_OIDC_AUDIENCE,
        scope,
        nowSeconds: NOW_SECONDS,
      }),
    ).toThrow(/audience/i);

    expect(() =>
      verifyGitHubOidcJwt(makeJwt(validClaims({ exp: NOW_SECONDS - 1 })), {
        audience: DEFAULT_ANTHROPIC_OIDC_AUDIENCE,
        scope,
        nowSeconds: NOW_SECONDS,
      }),
    ).toThrow(/expired/i);

    expect(() =>
      verifyGitHubOidcJwt(makeJwt(validClaims({ repository: "other/repo" })), {
        audience: DEFAULT_ANTHROPIC_OIDC_AUDIENCE,
        scope,
        nowSeconds: NOW_SECONDS,
      }),
    ).toThrow(/repository/i);

    expect(() =>
      verifyGitHubOidcJwt(makeJwt(validClaims({ sub: "repo:other/repo:environment:production" })), {
        audience: DEFAULT_ANTHROPIC_OIDC_AUDIENCE,
        scope,
        nowSeconds: NOW_SECONDS,
      }),
    ).toThrow(/subject/i);

    expect(() =>
      verifyGitHubOidcJwt(
        makeJwt(validClaims({ environment: "staging", sub: "repo:acme/shop:environment:staging" })),
        {
          audience: DEFAULT_ANTHROPIC_OIDC_AUDIENCE,
          scope,
          nowSeconds: NOW_SECONDS,
        },
      ),
    ).toThrow(/environment/i);

    expect(() =>
      verifyGitHubOidcJwt(makeJwt(validClaims({ ref: "refs/heads/feature" })), {
        audience: DEFAULT_ANTHROPIC_OIDC_AUDIENCE,
        scope: { repository: "acme/shop", ref: "refs/heads/main" },
        nowSeconds: NOW_SECONDS,
      }),
    ).toThrow(/ref/i);

    expect(() =>
      verifyGitHubOidcJwt(
        makeJwt(
          validClaims({
            job_workflow_ref: "acme/shop/.github/workflows/other.yml@refs/heads/main",
          }),
        ),
        {
          audience: DEFAULT_ANTHROPIC_OIDC_AUDIENCE,
          scope: {
            repository: "acme/shop",
            workflowRef: "acme/shop/.github/workflows/opscrew.yml@refs/heads/main",
          },
          nowSeconds: NOW_SECONDS,
        },
      ),
    ).toThrow(/workflow/i);
  });
});

describe("fetchGitHubOidcToken", () => {
  it("fetches with audience and Bearer header, registers secrets, and validates claims", async () => {
    const jwt = makeJwt(validClaims());
    const requestToken = "gha-request-bearer-token-123456";
    const redactor = new Redactor();
    const seenUrls: string[] = [];
    const seenAuth: Array<string | null> = [];
    const seenRedirects: Array<string | undefined> = [];

    const result = await fetchGitHubOidcToken({
      env: {
        ACTIONS_ID_TOKEN_REQUEST_URL:
          "https://pipelines.actions.githubusercontent.com/tok?api-version=2.0",
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: requestToken,
        GITHUB_REPOSITORY: "acme/shop",
        OPSCREW_OIDC_ENVIRONMENT: "production",
      },
      audience: DEFAULT_ANTHROPIC_OIDC_AUDIENCE,
      now: NOW,
      onSecret: (value, label) => redactor.addLiteral(value, label),
      fetch: async (input, init) => {
        seenUrls.push(String(input));
        seenAuth.push(new Headers(init?.headers).get("authorization"));
        seenRedirects.push(init?.redirect);
        return new Response(JSON.stringify({ value: jwt }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });

    expect(result.token).toBe(jwt);
    expect(result.claims.environment).toBe("production");
    expect(seenUrls[0]).toContain("audience=https%3A%2F%2Fapi.anthropic.com");
    expect(seenAuth[0]).toBe(`Bearer ${requestToken}`);
    expect(seenRedirects[0]).toBe("manual");
    expect(redactor.redact(`jwt=${jwt} req=${requestToken}`)).not.toContain(jwt);
    expect(redactor.redact(`jwt=${jwt} req=${requestToken}`)).not.toContain(requestToken);
  });

  it("registers the JWT for redaction even when claim validation fails closed", async () => {
    const badJwt = makeJwt(validClaims({ repository: "attacker/fork" }));
    const redactor = new Redactor();
    await expect(
      fetchGitHubOidcToken({
        env: {
          ACTIONS_ID_TOKEN_REQUEST_URL: "https://pipelines.actions.githubusercontent.com/tok",
          ACTIONS_ID_TOKEN_REQUEST_TOKEN: "gha-request-bearer-token-123456",
          GITHUB_REPOSITORY: "acme/shop",
          GITHUB_REF: "refs/heads/main",
        },
        audience: DEFAULT_ANTHROPIC_OIDC_AUDIENCE,
        now: NOW,
        onSecret: (value, label) => redactor.addLiteral(value, label),
        fetch: async () =>
          new Response(JSON.stringify({ value: badJwt }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
      }),
    ).rejects.toThrow(/repository/i);
    expect(redactor.redact(`leaked ${badJwt}`)).not.toContain(badJwt);
  });

  it("refuses redirects from the GitHub OIDC endpoint", async () => {
    await expect(
      fetchGitHubOidcToken({
        env: {
          ACTIONS_ID_TOKEN_REQUEST_URL: "https://pipelines.actions.githubusercontent.com/tok",
          ACTIONS_ID_TOKEN_REQUEST_TOKEN: "gha-request-bearer-token-123456",
          GITHUB_REPOSITORY: "acme/shop",
          GITHUB_REF: "refs/heads/main",
        },
        audience: DEFAULT_ANTHROPIC_OIDC_AUDIENCE,
        now: NOW,
        fetch: async () =>
          new Response(null, { status: 302, headers: { location: "https://evil.example" } }),
      }),
    ).rejects.toThrow(/redirect/i);
  });
});
