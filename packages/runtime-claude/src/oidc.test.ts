import { resolve } from "node:path";
import type { Options, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import {
  DEFAULT_ANTHROPIC_OIDC_AUDIENCE,
  DefaultToolPolicy,
  GITHUB_OIDC_ISSUER,
  MemoryAuditLog,
  Redactor,
} from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import {
  ANTHROPIC_FEDERATION_BETA_HEADER,
  ANTHROPIC_JWT_BEARER_GRANT_TYPE,
  exchangeAnthropicOidcToken,
} from "./oidc";
import { ClaudeAgentRuntime, type QueryFn } from "./runtime";

const ROOT = resolve("opscrew-test-project");
const NOW_SECONDS = 1_800_000_000;
const NOW = () => new Date(NOW_SECONDS * 1000);

function makeJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const sig = Buffer.from("fake-signature-material-for-claude-oidc").toString("base64url");
  return `${header}.${body}.${sig}`;
}

function validClaims(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    iss: GITHUB_OIDC_ISSUER,
    sub: "repo:acme/shop:environment:production",
    aud: DEFAULT_ANTHROPIC_OIDC_AUDIENCE,
    exp: NOW_SECONDS + 300,
    repository: "acme/shop",
    environment: "production",
    ref: "refs/heads/main",
    ...overrides,
  };
}

function oidcEnv(overrides: Record<string, string | undefined> = {}) {
  return {
    PATH: "/usr/bin",
    ANTHROPIC_ORGANIZATION_ID: "00000000-0000-0000-0000-000000000001",
    ANTHROPIC_FEDERATION_RULE_ID: "fdrl_01testrule",
    ANTHROPIC_SERVICE_ACCOUNT_ID: "svac_01testacct",
    ANTHROPIC_WORKSPACE_ID: "wrkspc_01testws",
    ACTIONS_ID_TOKEN_REQUEST_URL: "https://pipelines.actions.githubusercontent.com/tok",
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: "gha-req-token-abcdef123456",
    GITHUB_REPOSITORY: "acme/shop",
    OPSCREW_OIDC_ENVIRONMENT: "production",
    ...overrides,
  };
}

function successMessage(): SDKMessage {
  return {
    type: "result",
    subtype: "success",
    is_error: false,
    num_turns: 1,
    result: "Analyzed cleanly.",
    stop_reason: "end_turn",
    total_cost_usd: 0.01,
    usage: { input_tokens: 10, output_tokens: 5 },
    modelUsage: {},
    permission_denials: [],
    session_id: "sess-oidc-1",
  } as unknown as SDKMessage;
}

describe("Anthropic OIDC federation (Feature 053)", () => {
  it("exchanges a verified GitHub OIDC JWT for a short-lived bearer token, redacts both, and isolates subprocess env", async () => {
    const jwt = makeJwt(validClaims());
    const mintedToken = `sk-ant-oat01-${fakeSecret("hcloud-token", "anthropic-oidc").slice(0, 32)}`;
    const redactor = new Redactor();
    const seenRequests: Array<{ url: string; method: string; headers: Headers; body?: string }> =
      [];
    const sdkCalls: Array<{ prompt: string; options?: Options }> = [];

    const queryFn: QueryFn = (params) => {
      sdkCalls.push(params);
      return (async function* () {
        yield successMessage();
      })();
    };

    const env = oidcEnv();
    const runtime = new ClaudeAgentRuntime({
      policy: new DefaultToolPolicy(),
      audit: new MemoryAuditLog({ redact: redactor.redact }),
      redact: redactor.redact,
      onSecret: (value, label) => redactor.addLiteral(value, label),
      now: NOW,
      env,
      queryFn,
      fetch: async (input, init) => {
        const url = String(input);
        const headers = new Headers(init?.headers);
        const body = typeof init?.body === "string" ? init.body : undefined;
        seenRequests.push({
          url,
          method: init?.method ?? "GET",
          headers,
          ...(body === undefined ? {} : { body }),
        });
        if (url.startsWith("https://pipelines.actions.githubusercontent.com/tok")) {
          return new Response(JSON.stringify({ value: jwt }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(
          JSON.stringify({ access_token: mintedToken, token_type: "Bearer", expires_in: 600 }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });

    expect(await runtime.isConfigured()).toEqual({ ok: true });

    const res = await runtime.runPhase({
      phase: "analyze",
      systemPrompt: "Inspect the repo.",
      prompt: "Summarize this app.",
      projectRoot: ROOT,
      profile: "read-only",
    });

    expect(res.ok).toBe(true);
    expect(seenRequests).toHaveLength(2);
    expect(seenRequests[1]?.url).toBe("https://api.anthropic.com/v1/oauth/token");
    expect(seenRequests[1]?.method).toBe("POST");
    expect(seenRequests[1]?.headers.get("anthropic-beta")).toBe(ANTHROPIC_FEDERATION_BETA_HEADER);
    expect(JSON.parse(seenRequests[1]?.body ?? "{}")).toEqual({
      grant_type: ANTHROPIC_JWT_BEARER_GRANT_TYPE,
      assertion: jwt,
      federation_rule_id: "fdrl_01testrule",
      organization_id: "00000000-0000-0000-0000-000000000001",
      service_account_id: "svac_01testacct",
      workspace_id: "wrkspc_01testws",
    });

    const agentEnv = sdkCalls[0]?.options?.env ?? {};
    expect(agentEnv.ANTHROPIC_AUTH_TOKEN).toBe(mintedToken);
    expect(agentEnv).not.toHaveProperty("ANTHROPIC_API_KEY");
    expect(agentEnv).not.toHaveProperty("ACTIONS_ID_TOKEN_REQUEST_URL");
    expect(agentEnv).not.toHaveProperty("ACTIONS_ID_TOKEN_REQUEST_TOKEN");

    // Both the GitHub OIDC JWT and the minted Anthropic token must be redacted everywhere.
    expect(redactor.redact(`jwt=${jwt} access=${mintedToken}`)).not.toContain(jwt);
    expect(redactor.redact(`jwt=${jwt} access=${mintedToken}`)).not.toContain(mintedToken);
  });

  it("fails closed without calling Anthropic when the GitHub OIDC identity does not match", async () => {
    const wrongRepoJwt = makeJwt(validClaims({ repository: "attacker/fork" }));
    const redactor = new Redactor();
    const seenUrls: string[] = [];
    let queryCalled = false;

    const runtime = new ClaudeAgentRuntime({
      policy: new DefaultToolPolicy(),
      audit: new MemoryAuditLog({ redact: redactor.redact }),
      redact: redactor.redact,
      onSecret: (value, label) => redactor.addLiteral(value, label),
      now: NOW,
      env: oidcEnv(),
      queryFn: () => {
        queryCalled = true;
        return (async function* () {
          yield successMessage();
        })();
      },
      fetch: async (input) => {
        const url = String(input);
        seenUrls.push(url);
        return new Response(JSON.stringify({ value: wrongRepoJwt }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });

    const res = await runtime.runPhase({
      phase: "analyze",
      systemPrompt: "sys",
      prompt: "p",
      projectRoot: ROOT,
      profile: "read-only",
    });

    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/repository/i);
    expect(res.error).not.toContain(wrongRepoJwt);
    expect(seenUrls).toHaveLength(1);
    expect(queryCalled).toBe(false);
  });

  it("keeps static ANTHROPIC_API_KEY taking precedence without invoking OIDC exchange", async () => {
    const staticKey = fakeSecret("anthropic-key");
    let fetchCalled = false;
    const sdkCalls: Array<{ prompt: string; options?: Options }> = [];
    const runtime = new ClaudeAgentRuntime({
      policy: new DefaultToolPolicy(),
      audit: new MemoryAuditLog(),
      redact: (t) => t,
      env: oidcEnv({ ANTHROPIC_API_KEY: staticKey }),
      fetch: async () => {
        fetchCalled = true;
        throw new Error("should not call fetch");
      },
      queryFn: (params) => {
        sdkCalls.push(params);
        return (async function* () {
          yield successMessage();
        })();
      },
    });

    const res = await runtime.runPhase({
      phase: "analyze",
      systemPrompt: "sys",
      prompt: "p",
      projectRoot: ROOT,
      profile: "read-only",
    });

    expect(res.ok).toBe(true);
    expect(fetchCalled).toBe(false);
    expect(sdkCalls[0]?.options?.env?.ANTHROPIC_API_KEY).toBe(staticKey);
  });

  it("reports incomplete OIDC config and missing scope clearly in isConfigured()", async () => {
    const partial = new ClaudeAgentRuntime({
      policy: new DefaultToolPolicy(),
      audit: new MemoryAuditLog(),
      redact: (t) => t,
      env: { ANTHROPIC_FEDERATION_RULE_ID: "fdrl_only" },
      queryFn: () => (async function* () {})(),
    });
    const status = await partial.isConfigured();
    expect(status.ok).toBe(false);
    expect(status.reason).toContain("ANTHROPIC_ORGANIZATION_ID");
    expect(status.hint).toContain("id-token: write");

    const unscoped = new ClaudeAgentRuntime({
      policy: new DefaultToolPolicy(),
      audit: new MemoryAuditLog(),
      redact: (t) => t,
      env: oidcEnv({ GITHUB_REPOSITORY: "acme/shop", OPSCREW_OIDC_ENVIRONMENT: undefined }),
      queryFn: () => (async function* () {})(),
    });
    const unscopedStatus = await unscoped.isConfigured();
    expect(unscopedStatus.ok).toBe(false);
    expect(unscopedStatus.reason).toMatch(/environment, ref, or workflow/i);
  });

  it("surfaces actionable 401 guidance and redacts leaked tokens in error bodies", async () => {
    const jwt = makeJwt(validClaims());
    const redactor = new Redactor();
    await expect(
      exchangeAnthropicOidcToken({
        env: oidcEnv({ ANTHROPIC_WORKSPACE_ID: undefined }),
        config: {
          federationRuleId: "fdrl_01testrule",
          organizationId: "00000000-0000-0000-0000-000000000001",
          audience: DEFAULT_ANTHROPIC_OIDC_AUDIENCE,
          baseUrl: "https://api.anthropic.com",
        },
        now: NOW,
        redact: redactor.redact,
        onSecret: (v, l) => redactor.addLiteral(v, l),
        fetch: async (input) => {
          const url = String(input);
          if (url.startsWith("https://pipelines.actions.githubusercontent.com/tok")) {
            return new Response(JSON.stringify({ value: jwt }), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          }
          return new Response(
            JSON.stringify({
              error: "invalid_grant",
              error_description: `rule mismatch for ${jwt}`,
            }),
            { status: 401, headers: { "content-type": "application/json" } },
          );
        },
      }),
    ).rejects.toMatchObject({
      message: expect.stringMatching(/HTTP 401.*invalid_grant/i),
      hint: expect.stringMatching(/ANTHROPIC_WORKSPACE_ID/),
    });
    expect(redactor.redact(jwt)).not.toContain(jwt);
  });
});
