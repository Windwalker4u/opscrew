import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  DEFAULT_OPENAI_OIDC_AUDIENCE,
  DefaultToolPolicy,
  GITHUB_OIDC_ISSUER,
  MemoryAuditLog,
  nodeRealpath,
  Redactor,
} from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { afterEach, describe, expect, it } from "vitest";
import { OPENAI_OIDC_TOKEN_EXCHANGE_URL } from "./oidc";
import { OpenAIAgentRuntime } from "./runtime";

const NOW_SECONDS = 1_800_000_000;
const NOW = () => new Date(NOW_SECONDS * 1000);

const tempDirs: string[] = [];

async function makeTempProject(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "opscrew-openai-oidc-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) await rm(dir, { recursive: true, force: true });
  }
});

function makeJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const sig = Buffer.from("fake-signature-material-for-openai-oidc").toString("base64url");
  return `${header}.${body}.${sig}`;
}

function validClaims(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    iss: GITHUB_OIDC_ISSUER,
    sub: "repo:acme/shop:environment:production",
    aud: DEFAULT_OPENAI_OIDC_AUDIENCE,
    exp: NOW_SECONDS + 300,
    repository: "acme/shop",
    environment: "production",
    ref: "refs/heads/main",
    ...overrides,
  };
}

function oidcEnv(overrides: Record<string, string | undefined> = {}) {
  return {
    OPENAI_IDENTITY_PROVIDER_ID: "idp_test_123",
    OPENAI_SERVICE_ACCOUNT_ID: "sa_test_456",
    OPENAI_OIDC_CLIENT_ID: "client_test_789",
    ACTIONS_ID_TOKEN_REQUEST_URL: "https://pipelines.actions.githubusercontent.com/tok",
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: "gha-req-token-openai-123456",
    GITHUB_REPOSITORY: "acme/shop",
    OPSCREW_OIDC_ENVIRONMENT: "production",
    ...overrides,
  };
}

describe("OpenAI Workload Identity Federation (Feature 053)", () => {
  it("exchanges a verified GitHub OIDC JWT through openai SDK WorkloadIdentity and redacts both tokens", async () => {
    const root = await makeTempProject();
    const jwt = makeJwt(validClaims());
    // Deliberately non-JWT opaque access token to prove explicit onSecret registration masks it.
    const mintedAccessToken = `oa_wif_opaque_${fakeSecret("hcloud-token", "openai-wif").slice(0, 32)}`;
    const redactor = new Redactor();
    const seenRequests: Array<{ url: string; auth: string | null; body?: string }> = [];

    const runtime = new OpenAIAgentRuntime({
      policy: new DefaultToolPolicy({ realpath: nodeRealpath }),
      audit: new MemoryAuditLog({ redact: redactor.redact }),
      redact: redactor.redact,
      onSecret: (value, label) => redactor.addLiteral(value, label),
      now: NOW,
      env: oidcEnv(),
      fetch: async (input, init) => {
        const url = String(input);
        const auth = new Headers(init?.headers).get("authorization");
        const body = typeof init?.body === "string" ? init.body : undefined;
        seenRequests.push({ url, auth, ...(body === undefined ? {} : { body }) });

        if (url.startsWith("https://pipelines.actions.githubusercontent.com/tok")) {
          return new Response(JSON.stringify({ value: jwt }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (url === OPENAI_OIDC_TOKEN_EXCHANGE_URL) {
          return new Response(
            JSON.stringify({
              access_token: mintedAccessToken,
              issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
              token_type: "Bearer",
              expires_in: 3600,
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            id: "resp_wif_1",
            object: "response",
            model: "gpt-6-luna",
            status: "completed",
            output: [
              {
                type: "message",
                id: "msg_1",
                role: "assistant",
                status: "completed",
                content: [
                  {
                    type: "output_text",
                    text: `WIF worked (never leak ${mintedAccessToken} or ${jwt})`,
                    annotations: [],
                  },
                ],
              },
            ],
            usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });

    expect(await runtime.isConfigured()).toEqual({ ok: true });

    const res = await runtime.runPhase({
      phase: "analyze",
      systemPrompt: "Inspect the repo.",
      prompt: "Summarize this app.",
      projectRoot: root,
      profile: "none",
    });

    expect(res.ok).toBe(true);
    expect(res.text).toContain("WIF worked");
    expect(res.text).not.toContain(mintedAccessToken);
    expect(res.text).not.toContain(jwt);

    expect(seenRequests).toHaveLength(3);
    expect(seenRequests[0]?.url).toContain("audience=https%3A%2F%2Fapi.openai.com%2Fv1");
    expect(seenRequests[1]?.url).toBe(OPENAI_OIDC_TOKEN_EXCHANGE_URL);
    expect(JSON.parse(seenRequests[1]?.body ?? "{}")).toEqual({
      grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
      subject_token: jwt,
      subject_token_type: "urn:ietf:params:oauth:token-type:jwt",
      identity_provider_id: "idp_test_123",
      service_account_id: "sa_test_456",
      client_id: "client_test_789",
    });
    expect(seenRequests[2]?.url).toBe("https://api.openai.com/v1/responses");
    expect(seenRequests[2]?.auth).toBe(`Bearer ${mintedAccessToken}`);
  });

  it("fails closed on mismatched OIDC identity without calling OpenAI", async () => {
    const root = await makeTempProject();
    const wrongEnvJwt = makeJwt(
      validClaims({ environment: "staging", sub: "repo:acme/shop:environment:staging" }),
    );
    const redactor = new Redactor();
    const seenUrls: string[] = [];

    const runtime = new OpenAIAgentRuntime({
      policy: new DefaultToolPolicy({ realpath: nodeRealpath }),
      audit: new MemoryAuditLog({ redact: redactor.redact }),
      redact: redactor.redact,
      onSecret: (value, label) => redactor.addLiteral(value, label),
      now: NOW,
      env: oidcEnv(),
      fetch: async (input) => {
        seenUrls.push(String(input));
        return new Response(JSON.stringify({ value: wrongEnvJwt }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });

    const res = await runtime.runPhase({
      phase: "analyze",
      systemPrompt: "sys",
      prompt: "p",
      projectRoot: root,
      profile: "none",
    });

    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/environment/i);
    expect(res.error).not.toContain(wrongEnvJwt);
    expect(seenUrls).toHaveLength(1);
    expect(redactor.redact(wrongEnvJwt)).not.toContain(wrongEnvJwt);
  });

  it("formats OAuthError from OpenAI token exchange cleanly", async () => {
    const root = await makeTempProject();
    const jwt = makeJwt(validClaims());
    const redactor = new Redactor();

    const runtime = new OpenAIAgentRuntime({
      policy: new DefaultToolPolicy({ realpath: nodeRealpath }),
      audit: new MemoryAuditLog({ redact: redactor.redact }),
      redact: redactor.redact,
      onSecret: (value, label) => redactor.addLiteral(value, label),
      now: NOW,
      env: oidcEnv(),
      fetch: async (input) => {
        const url = String(input);
        if (url.startsWith("https://pipelines.actions.githubusercontent.com/tok")) {
          return new Response(JSON.stringify({ value: jwt }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(
          JSON.stringify({ error: "access_denied", error_description: "mapping not matched" }),
          { status: 403, headers: { "content-type": "application/json" } },
        );
      },
    });

    const res = await runtime.runPhase({
      phase: "analyze",
      systemPrompt: "sys",
      prompt: "p",
      projectRoot: root,
      profile: "none",
    });

    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/workload identity token exchange/i);
    expect(res.error).not.toContain("OPENAI_API_KEY");
  });

  it("keeps static OPENAI_API_KEY working as a separate choice taking precedence over OIDC", async () => {
    const root = await makeTempProject();
    const staticKey = fakeSecret("openai-key");
    const seenUrls: string[] = [];
    const seenAuth: Array<string | null> = [];

    const runtime = new OpenAIAgentRuntime({
      policy: new DefaultToolPolicy({ realpath: nodeRealpath }),
      audit: new MemoryAuditLog(),
      redact: (t) => t,
      env: oidcEnv({ OPENAI_API_KEY: staticKey }),
      fetch: async (input, init) => {
        seenUrls.push(String(input));
        seenAuth.push(new Headers(init?.headers).get("authorization"));
        return new Response(
          JSON.stringify({
            id: "resp_static",
            object: "response",
            model: "gpt-6-luna",
            status: "completed",
            output: [
              {
                type: "message",
                id: "m1",
                role: "assistant",
                status: "completed",
                content: [{ type: "output_text", text: "ok", annotations: [] }],
              },
            ],
            usage: { input_tokens: 10, output_tokens: 5 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });

    const res = await runtime.runPhase({
      phase: "analyze",
      systemPrompt: "sys",
      prompt: "p",
      projectRoot: root,
      profile: "none",
    });

    expect(res.ok).toBe(true);
    expect(seenUrls).toEqual(["https://api.openai.com/v1/responses"]);
    expect(seenAuth).toEqual([`Bearer ${staticKey}`]);
  });

  it("reports incomplete OpenAI OIDC config and missing scope clearly in isConfigured()", async () => {
    const partial = new OpenAIAgentRuntime({
      policy: new DefaultToolPolicy({ realpath: nodeRealpath }),
      audit: new MemoryAuditLog(),
      redact: (t) => t,
      env: { OPENAI_IDENTITY_PROVIDER_ID: "idp_only" },
    });
    const status = await partial.isConfigured();
    expect(status.ok).toBe(false);
    expect(status.reason).toContain("OPENAI_SERVICE_ACCOUNT_ID");
    expect(status.hint).toContain("id-token: write");

    const unscoped = new OpenAIAgentRuntime({
      policy: new DefaultToolPolicy({ realpath: nodeRealpath }),
      audit: new MemoryAuditLog(),
      redact: (t) => t,
      env: oidcEnv({ OPSCREW_OIDC_ENVIRONMENT: undefined }),
    });
    const unscopedStatus = await unscoped.isConfigured();
    expect(unscopedStatus.ok).toBe(false);
    expect(unscopedStatus.reason).toMatch(/environment, ref, or workflow/i);
  });
});
