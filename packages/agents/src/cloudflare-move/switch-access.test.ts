// Feature 055: Cloudflare account move Access protection (`protectInB` and `accessHostnames`):
// - groups apex + www into a single Access application covering both destinations in B;
// - never creates a tunnel CNAME for a non-tunnel `kind: "app"` entry even when `opscrew-<name>`
//   exists for a Portainer/Beszel subdomain;
// - creates tunnel CNAMEs for tunnel-backed `"app-tunnel"` entries;
// - includes preview wildcard hostnames in move marks.
import type { AccessApplicationInput } from "@opscrew/connector-cloudflare";
import { DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { testPlan } from "../testing";
import { accessHostnames, type MoveMark, type ReadMark } from "./marks";
import { protectInB } from "./switch-access";
import type { MoveSession, MoveZone } from "./types";

const ZONE = "example.com";

function makeSession(options: {
  tunnels?: Array<{ id: string; name: string }>;
  policies?: Array<{ id: string; name: string }>;
  existingApps?: Array<{ id: string; name: string; domain?: string }>;
  existingRecords?: Array<{ id: string; type: string; name: string; content: string }>;
}) {
  const createdApps: AccessApplicationInput[] = [];
  const createdRecords: Array<{ type: string; name: string; content: string }> = [];
  const bClient = {
    listAccessApplications: async () => options.existingApps ?? [],
    listAccessPolicies: async () =>
      options.policies ?? [
        { id: "pol-app", name: "OpsCrew app (shop)" },
        { id: "pol-portainer", name: "OpsCrew Portainer (shop)" },
      ],
    accessIdentityProviders: async () => [
      { id: "idp-otp", type: "onetimepin", name: "One-time PIN" },
    ],
    createAccessApplication: async (_accountId: string, input: AccessApplicationInput) => {
      createdApps.push(input);
      return `app-${createdApps.length}`;
    },
    listZoneRecords: async () => options.existingRecords ?? [],
    listTunnels: async () => options.tunnels ?? [],
    createZoneRecords: async (
      _zoneId: string,
      records: Array<{ type: string; name: string; content: string }>,
    ) => {
      createdRecords.push(...records);
    },
  };
  const session = {
    zone: ZONE,
    command: "opscrew cloudflare move",
    deps: {
      reporter: { step: () => undefined, info: () => undefined },
      audit: { append: async () => undefined },
    },
    accounts: {
      b: {
        accountId: "acc-b",
        client: bClient,
      },
    },
  } as unknown as MoveSession;
  const zone: MoveZone = { id: "zone-b", name: ZONE, status: "active", nameServers: [] };
  return { session, zone, createdApps, createdRecords };
}

describe("cloudflare-move switch-access (Feature 055)", () => {
  it("protects BOTH apex and www in one Access application and does NOT create a clashing tunnel CNAME for non-tunnel apps even when opscrew-<name> exists for Portainer", async () => {
    const { session, zone, createdApps, createdRecords } = makeSession({
      tunnels: [{ id: "tun-portainer", name: "opscrew-shop" }],
      existingRecords: [
        { id: "rec-a", type: "A", name: "shop.example.com", content: "203.0.113.10" },
      ],
    });
    const mark: MoveMark = {
      app: "shop",
      envs: ["prod"],
      hosts: ["shop.example.com", "www.shop.example.com", "portainer.example.com"],
      sites: [],
      access: [
        { hostname: "portainer.example.com", kind: "portainer", environment: "prod" },
        { hostname: "shop.example.com", kind: "app", environment: "prod" },
        { hostname: "www.shop.example.com", kind: "app", environment: "prod" },
      ],
    };
    const read: ReadMark = { name: "_opscrew-move.shop-12345678.example.com", ids: ["1"], mark };

    await protectInB(session, [read], zone);

    // One Access app for Portainer + ONE Access app for shop covering BOTH apex and www destinations!
    expect(createdApps).toHaveLength(2);
    const appAccess = createdApps.find((a) => a.name === "OpsCrew app (shop)");
    expect(appAccess).toMatchObject({
      domain: "shop.example.com",
      destinations: ["shop.example.com", "www.shop.example.com"],
      policies: [{ id: "pol-app", precedence: 1 }],
      allowedIdps: ["idp-otp"],
    });

    // Tunnel CNAME created ONLY for Portainer — NEVER for non-tunnel shop.example.com or www!
    expect(createdRecords.map((r) => r.name)).toEqual(["portainer.example.com"]);
  });

  it("creates tunnel CNAMEs for tunnel-backed app-tunnel hostnames and marks previews wildcard Access", async () => {
    const { session, zone, createdApps, createdRecords } = makeSession({
      tunnels: [{ id: "tun-app", name: "opscrew-shop" }],
    });
    const mark: MoveMark = {
      app: "shop",
      envs: ["prod"],
      hosts: ["shop.example.com", "www.shop.example.com"],
      sites: [],
      access: [
        { hostname: "shop.example.com", kind: "app-tunnel", environment: "prod" },
        { hostname: "www.shop.example.com", kind: "app-tunnel", environment: "prod" },
      ],
    };
    await protectInB(
      session,
      [{ name: "_opscrew-move.shop-12345678.example.com", ids: ["1"], mark }],
      zone,
    );
    expect(createdApps).toHaveLength(1);
    expect(createdApps[0]?.destinations).toEqual(["shop.example.com", "www.shop.example.com"]);
    expect(createdRecords.map((r) => r.name)).toEqual(["shop.example.com", "www.shop.example.com"]);

    // accessHostnames tags non-tunnel VPS with Portainer as "app" (not "app-tunnel") and includes previews wildcard.
    const base = testPlan({ domain: ZONE, www: true });
    const vpsWithAccess = DeployPlanSchema.parse({
      ...base,
      dns: { ...base.dns, provider: "cloudflare", zone: ZONE, proxied: true, www: true },
      security: {
        ...base.security,
        httpAllowedFrom: "edge",
        cloudflareAccess: { allowedEmails: ["dev@example.com"] },
      },
    });
    expect(accessHostnames(vpsWithAccess, ZONE)).toEqual([
      { hostname: ZONE, kind: "app" },
      { hostname: `www.${ZONE}`, kind: "app" },
    ]);

    const previewsWithAccess = DeployPlanSchema.parse({
      ...base,
      app: { ...base.app, name: "shop-previews" },
      dns: { provider: "cloudflare", zone: ZONE, proxied: true, www: false },
      environment: {
        name: "previews",
        previews: { domain: `preview.${ZONE}` },
      },
      security: {
        ...base.security,
        httpAllowedFrom: "edge",
        cloudflareAccess: { allowedEmails: ["dev@example.com"] },
      },
    });
    expect(accessHostnames(previewsWithAccess, ZONE)).toEqual([
      { hostname: `*.preview.${ZONE}`, kind: "app" },
    ]);
  });
});
