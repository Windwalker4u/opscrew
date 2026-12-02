import { DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { testContext, testPlan } from "../__fixtures__/plans";
import { renderPortainerStack } from "../portainer-target";
import { renderPreviewRecipe } from "../previews";
import { renderCaddyfile, renderEdgeSite } from "../runtime";
import { switchCommands } from "../workflow/switch";

const BCRYPT_HASH = "$2b$10$.TtQJ4Jr6isd4Hp.mVfZeuh6Gws4rOQ/vdBczhDx.19NFK0Y84Dle";

function withBasicAuth(
  options: {
    edge?: "caddy" | "nginx" | "openlitespeed";
    domain?: string;
    proxied?: boolean;
    healthPath?: string;
    realm?: string;
  } = {},
) {
  const base = testPlan({ domain: options.domain ?? "staging.example.com" });
  return DeployPlanSchema.parse({
    ...base,
    app: {
      ...base.app,
      ...(options.healthPath === undefined ? {} : { healthPath: options.healthPath }),
    },
    target: {
      ...base.target,
      ...(options.edge === undefined ? {} : { edge: options.edge }),
    },
    dns: {
      ...base.dns,
      ...(options.proxied === undefined ? {} : { proxied: options.proxied }),
    },
    security: {
      ...base.security,
      basicAuth: {
        username: "preview",
        passwordHash: BCRYPT_HASH,
        ...(options.realm === undefined ? {} : { realm: options.realm }),
      },
    },
  });
}

describe("HTTP Basic Auth across Caddy, nginx, and OpenLiteSpeed (055)", () => {
  const ctx = testContext({ acmeEmail: "ops@example.com" });

  it("renders Caddy basic_auth with health-route matcher and bcrypt hash", () => {
    const plan = withBasicAuth({ domain: "staging.example.com", healthPath: "/api/health" });
    const file = renderCaddyfile(plan, ctx);
    expect(file.content).toContain("@opscrew_basic_auth {");
    expect(file.content).toContain("\tnot path /api/health");
    expect(file.content).toContain('basic_auth @opscrew_basic_auth bcrypt "Restricted" {');
    expect(file.content).toContain(`\t\tpreview ${BCRYPT_HASH}`);
  });

  it("propagates Caddy basic_auth into preview recipes", () => {
    const base = testPlan({ domain: "example.com" });
    const plan = DeployPlanSchema.parse({
      ...base,
      environment: {
        name: "preview",
        previews: { domain: "previews.example.net", cap: 3, lifetimeDays: 7 },
      },
      app: { ...base.app, name: "shop-preview", healthPath: "/healthz" },
      dns: { provider: "cloudflare", zone: "previews.example.net", proxied: true, www: false },
      security: {
        ...base.security,
        httpAllowedFrom: "edge",
        basicAuth: { username: "reviewer", passwordHash: BCRYPT_HASH, realm: "PR Preview" },
      },
    });
    const recipe = renderPreviewRecipe(plan, {
      repository: "acme/shop",
      imageName: "ghcr.io/acme/shop",
      env: { app: "NODE_ENV=production\n", services: {} },
    });
    const caddy = recipe.find((f) => f.path.endsWith(".caddy"));
    expect(caddy?.content).toContain("\tnot path /healthz");
    expect(caddy?.content).toContain('basic_auth @opscrew_basic_auth bcrypt "PR Preview" {');
    expect(caddy?.content).toContain(`\t\treviewer ${BCRYPT_HASH}`);
  });

  it("leaves both healthPath and Portainer version path open in Portainer stacks and escapes $ for Compose", () => {
    const base = testPlan({ domain: "staging.example.com" });
    const plan = DeployPlanSchema.parse({
      ...base,
      app: { ...base.app, healthPath: "/health" },
      target: {
        provider: "portainer",
        mode: "portainer-stack",
        environmentId: 1,
        arch: "amd64",
        redeploy: "updater",
        web: { mode: "caddy" },
      },
      security: {
        ...base.security,
        basicAuth: { username: "ops", passwordHash: BCRYPT_HASH },
      },
    });
    const stack = renderPortainerStack(plan, ctx);
    expect(stack.content).toContain("not path /health /.well-known/opscrew-version");
    // Compose interpolates configs.content, so `$2b$10$...` must be escaped as `$$2b$$10$$...`.
    expect(stack.content).toContain(`ops ${BCRYPT_HASH.replaceAll("$", "$$")}`);
  });

  it("renders nginx server-level auth_basic, exact health exemption, ACME exemption, and .htpasswd file", () => {
    const plan = withBasicAuth({
      edge: "nginx",
      domain: "staging.example.com",
      proxied: false,
      healthPath: "/healthz",
      realm: "Staging",
    });
    const files = renderEdgeSite(plan, ctx);
    const conf = files.find((f) => f.path.endsWith("/shop.conf"));
    const httpConf = files.find((f) => f.path.endsWith("/shop.http.conf"));
    const htpasswd = files.find((f) => f.path.endsWith("/shop.htpasswd"));
    expect(conf?.content).toContain('auth_basic "Staging";');
    expect(conf?.content).toContain("auth_basic_user_file /etc/nginx/sites/shop.htpasswd;");
    expect(conf?.content).toContain("location = /healthz {\n\t\tauth_basic off;");
    expect(httpConf?.content).toContain(
      "location /.well-known/acme-challenge/ {\n\t\tauth_basic off;",
    );
    expect(htpasswd?.content).toBe(`preview:${BCRYPT_HASH}\n`);
  });

  it("renders OpenLiteSpeed realm, userDB, protected context /, exact health regex context, and .htpasswd", () => {
    const plan = withBasicAuth({
      edge: "openlitespeed",
      domain: "staging.example.com",
      proxied: false,
      healthPath: "/api/health.json",
      realm: "Private Beta",
    });
    const files = renderEdgeSite(plan, ctx);
    const vhconf = files.find((f) => f.path.endsWith("/shop.vhconf"));
    const htpasswd = files.find((f) => f.path.endsWith("/shop.htpasswd"));
    expect(vhconf?.content).toContain("realm opscrew_basic_auth {");
    expect(vhconf?.content).toContain(
      "location              /usr/local/lsws/conf/sites/shop.htpasswd",
    );
    expect(vhconf?.content).toContain("realm                   opscrew_basic_auth");
    expect(vhconf?.content).toContain('authName                "Private Beta"');
    expect(vhconf?.content).toContain("required                valid-user");
    expect(vhconf?.content).toContain("context exp:^/api/health\\.json$ {");
    expect(htpasswd?.content).toBe(`preview:${BCRYPT_HASH}\n`);
  });

  it("installs, backs up, restores, and cleans up .htpasswd in edgeCommands for nginx/OpenLiteSpeed", () => {
    const nginxPlan = withBasicAuth({ edge: "nginx", domain: "staging.example.com" });
    const withAuth = switchCommands(nginxPlan, [], {
      originTls: false,
      additions: false,
      basicAuth: true,
    }).join("\n");
    expect(withAuth).toContain('cp edge/sites/shop.htpasswd "$EDGE_DIR"/sites/shop.htpasswd');
    expect(withAuth).toContain('cp .htpasswd.previous "$EDGE_DIR"/sites/shop.htpasswd');

    const base = testPlan({ domain: "staging.example.com" });
    const plainNginx = DeployPlanSchema.parse({
      ...base,
      target: { ...base.target, edge: "nginx" },
    });
    const withoutAuth = switchCommands(plainNginx, [], {
      originTls: false,
      additions: false,
    }).join("\n");
    expect(withoutAuth).toContain('rm -f "$EDGE_DIR"/sites/shop.htpasswd');
  });
});
