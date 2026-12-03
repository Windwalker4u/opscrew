import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import {
  APP_SERVER,
  AutoscalePolicySchema,
  CrashLoopRollbackPolicySchema,
  checkAutoscalePolicyForPlan,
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
});
