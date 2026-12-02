import { OPSCREW_MANAGED_COMMENT } from "@opscrew/connector-cloudflare";
import type { IacEngine } from "@opscrew/contracts";
import { canonicalJson, OpsCrewError, sha256Hex } from "@opscrew/core";
import type { DeployPlan } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { createTestPhaseDeps, ScriptedApprovalHandler } from "../testing";
import { fakeManagedZone } from "./__fixtures__/cloudflare-zone";
import { PlanRefusedError } from "./approvals";
import {
  type ManagedDnsName,
  managedDnsNames,
  planManagedDnsDeletion,
  removeManagedDns,
} from "./managed-dns-removal";

const ZONE = "example.com";
const DOMAIN = `shop.${ZONE}`;
const APP = "shop";
const VALIDATION = `_abc.${DOMAIN}`;

const NAMES: ManagedDnsName[] = [
  { name: DOMAIN, types: ["A", "AAAA", "CNAME"] },
  { name: VALIDATION, types: ["CNAME"] },
];

const plan = (provider = "cloudflare", domain: string | null = DOMAIN) =>
  ({
    app: { name: APP },
    dns: { provider, ...(domain === null ? {} : { domain }) },
    infra: { dir: "infra" },
  }) as unknown as DeployPlan;

/** A zone with OpsCrew's two records for the app, and records OpsCrew must never delete. */
function withRecords() {
  const cf = fakeManagedZone(ZONE);
  const { fake, zone } = cf;
  const app = fake.addRecord(zone, {
    type: "A",
    name: DOMAIN,
    content: "34.120.0.10",
    comment: OPSCREW_MANAGED_COMMENT,
  });
  const validation = fake.addRecord(zone, {
    type: "CNAME",
    name: VALIDATION,
    content: "_xyz.acm-validations.aws",
    comment: OPSCREW_MANAGED_COMMENT,
  });
  // The user's own TXT at the domain, OpsCrew's CAA there (another type) and OpsCrew's record of
  // another name: they stay.
  fake.addRecord(zone, { type: "TXT", name: DOMAIN, content: '"the user\'s own"' });
  fake.addRecord(zone, {
    type: "CAA",
    name: DOMAIN,
    data: { flags: 0, tag: "issue", value: "letsencrypt.org" },
    comment: OPSCREW_MANAGED_COMMENT,
  });
  fake.addRecord(zone, {
    type: "A",
    name: `blog.${ZONE}`,
    content: "34.120.0.11",
    comment: OPSCREW_MANAGED_COMMENT,
  });
  return { ...cf, app, validation };
}

async function depsFor(cf: ReturnType<typeof fakeManagedZone>, answers?: boolean[]) {
  const handler = new ScriptedApprovalHandler(answers);
  const deps = await createTestPhaseDeps({
    approvalHandler: handler,
    env: { CLOUDFLARE_API_TOKEN: cf.token },
  });
  deps.fetch = cf.fake.fetch;
  return { deps, handler };
}

const remaining = (cf: ReturnType<typeof fakeManagedZone>) =>
  cf.zone.records.map((record) => `${record.type} ${record.name}`).sort();

const deletes = (cf: ReturnType<typeof fakeManagedZone>) =>
  cf.fake.calls.filter((call) => call.method === "DELETE");

describe("managedDnsNames", () => {
  it("names the domain with its address types and each validation record's name, from the outputs", async () => {
    const deps = await createTestPhaseDeps();
    const engine = {
      output: async () => ({
        acm_validation_records: [
          { name: `_abc.${DOMAIN.toUpperCase()}.`, value: "_xyz.acm-validations.aws." },
          { name: `_abc.${DOMAIN}`, value: "_xyz.acm-validations.aws." },
        ],
      }),
    } as Pick<IacEngine, "output">;
    expect(
      await managedDnsNames(deps, engine, plan(), {
        output: "acm_validation_records",
        type: "CNAME",
      }),
    ).toEqual(NAMES);
  });

  it("names nothing and reads nothing without a domain", async () => {
    const deps = await createTestPhaseDeps();
    const engine = {
      output: async () => {
        throw new Error("not read");
      },
    } as Pick<IacEngine, "output">;
    expect(
      await managedDnsNames(deps, engine, plan("cloudflare", null), {
        output: "acm_validation_records",
        type: "CNAME",
      }),
    ).toEqual([]);
  });
});

describe("planManagedDnsDeletion", () => {
  it("lists only OpsCrew's records of the managed types at the managed names, by id, hashed", async () => {
    const cf = withRecords();
    const deletion = await planManagedDnsDeletion(cf.managed.client as never, {
      app: APP,
      zoneId: cf.zone.id,
      names: NAMES,
    });
    const records = [
      { id: cf.app.id, type: "A", name: DOMAIN },
      { id: cf.validation.id, type: "CNAME", name: VALIDATION },
    ].sort((x, y) => x.id.localeCompare(y.id));
    const body = { action: "delete-managed-dns-records", app: APP, zoneId: cf.zone.id, records };
    expect(deletion).toEqual({ ...body, planHash: sha256Hex(canonicalJson(body)) });
    expect(JSON.stringify(deletion)).not.toContain("34.120.0.10");
  });

  it("answers nothing when only records without OpsCrew's comment are at the names", async () => {
    const cf = fakeManagedZone(ZONE);
    cf.fake.addRecord(cf.zone, { type: "A", name: DOMAIN, content: "198.51.100.4" });
    expect(
      await planManagedDnsDeletion(cf.managed.client as never, {
        app: APP,
        zoneId: cf.zone.id,
        names: NAMES,
      }),
    ).toBeUndefined();
  });
});

describe("removeManagedDns", () => {
  it("deletes exactly OpsCrew's records after a cloudflare-apply approval with allowDestroy and the app's name", async () => {
    const cf = withRecords();
    const { deps, handler } = await depsFor(cf);

    const { deletion } = await removeManagedDns(deps, {
      plan: plan(),
      provider: "Google Cloud",
      names: NAMES,
    });

    expect(handler.requests).toHaveLength(1);
    expect(handler.requests[0]).toMatchObject({
      kind: "cloudflare-apply",
      planHash: deletion?.planHash,
      allowDestroy: true,
      confirmPhrase: APP,
    });
    expect(handler.requests[0]?.details).toContain(`A ${DOMAIN}`);
    expect(handler.requests[0]?.details).toContain(`CNAME ${VALIDATION}`);
    expect(handler.requests[0]?.details).toContain("another customer");
    expect(remaining(cf)).toEqual([`A blog.${ZONE}`, `CAA ${DOMAIN}`, `TXT ${DOMAIN}`]);
    expect(
      deletes(cf)
        .map((call) => call.path)
        .sort(),
    ).toEqual(
      [cf.app.id, cf.validation.id].map((id) => `/zones/${cf.zone.id}/dns_records/${id}`).sort(),
    );
    const entry = deps.audit.entries.find((e) => e.action === "cloudflare dns records deleted");
    expect(entry).toMatchObject({
      kind: "provider-call",
      target: deletion?.planHash,
      decision: "approved",
    });
    expect(JSON.stringify([deps.reporter.lines, deps.audit.entries])).not.toContain(cf.token);
  });

  it("keeps a record without OpsCrew's comment at the same name, and asks nothing when it is the only one", async () => {
    const cf = fakeManagedZone(ZONE);
    cf.fake.addRecord(cf.zone, { type: "A", name: DOMAIN, content: "198.51.100.4" });
    const { deps, handler } = await depsFor(cf);

    expect(await removeManagedDns(deps, { plan: plan(), provider: "AWS", names: NAMES })).toEqual(
      {},
    );

    expect(handler.requests).toEqual([]);
    expect(deletes(cf)).toEqual([]);
    expect(remaining(cf)).toEqual([`A ${DOMAIN}`]);
  });

  it("deletes nothing when the approval is refused, and lists the records to delete by hand", async () => {
    const cf = withRecords();
    const { deps } = await depsFor(cf, [false]);
    const before = remaining(cf);

    const error = await removeManagedDns(deps, {
      plan: plan(),
      provider: "AWS",
      names: NAMES,
    }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(PlanRefusedError);
    expect((error as OpsCrewError).message).toContain("Nothing in Cloudflare was changed");
    expect((error as OpsCrewError).hint).toContain(`A ${DOMAIN}`);
    expect((error as OpsCrewError).hint).toContain(`CNAME ${VALIDATION}`);
    expect((error as OpsCrewError).hint).toContain("Cloudflare dashboard");
    expect(deletes(cf)).toEqual([]);
    expect(remaining(cf)).toEqual(before);
  });

  it("deletes nothing when the zone changed after the approval (PLAN_HASH_MISMATCH)", async () => {
    const cf = withRecords();
    const handler = new ScriptedApprovalHandler(() => {
      // The zone changes while the user approves.
      cf.fake.addRecord(cf.zone, {
        type: "AAAA",
        name: DOMAIN,
        content: "2001:db8::10",
        comment: OPSCREW_MANAGED_COMMENT,
      });
      return true;
    });
    const deps = await createTestPhaseDeps({
      approvalHandler: handler,
      env: { CLOUDFLARE_API_TOKEN: cf.token },
    });
    deps.fetch = cf.fake.fetch;

    const error = await removeManagedDns(deps, {
      plan: plan(),
      provider: "AWS",
      names: NAMES,
    }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(OpsCrewError);
    expect((error as OpsCrewError).code).toBe("PLAN_HASH_MISMATCH");
    expect((error as OpsCrewError).hint).toContain(`A ${DOMAIN}`);
    expect(deletes(cf)).toEqual([]);
    expect(deps.audit.entries.some((e) => e.action === "cloudflare dns records deleted")).toBe(
      false,
    );
  });

  it("without a token, deletes nothing and lists the records to delete by hand, saying why", async () => {
    const cf = withRecords();
    const deps = await createTestPhaseDeps();

    const { deletion, left } = await removeManagedDns(deps, {
      plan: plan(),
      provider: "Google Cloud",
      names: NAMES,
    });

    expect(deletion).toBeUndefined();
    expect(left).toContain(`A, AAAA or CNAME ${DOMAIN}; CNAME ${VALIDATION}`);
    expect(left).toContain("Cloudflare dashboard");
    expect(left).toContain("another customer");

    const warning = deps.reporter.lines.find((line) => line.level === "warn")?.message ?? "";
    expect(warning).toContain("CLOUDFLARE_API_TOKEN is not set");
    expect(warning).toContain(`A, AAAA or CNAME ${DOMAIN}`);
    expect(warning).toContain(`CNAME ${VALIDATION}`);
    expect(warning).toContain("another customer");
    expect(cf.fake.calls).toEqual([]);
  });

  it("with no zone for the domain, deletes nothing and lists the records to delete by hand", async () => {
    const cf = fakeManagedZone("other.example");
    const { deps, handler } = await depsFor(cf);

    const { left } = await removeManagedDns(deps, { plan: plan(), provider: "AWS", names: NAMES });

    expect(left).toContain(`A, AAAA or CNAME ${DOMAIN}`);
    const warning = deps.reporter.lines.find((line) => line.level === "warn")?.message ?? "";
    expect(warning).toContain(`no zone for ${DOMAIN}`);
    expect(warning).toContain(`A, AAAA or CNAME ${DOMAIN}`);
    expect(handler.requests).toEqual([]);
    expect(deletes(cf)).toEqual([]);
  });

  it("with the DNS elsewhere, lists the records to delete at the DNS provider", async () => {
    const deps = await createTestPhaseDeps();

    const { left } = await removeManagedDns(deps, {
      plan: plan("none"),
      provider: "Azure",
      names: NAMES,
    });

    expect(left).toContain("at your DNS provider");

    const warning = deps.reporter.lines.find((line) => line.level === "warn")?.message ?? "";
    expect(warning).toContain("not on Cloudflare");
    expect(warning).toContain("at your DNS provider");
    expect(warning).toContain(`CNAME ${VALIDATION}`);
  });
});
