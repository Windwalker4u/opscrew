import type { AuditLog, CommandRunner, PhaseRequest } from "@opscrew/contracts";
import { DefaultToolPolicy, Redactor } from "@opscrew/core";
import { describe, expect, it } from "vitest";
import { OPENAI_OIDC_TOKEN_EXCHANGE_URL, wrapOpenAIOidcFetch } from "./oidc";
import { OpenAIAgentRuntime } from "./runtime";

const AUDIT: AuditLog = {
  append: async () => {},
};

const RUNNER: CommandRunner = {
  run: async () => ({ exitCode: 0, stdout: "", stderr: "", timedOut: false }),
};

const BASE_OPENAI_OIDC_ENV = {
  ACTIONS_ID_TOKEN_REQUEST_URL: "https://pipelines.actions.githubusercontent.com/tok",
  ACTIONS_ID_TOKEN_REQUEST_TOKEN: "gha-request-secret-value",
  OPENAI_IDENTITY_PROVIDER_ID: "idp_test_123",
  OPENAI_SERVICE_ACCOUNT_ID: "sa_test_456",
  OPENAI_WIF_AUDIENCE: "https://api.openai.com/v1",
};

function request(): PhaseRequest<undefined> {
  return {
    phase: "analyze",
    profile: "read-only",
    projectRoot: process.cwd(),
    systemPrompt: "Inspect the repository.",
    prompt: "Summarize this app.",
  };
}

describe("wrapOpenAIOidcFetch", () => {
  it("preserves Request method, headers, and body and registers access_token from OpenAI's token endpoint", async () => {
    const secrets: string[] = [];
    let capturedMethod = "";
    let capturedHeader = "";
    let capturedBody = "";
    let capturedSignal: AbortSignal | null | undefined;

    const wrapped = wrapOpenAIOidcFetch(
      async (_input, init) => {
        capturedMethod = init?.method ?? "";
        capturedHeader = new Headers(init?.headers).get("x-custom-test") ?? "";
        capturedBody =
          init?.body instanceof ArrayBuffer
            ? new TextDecoder().decode(init.body)
            : String(init?.body ?? "");
        capturedSignal = init?.signal;
        return new Response(
          JSON.stringify({ access_token: "oa-minted-access-token-secret", expires_in: 600 }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
      (val) => secrets.push(val),
    );

    const req = new Request(OPENAI_OIDC_TOKEN_EXCHANGE_URL, {
      method: "POST",
      headers: { "content-type": "application/json", "x-custom-test": "preserved" },
      body: JSON.stringify({ grant_type: "urn:ietf:params:oauth:grant-type:token-exchange" }),
    });
    const res = await wrapped(req);
    const json = (await res.json()) as { access_token: string };

    expect(capturedMethod).toBe("POST");
    expect(capturedHeader).toBe("preserved");
    expect(capturedBody).toContain("token-exchange");
    expect(capturedSignal).toBeDefined();
    expect(json.access_token).toBe("oa-minted-access-token-secret");
    expect(secrets).toEqual(["oa-minted-access-token-secret"]);
  });
});

describe("OpenAIAgentRuntime OIDC federation", () => {
  it("exchanges a GitHub OIDC JWT through OpenAI WorkloadIdentityAuth, redacts both tokens, and calls Responses API", async () => {
    const redactor = new Redactor();
    const ghaJwt = "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJvcGVuYWkifQ.sig-openai-jwt";
    const mintedToken = "oa-federated-bearer-secret-999";
    let exchangedAudience = "";
    let responsesAuth = "";

    const runtime = new OpenAIAgentRuntime({
      policy: new DefaultToolPolicy(),
      audit: AUDIT,
      redact: redactor.redact,
      runner: RUNNER,
      env: BASE_OPENAI_OIDC_ENV,
      onSecret: (value, label) => redactor.addLiteral(value, label),
      fetch: async (input, init) => {
        const url = String(input);
        if (url.startsWith("https://pipelines.actions.githubusercontent.com/tok")) {
          exchangedAudience = new URL(url).searchParams.get("audience") ?? "";
          return new Response(JSON.stringify({ value: ghaJwt }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (url === OPENAI_OIDC_TOKEN_EXCHANGE_URL) {
          return new Response(
            JSON.stringify({
              access_token: mintedToken,
              token_type: "Bearer",
              expires_in: 3600,
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url === "https://api.openai.com/v1/responses") {
          responsesAuth = new Headers(init?.headers).get("authorization") ?? "";
          return new Response(
            JSON.stringify({
              id: "resp_1",
              status: "completed",
              model: "gpt-6-luna",
              output: [
                {
                  type: "message",
                  content: [{ type: "output_text", text: "Analysis complete." }],
                },
              ],
              usage: { input_tokens: 10, output_tokens: 5 },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        throw new Error(`Unexpected URL: ${url}`);
      },
    });

    expect(await runtime.isConfigured()).toEqual({ ok: true });
    const result = await runtime.runPhase(request());
    expect(result.stopReason).toBe("completed");
    expect(result.text).toBe("Analysis complete.");
    expect(exchangedAudience).toBe("https://api.openai.com/v1");
    expect(responsesAuth).toBe(`Bearer ${mintedToken}`);
    expect(redactor.redact(`jwt=${ghaJwt} tok=${mintedToken}`)).not.toContain(ghaJwt);
    expect(redactor.redact(`jwt=${ghaJwt} tok=${mintedToken}`)).not.toContain(mintedToken);
  });

  it("refuses OpenAI OIDC federation when OPENAI_BASE_URL is off-host, non-default port, or has embedded credentials (without leaking them)", async () => {
    const redactor = new Redactor();
    for (const badUrl of [
      "https://openrouter.ai/api/v1",
      "https://api.openai.com:8443/v1",
      "https://user:embedded-secret-pass@api.openai.com/v1",
    ]) {
      let fetchCalled = false;
      const runtime = new OpenAIAgentRuntime({
        policy: new DefaultToolPolicy(),
        audit: AUDIT,
        redact: redactor.redact,
        runner: RUNNER,
        env: {
          ...BASE_OPENAI_OIDC_ENV,
          OPENAI_BASE_URL: badUrl,
        },
        fetch: async () => {
          fetchCalled = true;
          return new Response("unexpected", { status: 500 });
        },
      });

      const configured = await runtime.isConfigured();
      expect(configured.ok, badUrl).toBe(false);
      expect(configured.reason, badUrl).toContain("https://api.openai.com");
      expect(configured.reason, badUrl).not.toContain("embedded-secret-pass");

      const phase = await runtime.runPhase(request());
      expect(phase.stopReason, badUrl).toBe("error");
      expect(phase.error, badUrl).toContain("https://api.openai.com");
      expect(phase.error, badUrl).not.toContain("embedded-secret-pass");
      expect(fetchCalled, badUrl).toBe(false);
    }
  });

  it("allows OPENAI_BASE_URL when set to https://api.openai.com/v1 and requires OPENAI_WIF_AUDIENCE", async () => {
    const redactor = new Redactor();
    const validBase = new OpenAIAgentRuntime({
      policy: new DefaultToolPolicy(),
      audit: AUDIT,
      redact: redactor.redact,
      runner: RUNNER,
      env: { ...BASE_OPENAI_OIDC_ENV, OPENAI_BASE_URL: "https://api.openai.com/v1" },
    });
    expect(await validBase.isConfigured()).toEqual({ ok: true });

    const { OPENAI_WIF_AUDIENCE: _omit, ...withoutAudience } = BASE_OPENAI_OIDC_ENV;
    const missingAud = new OpenAIAgentRuntime({
      policy: new DefaultToolPolicy(),
      audit: AUDIT,
      redact: redactor.redact,
      runner: RUNNER,
      env: withoutAudience,
    });
    const avail = await missingAud.isConfigured();
    expect(avail.ok).toBe(false);
    expect(avail.reason).toContain("OPENAI_WIF_AUDIENCE");
  });

  it("surfaces OAuthError cleanly without blaming OPENAI_API_KEY and prefers static OPENAI_API_KEY", async () => {
    const redactor = new Redactor();
    const failingOidc = new OpenAIAgentRuntime({
      policy: new DefaultToolPolicy(),
      audit: AUDIT,
      redact: redactor.redact,
      runner: RUNNER,
      env: BASE_OPENAI_OIDC_ENV,
      fetch: async (input) => {
        if (String(input).startsWith("https://pipelines.actions.githubusercontent.com/tok")) {
          return new Response(JSON.stringify({ value: "jwt-123" }), { status: 200 });
        }
        return new Response(JSON.stringify({ error: "access_denied" }), { status: 401 });
      },
    });
    const failed = await failingOidc.runPhase(request());
    expect(failed.stopReason).toBe("error");
    expect(failed.error).toContain("workload identity token exchange");
    expect(failed.error).not.toContain("OPENAI_API_KEY");

    let oidcCalled = false;
    const staticKey = new OpenAIAgentRuntime({
      policy: new DefaultToolPolicy(),
      audit: AUDIT,
      redact: redactor.redact,
      runner: RUNNER,
      env: { ...BASE_OPENAI_OIDC_ENV, OPENAI_API_KEY: "sk-static-key-test" },
      fetch: async (input) => {
        const url = String(input);
        if (
          url.includes("actions.githubusercontent.com") ||
          url === OPENAI_OIDC_TOKEN_EXCHANGE_URL
        ) {
          oidcCalled = true;
        }
        return new Response(
          JSON.stringify({
            id: "resp_static",
            status: "completed",
            model: "gpt-6-luna",
            output: [{ type: "message", content: [{ type: "output_text", text: "Static ok." }] }],
            usage: { input_tokens: 5, output_tokens: 3 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });
    const ok = await staticKey.runPhase(request());
    expect(ok.stopReason).toBe("completed");
    expect(oidcCalled).toBe(false);
  });
});
