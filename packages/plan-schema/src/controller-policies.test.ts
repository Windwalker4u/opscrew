import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import {
  APP_SERVER,
  AutoscalePolicySchema,
  CrashLoopRollbackPolicySchema,
  checkAutoscalePolicyForPlan,
  controllerInstallIssues,
  DEFAULT_AUTOSCALE_COOLDOWN_SECONDS,
  DEFAULT_TRIGGER_SUSTAINED_SECONDS,
  DeployPlanSchema,
  imageRepositoryOf,
  PinnedReleaseDigestSchema,
  parseArtifact,
  previousReleaseTag,
  validateAutoscalePolicyForPlan,
} from "./index";

const FIXTURES = new URL("./__fixtures__/", import.meta.url);
const fixture = (name: string) => readFile(new URL(name, FIXTURES), "utf8");
const key = () => randomBytes(32).toString("base64");

async function basePlan() {
  return parseArtifact("plan", await fixture("plan.yaml"), "fixture");
}

function networkFor(extraServers: readonly string[]) {
  return {
    range: "10.200.4.0/24",
    members: [
      { name: APP_SERVER, address: "10.200.4.1", port: 51820, publicKey: key() },
      ...extraServers.map((name, i) => ({
        name,
        address: `10.200.4.${i + 2}`,
        port: 51820,
        publicKey: key(),
      })),
    ],
  };
}

describe("058 controller policy schemas (plan-schema)", () => {
  it("does NOT accept unimplemented scaling.autoscale or scaling.crashLoopRollback in DeployPlanSchema", async () => {
    const plan = await basePlan();
    const withAutoscale = DeployPlanSchema.safeParse({
      ...plan,
      scaling: {
        autoscale: {
          minCopies: 1,
          maxCopies: 2,
          monthlyBudgetCap: { amount: 50, currency: "EUR" },
          triggers: [{ metric: "cpu_percent", scaleOutAbove: 75, scaleInBelow: 30 }],
        },
      },
    });
    expect(withAutoscale.success).toBe(false);

    const withCrashLoop = DeployPlanSchema.safeParse({
      ...plan,
      scaling: { crashLoopRollback: {} },
    });
    expect(withCrashLoop.success).toBe(false);
  });

  it("parses AutoscalePolicySchema with defaults and enforces statelessCopies & maxCopies bounds", () => {
    const parsed = AutoscalePolicySchema.parse({
      app: "shop",
      environment: "prod",
      statelessCopies: ["web-2", "web-3"],
      minCopies: 1,
      maxCopies: 3,
      triggers: [{ metric: "cpu_percent", scaleOutAbove: 75, scaleInBelow: 30 }],
      monthlyBudgetCap: { amount: 80, currency: "EUR" },
    });
    expect(parsed.cooldownSeconds).toBe(DEFAULT_AUTOSCALE_COOLDOWN_SECONDS);
    expect(parsed.allowScaleInRemoval).toBe(false);
    expect(parsed.triggers[0]?.sustainedSeconds).toBe(DEFAULT_TRIGGER_SUSTAINED_SECONDS);

    // Rejects maxCopies > 1 + statelessCopies.length
    expect(() =>
      AutoscalePolicySchema.parse({
        app: "shop",
        environment: "prod",
        statelessCopies: ["web-2"],
        minCopies: 1,
        maxCopies: 3,
        triggers: [{ metric: "cpu_percent", scaleOutAbove: 75, scaleInBelow: 30 }],
        monthlyBudgetCap: { amount: 80, currency: "EUR" },
      }),
    ).toThrow(/maxCopies/);

    // Rejects primary "app" in statelessCopies
    expect(() =>
      AutoscalePolicySchema.parse({
        app: "shop",
        environment: "prod",
        statelessCopies: ["app", "web-2"],
        minCopies: 1,
        maxCopies: 2,
        triggers: [{ metric: "cpu_percent", scaleOutAbove: 75, scaleInBelow: 30 }],
        monthlyBudgetCap: { amount: 80, currency: "EUR" },
      }),
    ).toThrow(/primary.*app/);

    // Rejects NaN / Infinity / oscillating triggers
    expect(() =>
      AutoscalePolicySchema.parse({
        app: "shop",
        environment: "prod",
        statelessCopies: ["web-2"],
        minCopies: 1,
        maxCopies: 2,
        triggers: [{ metric: "cpu_percent", scaleOutAbove: 50, scaleInBelow: 50 }],
        monthlyBudgetCap: { amount: 80, currency: "EUR" },
      }),
    ).toThrow(/scaleInBelow/);
    expect(() =>
      AutoscalePolicySchema.parse({
        app: "shop",
        environment: "prod",
        statelessCopies: ["web-2"],
        minCopies: 1,
        maxCopies: 2,
        triggers: [{ metric: "cpu_percent", scaleOutAbove: 75, scaleInBelow: 30 }],
        monthlyBudgetCap: { amount: Number.NaN, currency: "EUR" },
      }),
    ).toThrow();
  });

  it("checks statelessCopies against app.servers and refuses any server hosting a service", async () => {
    const base = await basePlan();
    const db = base.services.find((s) => s.kind === "postgres");
    const plan = DeployPlanSchema.parse({
      ...base,
      app: { ...base.app, servers: ["web-2", "db-node"] },
      servers: [
        {
          name: "web-2",
          target: {
            provider: "hetzner",
            mode: "vps-compose",
            location: "fsn1",
            serverType: "cx22",
            backups: false,
          },
        },
        {
          name: "db-node",
          target: {
            provider: "hetzner",
            mode: "vps-compose",
            location: "fsn1",
            serverType: "cx22",
            backups: false,
          },
        },
      ],
      services: db ? [{ ...db, server: "db-node" }] : [],
      network: networkFor(["web-2", "db-node"]),
    });

    // Valid: web-2 is in app.servers and hosts no services
    const valid = validateAutoscalePolicyForPlan(
      {
        app: "shop",
        environment: "prod",
        statelessCopies: ["web-2"],
        minCopies: 1,
        maxCopies: 2,
        triggers: [{ metric: "cpu_percent", scaleOutAbove: 75, scaleInBelow: 30 }],
        monthlyBudgetCap: { amount: 80, currency: "EUR" },
      },
      plan,
    );
    expect(valid.statelessCopies).toEqual(["web-2"]);

    // Refused: db-node hosts postgres
    const hostingDb = checkAutoscalePolicyForPlan(
      {
        app: "shop",
        environment: "prod",
        statelessCopies: ["db-node"],
        minCopies: 1,
        maxCopies: 2,
        triggers: [{ metric: "cpu_percent", scaleOutAbove: 75, scaleInBelow: 30 }],
        monthlyBudgetCap: { amount: 80, currency: "EUR" },
      },
      plan,
    );
    expect(hostingDb.ok).toBe(false);
    if (!hostingDb.ok) {
      expect(hostingDb.issues.join(" ")).toContain("hosts stateful service");
    }

    // Refused: "db" is not in app.servers
    const unknownCopy = checkAutoscalePolicyForPlan(
      {
        app: "shop",
        environment: "prod",
        statelessCopies: ["db"],
        minCopies: 1,
        maxCopies: 2,
        triggers: [{ metric: "cpu_percent", scaleOutAbove: 75, scaleInBelow: 30 }],
        monthlyBudgetCap: { amount: 80, currency: "EUR" },
      },
      plan,
    );
    expect(unknownCopy.ok).toBe(false);
    if (!unknownCopy.ok) {
      expect(unknownCopy.issues.join(" ")).toContain("not declared in app.servers");
    }
  });

  it("parses CrashLoopRollbackPolicySchema and PinnedReleaseDigestSchema", () => {
    const policy = CrashLoopRollbackPolicySchema.parse({ app: "shop", environment: "prod" });
    expect(policy).toEqual({
      app: "shop",
      environment: "prod",
      restartThreshold: 3,
      observationWindowSeconds: 300,
      previousReleaseSource: "opscrew-previous-tag",
    });
    expect(previousReleaseTag("prod")).toBe("opscrew-prod-previous");

    const digest = `ghcr.io/acme/shop@sha256:${"a".repeat(64)}`;
    expect(PinnedReleaseDigestSchema.parse(digest)).toBe(digest);
    expect(imageRepositoryOf(digest)).toBe("ghcr.io/acme/shop");
    expect(PinnedReleaseDigestSchema.safeParse("attacker/image:latest").success).toBe(false);
    expect(PinnedReleaseDigestSchema.safeParse("ghcr.io/acme/shop@sha256:short").success).toBe(
      false,
    );
  });

  it("checks every ADR 0042 version 1 install refusal in controllerInstallIssues", async () => {
    const base = await basePlan();
    const validPlan = DeployPlanSchema.parse({
      ...base,
      app: { ...base.app, servers: ["web-2"] },
      servers: [
        {
          name: "web-2",
          target: {
            provider: "hetzner",
            mode: "vps-compose",
            location: "fsn1",
            serverType: "cx22",
            backups: false,
          },
        },
      ],
      services: [],
      network: networkFor(["web-2"]),
      observability: { ...base.observability, check: { enabled: true } },
    });
    const validAutoscale = {
      app: "shop",
      environment: "prod",
      statelessCopies: ["web-2"],
      minCopies: 1,
      maxCopies: 2,
      triggers: [{ metric: "cpu_percent" as const, scaleOutAbove: 75, scaleInBelow: 30 }],
      monthlyBudgetCap: { amount: 40, currency: "EUR" as const },
    };
    const validCrashLoop = {
      app: "shop",
      environment: "prod",
      previousReleaseSource: "recorded-digest" as const,
    };

    // Valid cloud server install (both controllers) -> zero issues
    expect(
      controllerInstallIssues(validPlan, {
        autoscale: validAutoscale,
        crashLoop: validCrashLoop,
        loadBalancerKind: "edge",
        fullPoolMonthlyCost: { amount: 30, currency: "EUR" },
      }),
    ).toEqual([]);

    // Home server allows crash-loop alone, refuses autoscale
    const homePlan = DeployPlanSchema.parse({
      ...base,
      target: {
        provider: "own",
        mode: "vps-compose",
        arch: "amd64",
        access: "public",
        home: { ipv4: true },
        edge: "caddy",
      },
      dns: {
        provider: "cloudflare",
        domain: "shop.example.com",
        zone: "example.com",
        proxied: true,
        www: false,
      },
      security: { ...base.security, httpAllowedFrom: "edge" },
      environment: { deploySource: { from: "main" }, runner: "server" },
      services: [],
      observability: { ...base.observability, check: { enabled: true } },
    });
    expect(controllerInstallIssues(homePlan, { crashLoop: validCrashLoop })).toEqual([]);
    expect(
      controllerInstallIssues(homePlan, {
        autoscale: validAutoscale,
        fullPoolMonthlyCost: { amount: 0, currency: "EUR" },
      }).join(" "),
    ).toContain("home server");

    // Table of refusals (ADR 0042 follow-up PR 1)
    const table: Array<{
      name: string;
      plan: typeof validPlan;
      facts: Parameters<typeof controllerInstallIssues>[1];
      match: RegExp;
    }> = [
      {
        name: "shared server (otherApps)",
        plan: validPlan,
        facts: { crashLoop: validCrashLoop, otherApps: ["blog"] },
        match: /shared with other app\(s\) \(blog\)/i,
      },
      {
        name: "shared with previews",
        plan: validPlan,
        facts: { crashLoop: validCrashLoop, sharedWithPreviews: true },
        match: /pull-request previews/i,
      },
      {
        name: "other app runner",
        plan: validPlan,
        facts: { crashLoop: validCrashLoop, otherAppRunner: true },
        match: /another app's deploy runner/i,
      },
      {
        name: "misplaced copy-control key",
        plan: validPlan,
        facts: { crashLoop: validCrashLoop, copyKeyMisplaced: true },
        match: /copy-control SSH key/i,
      },
      {
        name: "preview environment",
        plan: {
          ...validPlan,
          environment: {
            name: "preview",
            deploySource: { from: "branch" },
            runner: "github",
            previews: {
              domain: "previews.example.com",
              cap: 3,
              lifetimeDays: 7,
              ttlHours: 168,
            },
          },
        } as unknown as typeof validPlan,
        facts: { crashLoop: validCrashLoop },
        match: /preview environment/i,
      },
      {
        name: "non-server target (portainer)",
        plan: {
          ...validPlan,
          target: {
            provider: "portainer",
            mode: "portainer-stack",
            arch: "amd64",
            environment: "local",
            web: { mode: "caddy" },
            redeploy: "api",
          },
        } as unknown as typeof validPlan,
        facts: { crashLoop: validCrashLoop },
        match: /not portainer/i,
      },
      {
        name: "provider load balancer kind",
        plan: validPlan,
        facts: {
          autoscale: validAutoscale,
          loadBalancerKind: "provider",
          fullPoolMonthlyCost: { amount: 30, currency: "EUR" },
        },
        match: /edge load balancer \(not provider\)/i,
      },
      {
        name: "cloudflare load balancer kind",
        plan: validPlan,
        facts: {
          autoscale: validAutoscale,
          loadBalancerKind: "cloudflare",
          fullPoolMonthlyCost: { amount: 30, currency: "EUR" },
        },
        match: /edge load balancer \(not cloudflare\)/i,
      },
      {
        name: "unmeasured request_latency_ms metric",
        plan: validPlan,
        facts: {
          autoscale: {
            ...validAutoscale,
            triggers: [{ metric: "request_latency_ms", scaleOutAbove: 500, scaleInBelow: 200 }],
          },
          loadBalancerKind: "edge",
          fullPoolMonthlyCost: { amount: 30, currency: "EUR" },
        },
        match: /request_latency_ms/i,
      },
      {
        name: "no alert path",
        plan: {
          ...validPlan,
          observability: { ...validPlan.observability, check: { enabled: false } },
        },
        facts: { crashLoop: validCrashLoop },
        match: /alert path/i,
      },
      {
        name: "opscrew-previous-tag on a server",
        plan: validPlan,
        facts: {
          crashLoop: { ...validCrashLoop, previousReleaseSource: "opscrew-previous-tag" },
        },
        match: /opscrew-previous-tag.*recorded-digest/i,
      },
      {
        name: "full kept pool over monthlyBudgetCap",
        plan: validPlan,
        facts: {
          autoscale: validAutoscale,
          loadBalancerKind: "edge",
          fullPoolMonthlyCost: { amount: 45, currency: "EUR" },
        },
        match: /exceeds monthlyBudgetCap/i,
      },
    ];

    for (const row of table) {
      const issues = controllerInstallIssues(row.plan, row.facts);
      expect(issues.length, row.name).toBeGreaterThan(0);
      expect(issues.join(" "), row.name).toMatch(row.match);
    }
  });
});
