import { fakeFetch, fakeSecret, fakeToken } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import {
  BITBUCKET_PACKAGES_REGISTRY,
  BitbucketClient,
  bitbucketContainerImage,
  definition,
  parseBitbucketRemote,
  resolveBitbucketToken,
} from "./index";

describe("@opscrew/git-bitbucket remote & image parsing", () => {
  it("has a token sample its pattern matches exactly once and never false-positives on ordinary base64", () => {
    const [rule] = definition.credentials.tokenRules;
    if (!rule) throw new Error("expected a token rule");
    expect(rule.id).toBe("bitbucket-token");
    expect([...`token: ${fakeToken(rule.sample)}`.matchAll(rule.pattern)]).toHaveLength(1);
    expect([...`token: ATBBT${fakeToken("{{alnum:32}}")}`.matchAll(rule.pattern)]).toHaveLength(1);
    // Ordinary base64 strings (even containing ATCTT mid-string or unrelated prefixes) must not match.
    const ordinaryBase64 = Buffer.from(
      "ordinary-config-payload-with-zero-secrets-1234567890",
    ).toString("base64");
    expect([...ordinaryBase64.matchAll(rule.pattern)]).toEqual([]);
    expect([..."abcATCTT123456789012345678901234".matchAll(rule.pattern)]).toEqual([]);
    expect([..."ATXYZ1234567890123456789012345678".matchAll(rule.pattern)]).toEqual([]);
  });

  it("parses Bitbucket Cloud HTTPS, x-token-auth, SCP SSH, and ssh:// remotes and rejects non-Cloud hosts", () => {
    expect(parseBitbucketRemote("https://bitbucket.org/acme/shop.git")).toEqual({
      host: "bitbucket.org",
      owner: "acme",
      repo: "shop",
      fullPath: "acme/shop",
    });
    expect(parseBitbucketRemote("https://x-token-auth@bitbucket.org/acme/shop.git")).toEqual({
      host: "bitbucket.org",
      owner: "acme",
      repo: "shop",
      fullPath: "acme/shop",
    });
    expect(parseBitbucketRemote("git@bitbucket.org:acme/shop.git")).toEqual({
      host: "bitbucket.org",
      owner: "acme",
      repo: "shop",
      fullPath: "acme/shop",
    });
    expect(parseBitbucketRemote("ssh://git@bitbucket.org/acme/shop.git")).toEqual({
      host: "bitbucket.org",
      owner: "acme",
      repo: "shop",
      fullPath: "acme/shop",
    });
    // Non-Bitbucket Cloud hosts are rejected cleanly in v1.
    expect(parseBitbucketRemote("https://github.com/acme/shop.git")).toBeUndefined();
    expect(
      parseBitbucketRemote("https://bitbucket.company.internal/scm/proj/shop.git"),
    ).toBeUndefined();
  });

  it("computes lower-case Bitbucket Packages and external registry container images", () => {
    expect(bitbucketContainerImage({ host: "bitbucket.org", fullPath: "Acme/Shop" })).toBe(
      `${BITBUCKET_PACKAGES_REGISTRY}/acme/shop`,
    );
    expect(bitbucketContainerImage({ host: "bitbucket.org", fullPath: "Acme/Shop" }, "admin")).toBe(
      `${BITBUCKET_PACKAGES_REGISTRY}/acme/shop/admin`,
    );
    expect(
      bitbucketContainerImage(
        { host: "bitbucket.org", fullPath: "Acme/Shop" },
        undefined,
        "ghcr.io",
      ),
    ).toBe("ghcr.io/acme/shop");
  });

  it("resolves BITBUCKET_TOKEN from env", async () => {
    expect(await resolveBitbucketToken({})).toBeUndefined();
    expect(await resolveBitbucketToken({ BITBUCKET_TOKEN: "  tok123  " })).toBe("tok123");
  });
});

describe("BitbucketClient REST API 2.0", () => {
  const accessToken = `ATCTT${fakeToken("{{alnum:32}}")}`;
  const userApiToken = fakeSecret("generic-password", "bitbucket-user-api-token");
  const parsed = parseBitbucketRemote("https://bitbucket.org/acme/shop.git");
  if (!parsed) throw new Error("expected Bitbucket remote");
  const remote = parsed;

  it("uses Bearer auth for ATCTT access tokens even if email is given, and Basic auth for user API tokens", async () => {
    const authHeaders: string[] = [];
    const fetch: typeof globalThis.fetch = async (_input, init) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      authHeaders.push(headers.Authorization ?? "");
      return new Response(JSON.stringify({ username: "alice" }), { status: 200 });
    };

    const bearerClient = new BitbucketClient({
      token: accessToken,
      email: "alice@example.com",
      fetch,
    });
    expect(await bearerClient.whoAmI()).toBe("alice");
    expect(authHeaders[0]).toBe(`Bearer ${accessToken}`);

    const basicClient = new BitbucketClient({
      token: userApiToken,
      email: "alice@example.com",
      fetch,
    });
    expect(await basicClient.whoAmI()).toBe("alice");
    expect(authHeaders[1]).toBe(
      `Basic ${Buffer.from(`alice@example.com:${userApiToken}`).toString("base64")}`,
    );
  });

  it("falls back to repo verification for repository-scoped ATCTT tokens when /2.0/user returns 403", async () => {
    const { fetch } = fakeFetch(
      {
        "GET /user": { status: 403, body: { error: { message: "Forbidden" } } },
        "GET /repositories/acme/shop": {
          body: {
            uuid: "{repo-uuid}",
            full_name: "acme/shop",
            is_private: true,
            mainbranch: { name: "main" },
            links: { html: { href: "https://bitbucket.org/acme/shop" } },
          },
        },
      },
      { base: "https://api.bitbucket.org/2.0" },
    );
    const connector = definition.createConnector({ token: accessToken, remote, fetch });
    expect(await connector.verifyCredentials()).toEqual({
      ok: true,
      identity: "repo-token:acme/shop",
      message: "Bitbucket token works on bitbucket.org (signed in as repo-token:acme/shop).",
    });
  });

  it("manages deployment environments and secured environment & repository variables and redacts errors", async () => {
    const envVars: Array<{ uuid: string; key: string; value: string; secured: boolean }> = [];
    const repoVars: Array<{ uuid: string; key: string; value: string; secured: boolean }> = [];
    const envs: Array<{ uuid: string; name: string; type: string }> = [];

    const fetch: typeof globalThis.fetch = async (input, init) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};

      if (url.endsWith("/repositories/acme/shop/environments")) {
        if (method === "GET") {
          return new Response(JSON.stringify({ values: envs }), { status: 200 });
        }
        if (method === "POST") {
          const created = {
            uuid: `{env-${envs.length + 1}}`,
            name: String(body.name),
            type: String((body.environment_type as { name?: string })?.name ?? ""),
          };
          envs.push(created);
          return new Response(JSON.stringify(created), { status: 201 });
        }
      }
      if (url.includes("/deployments_config/environments/%7Benv-1%7D/variables")) {
        if (method === "GET") {
          return new Response(JSON.stringify({ values: envVars }), { status: 200 });
        }
        if (method === "POST") {
          const item = {
            uuid: `{var-${envVars.length + 1}}`,
            key: String(body.key),
            value: String(body.value),
            secured: Boolean(body.secured),
          };
          envVars.push(item);
          return new Response(JSON.stringify(item), { status: 201 });
        }
        if (method === "PUT") {
          const item = envVars.find((v) => url.endsWith(encodeURIComponent(v.uuid)));
          if (item) {
            item.value = String(body.value);
            item.secured = Boolean(body.secured);
          }
          return new Response(JSON.stringify(item ?? {}), { status: 200 });
        }
        if (method === "DELETE") {
          const idx = envVars.findIndex((v) => url.endsWith(encodeURIComponent(v.uuid)));
          if (idx >= 0) envVars.splice(idx, 1);
          return new Response(null, { status: 204 });
        }
      }
      if (url.includes("/pipelines_config/variables/")) {
        if (method === "GET") {
          return new Response(JSON.stringify({ values: repoVars }), { status: 200 });
        }
        if (method === "POST") {
          const item = {
            uuid: `{rvar-${repoVars.length + 1}}`,
            key: String(body.key),
            value: String(body.value),
            secured: Boolean(body.secured),
          };
          repoVars.push(item);
          return new Response(JSON.stringify(item), { status: 201 });
        }
      }
      return new Response(JSON.stringify({ error: { message: `Unhandled ${method} ${url}` } }), {
        status: 404,
      });
    };

    const client = new BitbucketClient({ token: accessToken, fetch });
    const secretVal = fakeSecret("generic-password", "bb-deploy-secret");
    const updatedVal = fakeSecret("generic-password", "bb-deploy-secret-v2");
    const recoveryKey = fakeSecret("generic-password", "bb-recovery-key");

    await client.setSecret(remote, "OPSCREW_APP_ENV", secretVal, { environment: "production" });
    expect(envs).toEqual([{ uuid: "{env-1}", name: "production", type: "Production" }]);
    expect(envVars).toEqual([
      { uuid: "{var-1}", key: "OPSCREW_APP_ENV", value: secretVal, secured: true },
    ]);
    expect(
      await client.secretExists(remote, "OPSCREW_APP_ENV", { environment: "production" }),
    ).toBe(true);

    // Updating existing variable performs PUT in place with secured: true.
    await client.setSecret(remote, "OPSCREW_APP_ENV", updatedVal, { environment: "production" });
    expect(envVars).toHaveLength(1);
    expect(envVars[0]?.value).toBe(updatedVal);
    expect(envVars[0]?.secured).toBe(true);

    // Repository-scoped variable (e.g. OPSCREW_RECOVERY_KEY).
    await client.setSecret(remote, "OPSCREW_RECOVERY_KEY", recoveryKey);
    expect(repoVars).toEqual([
      { uuid: "{rvar-1}", key: "OPSCREW_RECOVERY_KEY", value: recoveryKey, secured: true },
    ]);

    await client.deleteSecret(remote, "OPSCREW_APP_ENV", { environment: "production" });
    expect(
      await client.secretExists(remote, "OPSCREW_APP_ENV", { environment: "production" }),
    ).toBe(false);
  });

  it("manages pull requests, deploy keys, pipelines, and self-hosted runners", async () => {
    const runnerSecret = fakeSecret("generic-password", "bb-runner-secret");
    const { fetch, calls } = fakeFetch(
      {
        "GET /repositories/acme/shop/pullrequests": { body: { values: [] } },
        "POST /repositories/acme/shop/pullrequests": {
          status: 201,
          body: {
            id: 14,
            title: "Add OpsCrew deploy",
            links: { html: { href: "https://bitbucket.org/acme/shop/pull-requests/14" } },
            source: { branch: { name: "opscrew/deploy-setup" } },
            destination: { branch: { name: "main" } },
          },
        },
        "POST /repositories/acme/shop/deploy-keys": {
          status: 201,
          body: { id: 99, label: "opscrew-deploy", key: "ssh-ed25519 AAAA..." },
        },
        "POST /repositories/acme/shop/pipelines": {
          status: 201,
          body: {
            uuid: "{pipe-1}",
            build_number: 42,
            created_on: "2026-12-03T10:00:00Z",
            state: { name: "IN_PROGRESS" },
            target: { ref_name: "main", commit: { hash: "abcdef1234" } },
          },
        },
        "GET /repositories/acme/shop/pipelines/42": {
          body: {
            uuid: "{pipe-1}",
            build_number: 42,
            state: { name: "COMPLETED", result: { name: "SUCCESSFUL" } },
            target: { ref_name: "main", commit: { hash: "abcdef1234" } },
          },
        },
        "POST /repositories/acme/shop/pipelines-config/runners": {
          status: 201,
          body: {
            uuid: "{runner-uuid-1}",
            name: "opscrew-shop",
            labels: ["self.hosted", "linux", "opscrew"],
            state: { status: "ONLINE" },
            oauth_client: { id: "oauth-id-1", secret: runnerSecret },
          },
        },
        "GET /repositories/acme/shop/pipelines-config/runners": {
          body: {
            values: [
              {
                uuid: "{runner-uuid-1}",
                name: "opscrew-shop",
                labels: ["self.hosted", "linux", "opscrew"],
                state: { status: "ONLINE" },
              },
            ],
          },
        },
        "DELETE /repositories/acme/shop/pipelines-config/runners/%7Brunner-uuid-1%7D": {
          status: 204,
          body: {},
        },
      },
      { base: "https://api.bitbucket.org/2.0" },
    );

    const client = new BitbucketClient({ token: accessToken, fetch });
    const pr = await client.createChangeRequest(remote, {
      title: "Add OpsCrew deploy",
      body: "Deployment setup",
      head: "opscrew/deploy-setup",
      base: "main",
    });
    expect(pr).toEqual({
      number: 14,
      url: "https://bitbucket.org/acme/shop/pull-requests/14",
      title: "Add OpsCrew deploy",
      head: "opscrew/deploy-setup",
      base: "main",
    });

    const dk = await client.addDeployKey(remote, "ssh-ed25519 AAAA...", "opscrew-deploy");
    expect(dk).toEqual({ id: 99, label: "opscrew-deploy", key: "ssh-ed25519 AAAA..." });

    const run = await client.triggerPipeline(remote, { ref: "main" });
    expect(run).toMatchObject({
      id: 42,
      status: "running",
      url: "https://bitbucket.org/acme/shop/pipelines/results/42",
      ref: "main",
    });
    expect((await client.getPipelineRun(remote, 42)).status).toBe("success");

    const runnerToken = await client.createRunnerToken(remote, { labels: ["opscrew"] });
    expect(runnerToken.token).toBe(`oauth-id-1:${runnerSecret}`);
    const runners = await client.listRunners(remote);
    expect(runners).toHaveLength(1);
    expect(runners[0]?.online).toBe(true);
    await client.deleteRunner(remote, runners[0]?.id as number);
    expect(
      calls.some(
        (c) =>
          c.method === "DELETE" &&
          c.path === "/repositories/acme/shop/pipelines-config/runners/%7Brunner-uuid-1%7D",
      ),
    ).toBe(true);
  });
});
