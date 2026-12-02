/**
 * Removing the domain records of an app on a managed cloud (AWS, Azure, Google Cloud; issue #86)
 * once `opscrew destroy` has deleted its infrastructure. The records plan (`managed-dns.ts`) wrote
 * them with OpsCrew's comment at the domain (its A, AAAA or CNAME) and at the names of the cloud's
 * validation records. Left behind, they point at deleted resources, and an address the cloud
 * released (Google Cloud's global IP) can be given to another customer, who could then serve their
 * own site at the domain.
 *
 * The deletion plan holds only the records' ids, types and names. It is hashed, approved as
 * `cloudflare-apply` with `allowDestroy` and the app's name typed (the name the destroy asks for;
 * `--confirm <app>` in a script), read again after the approval, and nothing is deleted when it
 * changed. A record without OpsCrew's comment, or of another type, is never deleted. Without
 * Cloudflare (the DNS elsewhere, no token, no zone) the records are listed for the user to delete
 * by hand.
 */
import path from "node:path";
import {
  type CloudflareClient,
  cloudflareConnector,
  OPSCREW_MANAGED_COMMENT,
} from "@opscrew/connector-cloudflare";
import type { IacEngine } from "@opscrew/contracts";
import {
  canonicalJson,
  listText,
  normalizeHostName,
  OpsCrewError,
  orText,
  sha256Hex,
} from "@opscrew/core";
import type { DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { PlanRefusedError } from "./approvals";
import { type ManagedDnsRecord, validationPairs } from "./managed-dns";

type RecordType = ManagedDnsRecord["type"];

/** A name the records plan manages, and the types of the records it writes there. */
export interface ManagedDnsName {
  name: string;
  types: readonly RecordType[];
}

/** The types of the record that points the domain at the app (`appRecord`). */
const APP_TYPES: readonly RecordType[] = ["A", "AAAA", "CNAME"];

/**
 * The names the records plan of `plan`'s domain manages, read from the infrastructure's outputs
 * before a destroy removes them: the domain (its A, AAAA or CNAME) and the names of the
 * `validation.output` records (of `validation.type`). None without a domain.
 */
export async function managedDnsNames(
  deps: Pick<PhaseDeps, "paths" | "env">,
  engine: Pick<IacEngine, "output">,
  plan: Pick<DeployPlan, "dns" | "infra">,
  validation: { output: string; type: RecordType },
): Promise<ManagedDnsName[]> {
  const domain = plan.dns.domain;
  if (domain === undefined) return [];
  const dir = path.resolve(deps.paths.root, plan.infra.dir);
  const outputs = await engine.output(dir, { env: deps.env });
  const names = new Set(
    validationPairs(outputs[validation.output]).map((pair) => normalizeHostName(pair.name)),
  );
  return [
    { name: normalizeHostName(domain), types: APP_TYPES },
    ...[...names].sort().map((name) => ({ name, types: [validation.type] })),
  ];
}

/** The plan that deletes OpsCrew's records at the managed names: never their content. */
export interface ManagedDnsDeletion {
  action: "delete-managed-dns-records";
  app: string;
  zoneId: string;
  /** Sorted by id. */
  records: { id: string; type: string; name: string }[];
  /** SHA-256 of the canonical JSON of the fields above. */
  planHash: string;
}

/** The Cloudflare calls the removal makes. */
export type ManagedDnsRemovalClient = Pick<
  CloudflareClient,
  "findZone" | "listDnsRecords" | "deleteRecord"
>;

/**
 * The deletion plan of the records carrying OpsCrew's comment at `names`, of the types the records
 * plan writes there, read from Cloudflare now; `undefined` when there is none (nothing to approve).
 */
export async function planManagedDnsDeletion(
  client: Pick<ManagedDnsRemovalClient, "listDnsRecords">,
  input: { app: string; zoneId: string; names: readonly ManagedDnsName[] },
): Promise<ManagedDnsDeletion | undefined> {
  const records: ManagedDnsDeletion["records"] = [];
  for (const { name, types } of input.names) {
    for (const record of await client.listDnsRecords(input.zoneId, { name })) {
      if (record.comment !== OPSCREW_MANAGED_COMMENT) continue;
      if (normalizeHostName(record.name) !== name) continue;
      if (!(types as readonly string[]).includes(record.type)) continue;
      records.push({ id: record.id, type: record.type, name: record.name });
    }
  }
  if (records.length === 0) return undefined;
  records.sort((x, y) => x.id.localeCompare(y.id));
  const body = {
    action: "delete-managed-dns-records" as const,
    app: input.app,
    zoneId: input.zoneId,
    records,
  };
  return { ...body, planHash: sha256Hex(canonicalJson(body)) };
}

/** Why records left behind matter, for the user who deletes them by hand. */
function takeoverRisk(domain: string, provider: string): string {
  return `Until they go, ${domain} points at addresses ${provider} no longer holds for you and may give to another customer, who could then serve their own site at ${domain}.`;
}

/** The records to delete by hand: one line per name, with the types OpsCrew may have put there. */
function byHandLines(names: readonly ManagedDnsName[]): string[] {
  return names.map(({ name, types }) => `  ${orText([...types])} ${name}`);
}

/**
 * Tells the user which records to delete by hand, `where`, and why OpsCrew did not (`reason`):
 * the destroy is done, so a later run finds nothing to delete and can't remove them either.
 * Answers the same records in one line, for what the destroy leaves.
 */
function warnByHand(
  deps: Pick<PhaseDeps, "reporter" | "redactor">,
  input: { domain: string; provider: string; names: readonly ManagedDnsName[] },
  reason: string,
  where: string,
): string {
  const risk = takeoverRisk(input.domain, input.provider);
  deps.reporter.warn(
    deps.redactor.redact(
      [
        `${reason} Delete these records of ${input.domain} ${where}:`,
        ...byHandLines(input.names),
        risk,
      ].join("\n"),
    ),
  );
  const listed = input.names.map(({ name, types }) => `${orText([...types])} ${name}`);
  return deps.redactor.redact(
    `The DNS records of ${input.domain}, to delete ${where}: ${listed.join("; ")}. ${risk}`,
  );
}

/**
 * What {@link removeManagedDns} did: the deletion it applied, or the records the user deletes by
 * hand (`left`, one line) when OpsCrew could not reach them.
 */
export interface ManagedDnsRemoval {
  deletion?: ManagedDnsDeletion;
  left?: string;
}

/** The hint of a deletion that didn't happen: the records to delete by hand, and why. */
function deleteByHandHint(
  domain: string,
  provider: string,
  records: ManagedDnsDeletion["records"],
): string {
  const listed = listText(records.map((record) => `${record.type} ${record.name}`));
  return `The ${provider} resources are already deleted, so \`opscrew destroy\` won't ask again: delete ${listed} in the Cloudflare dashboard (DNS → Records). ${takeoverRisk(domain, provider)}`;
}

/**
 * After a managed destroy's infrastructure apply succeeded: deletes the records OpsCrew's records
 * plan wrote for `plan`'s domain at `names` ({@link managedDnsNames}, read before the destroy).
 * The plan ({@link planManagedDnsDeletion}) is approved as `cloudflare-apply` with `allowDestroy`
 * and the app's name typed, read again, then each record goes through `deleteRecord`. With the
 * domain's DNS elsewhere, no `CLOUDFLARE_API_TOKEN` or no zone for the domain, the records are
 * listed for the user to delete by hand, and answered as `left`. Answers the plan it applied as
 * `deletion`; nothing when there was nothing to delete.
 * @throws PlanRefusedError when the approval is refused; `PLAN_HASH_MISMATCH` when the records
 * changed since the plan was shown. Nothing is deleted in either case, and the error lists the
 * records to delete by hand.
 */
export async function removeManagedDns(
  deps: Pick<
    PhaseDeps,
    "approvals" | "audit" | "reporter" | "redactor" | "env" | "fetch" | "version"
  >,
  input: {
    plan: Pick<DeployPlan, "app" | "dns">;
    provider: string;
    names: readonly ManagedDnsName[];
  },
): Promise<ManagedDnsRemoval> {
  const { plan, provider, names } = input;
  const domain = plan.dns.domain;
  if (domain === undefined || names.length === 0) return {};
  const app = plan.app.name;
  const left = { domain, provider, names };
  if (plan.dns.provider !== "cloudflare") {
    return {
      left: warnByHand(
        deps,
        left,
        `${domain}'s DNS is not on Cloudflare, so OpsCrew can't delete the records you created for ${app}.`,
        "at your DNS provider",
      ),
    };
  }
  const dashboard =
    "in the Cloudflare dashboard (DNS → Records), each only if it says Managed by OpsCrew";
  const client: ManagedDnsRemovalClient | undefined = cloudflareConnector(deps).client;
  if (client === undefined) {
    return {
      left: warnByHand(
        deps,
        left,
        `CLOUDFLARE_API_TOKEN is not set, so OpsCrew could not delete the DNS records it wrote for ${app}.`,
        dashboard,
      ),
    };
  }
  const zone = await client.findZone(domain);
  if (zone === undefined) {
    return {
      left: warnByHand(
        deps,
        left,
        `Cloudflare: no zone for ${domain} is visible to this token, so OpsCrew could not delete the DNS records it wrote for ${app}.`,
        dashboard,
      ),
    };
  }
  const request = { app, zoneId: zone.id, names };
  const deletion = await planManagedDnsDeletion(client, request);
  if (deletion === undefined) {
    deps.reporter.info(`No DNS record OpsCrew wrote for ${app} is left in Cloudflare.`);
    return {};
  }
  const listed = deletion.records.map((record) => `${record.type} ${record.name}`);
  const approval = await deps.approvals.request({
    kind: "cloudflare-apply",
    title: `Delete the Cloudflare DNS records of ${app} (${listed.length})`,
    details: [
      `OpsCrew wrote these records for ${app} in ${zone.name}, and they point at the ${provider} resources just deleted: ${listText(listed)}.`,
      takeoverRisk(domain, provider),
      "Only records OpsCrew wrote go; every other record in the zone stays as it is.",
      `Cloudflare records deletion plan hash: ${deletion.planHash}`,
      "Type the app's name to approve.",
    ].join("\n"),
    planHash: deletion.planHash,
    allowDestroy: true,
    // Typed in a terminal, `--confirm <app>` in a script.
    confirmPhrase: app,
  });
  if (!approval.approved) {
    throw new PlanRefusedError({
      plan: "deletion of the domain's DNS records",
      ...(approval.reason === undefined ? {} : { reason: approval.reason }),
      unchanged: "Nothing in Cloudflare was changed.",
      hint: deleteByHandHint(domain, provider, deletion.records),
    });
  }
  await deps.approvals.assertApprovedCloudflarePlan(deletion.planHash, { allowDestroy: true });
  const again = await planManagedDnsDeletion(client, request);
  if (again?.planHash !== deletion.planHash) {
    throw new OpsCrewError(
      "PLAN_HASH_MISMATCH",
      `The DNS records of ${app} at Cloudflare changed since their deletion was shown, so OpsCrew deleted none of them. Nothing in Cloudflare was changed.`,
      { hint: deleteByHandHint(domain, provider, deletion.records) },
    );
  }
  for (const record of deletion.records) await client.deleteRecord(deletion.zoneId, record.id);
  await deps.audit.append({
    kind: "provider-call",
    actor: "opscrew",
    action: "cloudflare dns records deleted",
    phase: "provision",
    target: deletion.planHash,
    decision: "approved",
    detail: `zone ${deletion.zoneId}: ${deletion.records.map((r) => `${r.type} ${r.id}`).join(", ")}`,
  });
  deps.reporter.success(`Deleted the Cloudflare DNS records of ${app}: ${listText(listed)}.`);
  return { deletion };
}
