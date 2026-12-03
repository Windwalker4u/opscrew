import { describe, expect, it } from "vitest";
import {
  ANTHROPIC_OIDC_AUDIENCE,
  fetchGitHubOidcToken,
  hasAnthropicOidcConfig,
  hasOpenAIOidcConfig,
  requireSecureEndpointUrl,
  resolveAnthropicOidcConfig,
  resolveOpenAIOidcConfig,
} from "./oidc";

const BASE_GHA_ENV = {
  ACTIONS_ID_TOKEN_REQUEST_URL:
    "https://pipelines.actions.githubusercontent.com/token?api-version=2.0",
  ACTIONS_ID_TOKEN_REQUEST_TOKEN: "gha-request-bearer-token-secret",
};

describe("Anthropic and OpenAI OIDC config resolution", () => {
  it("treats Anthropic OIDC as enabled only when both rule ID and org ID are set", () => {
    expect(hasAnthropicOidcConfig({})).toBe(false);
    expect(hasAnthropicOidcConfig({ ANTHROPIC_ORGANIZATION_ID: "org_only" })).toBe(false);
    expect(hasAnthropicOidcConfig({ ANTHROPIC_FEDERATION_RULE_ID: "fdrl_only" })).toBe(false);
    expect(
      hasAnthropicOidcConfig({
        ANTHROPIC_ORGANIZATION_ID: "org_1",
        ANTHROPIC_FEDERATION_RULE_ID: "fdrl_1",
      }),
    ).toBe(true);

    // A stray ANTHROPIC_ORGANIZATION_ID alone stays disabled so it never shadows another runtime.
    expect(resolveAnthropicOidcConfig({ ANTHROPIC_ORGANIZATION_ID: "org_only" })).toEqual({
      status: "disabled",
    });

    // ANTHROPIC_FEDERATION_RULE_ID without org ID or GHA env fails closed as incomplete.
    const partial = resolveAnthropicOidcConfig({
      ANTHROPIC_FEDERATION_RULE_ID: "fdrl_only",
    });
    expect(partial.status).toBe("incomplete");
    if (partial.status === "incomplete") {
      expect(partial.missing).toContain("ANTHROPIC_ORGANIZATION_ID");
      expect(partial.missing).toContain("ACTIONS_ID_TOKEN_REQUEST_URL");
      expect(partial.missing).toContain("ACTIONS_ID_TOKEN_REQUEST_TOKEN");
      expect(partial.hint).toContain("id-token: write");
    }

    const ready = resolveAnthropicOidcConfig({
      ...BASE_GHA_ENV,
      ANTHROPIC_FEDERATION_RULE_ID: "fdrl_123",
      ANTHROPIC_ORGANIZATION_ID: "org_456",
      ANTHROPIC_SERVICE_ACCOUNT_ID: "sa_789",
      ANTHROPIC_WORKSPACE_ID: "wrk_012",
    });
    expect(ready).toEqual({
      status: "ready",
      config: {
        federationRuleId: "fdrl_123",
        organizationId: "org_456",
        serviceAccountId: "sa_789",
        workspaceId: "wrk_012",
        audience: ANTHROPIC_OIDC_AUDIENCE,
      },
    });
  });

  it("requires OPENAI_IDENTITY_PROVIDER_ID, OPENAI_SERVICE_ACCOUNT_ID and OPENAI_WIF_AUDIENCE with no default", () => {
    expect(hasOpenAIOidcConfig({})).toBe(false);
    // A stray OPENAI_WIF_AUDIENCE alone must not auto-select OpenAI over another runtime.
    expect(hasOpenAIOidcConfig({ OPENAI_WIF_AUDIENCE: "https://api.openai.com/v1" })).toBe(false);
    expect(hasOpenAIOidcConfig({ OPENAI_IDENTITY_PROVIDER_ID: "idp_1" })).toBe(false);
    expect(
      hasOpenAIOidcConfig({
        OPENAI_IDENTITY_PROVIDER_ID: "idp_1",
        OPENAI_SERVICE_ACCOUNT_ID: "sa_1",
      }),
    ).toBe(true);
    expect(resolveOpenAIOidcConfig({})).toEqual({ status: "disabled" });
    // Explicit resolution still flags a stray OPENAI_WIF_AUDIENCE as incomplete.
    expect(
      resolveOpenAIOidcConfig({ OPENAI_WIF_AUDIENCE: "https://api.openai.com/v1" }).status,
    ).toBe("incomplete");

    const missingAudience = resolveOpenAIOidcConfig({
      ...BASE_GHA_ENV,
      OPENAI_IDENTITY_PROVIDER_ID: "idp_1",
      OPENAI_SERVICE_ACCOUNT_ID: "sa_1",
    });
    expect(missingAudience.status).toBe("incomplete");
    if (missingAudience.status === "incomplete") {
      expect(missingAudience.missing).toEqual(["OPENAI_WIF_AUDIENCE"]);
    }

    const ready = resolveOpenAIOidcConfig({
      ...BASE_GHA_ENV,
      OPENAI_IDENTITY_PROVIDER_ID: "idp_1",
      OPENAI_SERVICE_ACCOUNT_ID: "sa_1",
      OPENAI_WIF_AUDIENCE: "https://api.openai.com/v1",
    });
    expect(ready).toEqual({
      status: "ready",
      config: {
        identityProviderId: "idp_1",
        serviceAccountId: "sa_1",
        audience: "https://api.openai.com/v1",
      },
    });
  });
});

describe("requireSecureEndpointUrl", () => {
  it("allows HTTPS and loopback HTTP, and refuses non-HTTPS or embedded credentials", () => {
    expect(requireSecureEndpointUrl("https://api.anthropic.com", "url").origin).toBe(
      "https://api.anthropic.com",
    );
    expect(requireSecureEndpointUrl("http://127.0.0.1:8080/tok", "url").hostname).toBe("127.0.0.1");
    expect(() => requireSecureEndpointUrl("http://example.com/tok", "url")).toThrow(/non-HTTPS/);
    expect(() => requireSecureEndpointUrl("https://user:pass@example.com/tok", "url")).toThrow(
      /embedded credentials/,
    );
  });
});

describe("fetchGitHubOidcToken", () => {
  it("fetches with audience and Bearer header, validates {value} with Zod, and registers both secrets", async () => {
    const secrets: Array<{ value: string; label?: string }> = [];
    let seenUrl = "";
    let seenAuth = "";
    let seenRedirect: RequestInit["redirect"];
    let seenSignal: AbortSignal | null | undefined;
    const jwt = "header.payload.signature-secret-jwt";

    const result = await fetchGitHubOidcToken({
      env: BASE_GHA_ENV,
      audience: ANTHROPIC_OIDC_AUDIENCE,
      onSecret: (value, label) => secrets.push({ value, ...(label ? { label } : {}) }),
      fetch: async (input, init) => {
        seenUrl = String(input);
        seenAuth = new Headers(init?.headers).get("authorization") ?? "";
        seenRedirect = init?.redirect;
        seenSignal = init?.signal;
        return new Response(JSON.stringify({ value: jwt }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });

    expect(result).toEqual({ token: jwt });
    expect(new URL(seenUrl).searchParams.get("audience")).toBe(ANTHROPIC_OIDC_AUDIENCE);
    expect(seenAuth).toBe(`Bearer ${BASE_GHA_ENV.ACTIONS_ID_TOKEN_REQUEST_TOKEN}`);
    expect(seenRedirect).toBe("manual");
    expect(seenSignal).toBeDefined();
    expect(secrets.map((s) => s.value)).toEqual([BASE_GHA_ENV.ACTIONS_ID_TOKEN_REQUEST_TOKEN, jwt]);
  });

  it("refuses redirects, non-2xx responses, invalid JSON, and timeouts", async () => {
    await expect(
      fetchGitHubOidcToken({
        env: BASE_GHA_ENV,
        audience: ANTHROPIC_OIDC_AUDIENCE,
        fetch: async () => new Response(null, { status: 302, headers: { location: "https://x" } }),
      }),
    ).rejects.toThrow(/Refused redirect/);

    await expect(
      fetchGitHubOidcToken({
        env: BASE_GHA_ENV,
        audience: ANTHROPIC_OIDC_AUDIENCE,
        fetch: async () => new Response("denied", { status: 403 }),
      }),
    ).rejects.toThrow(/HTTP 403/);

    await expect(
      fetchGitHubOidcToken({
        env: BASE_GHA_ENV,
        audience: ANTHROPIC_OIDC_AUDIENCE,
        fetch: async () => new Response("not json", { status: 200 }),
      }),
    ).rejects.toThrow(/non-JSON/);

    await expect(
      fetchGitHubOidcToken({
        env: BASE_GHA_ENV,
        audience: ANTHROPIC_OIDC_AUDIENCE,
        fetch: async () => new Response(JSON.stringify({ value: "" }), { status: 200 }),
      }),
    ).rejects.toThrow(/did not include a token value/);

    await expect(
      fetchGitHubOidcToken({
        env: BASE_GHA_ENV,
        audience: ANTHROPIC_OIDC_AUDIENCE,
        timeoutMs: 15,
        fetch: async (_input, init) =>
          await new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
          }),
      }),
    ).rejects.toThrow(/did not answer within/);
  });
});
