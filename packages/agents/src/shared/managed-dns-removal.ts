/**
 * Removing the domain records of an app on a managed cloud (AWS, Azure, Google Cloud; issue #86)
 * once `opscrew destroy` has deleted its infrastructure. The records plan (`managed-dns.ts`) wrote
 * them from the infrastructure's outputs: the cloud's validation records and the record that
 * points the domain at the app. Left behind, they point at deleted resources: an address the cloud
 * released (Google Cloud's global IP) can be given to another customer, who could then serve their
 * own site at the domain, and a host name target is left dangling.
 *
 * The records are rebuilt from the outputs read before the destroy, exactly as provision built
 * them, and only a record in the zone with OpsCrew's comment and the same type, name and content
 * is deleted: OpsCrew's comment is the same for every app, so another deployment's record at the
 * same name (another address) stays. The deletion plan holds the records' ids, types and names; it
 * is hashed, approved as `cloudflare-apply` with `allowDestroy` and the app's name typed (the name
 * the destroy asks for; `--confirm <app>` in a script), read again after the approval, and nothing
 * is deleted when it changed. Without Cloudflare (the DNS elsewhere, no token, no zone) the records
 * are listed for the user to delete by hand.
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
  errorMessage,
  listText,
  normalizeHostName,
  OpsCrewError,
  sha256Hex,
} from "@opscrew/core";
import type { DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { PlanRefusedError } from "./approvals";
import { appRecord, comparable, type ManagedDnsRecord, validationPairs } from "./managed-dns";

/**
 * The infrastructure's outputs, read before a destroy removes them: they name the domain's
 * records. None without a domain (nothing is read).
 * @throws OpsCrewError (`ENGINE_FAILED`) when they can't be read: the destroy stops before it
 * deletes anything.
 */
export async function outputsBeforeDestroy(
  deps: Pick<PhaseDeps, "paths" | "env" | "redactor">,
  engine: Pick<IacEngine, "output">,
  plan: Pick<DeployPlan, "dns" | "infra">,
): Promise<Record<string, unknown>> {
  const domain = plan.dns.domain;
  if (domain === undefined) return {};
  try {
    return await engine.output(path.resolve(deps.paths.root, plan.infra.dir), { env: deps.env });
  } catch (error) {
    throw new OpsCrewError(
      "ENGINE_FAILED",
      deps.redactor.redact(
        `OpsCrew could not read the outputs in ${plan.infra.dir} (${errorMessage(error)}). They name the DNS records of ${domain} that go with the deployment, so OpsCrew stopped before deleting anything. Nothing was changed.`,
      ),
      {
        hint: `Check that OpenTofu or Terraform can read the state in ${plan.infra.dir} (\`tofu output\` there), then run \`opscrew destroy\` again.`,
      },
    );
  }
}

/**
 * The domain's records as provision wrote them from `outputs`: the `validation` output's records
 * (of `type`; `hideContent` for a verification ID the cloud marks sensitive), and the domain's
 * record at `address` ({@link appRecord}). No address: no domain record.
 */
export function writtenRecords(
  plan: Pick<DeployPlan, "dns">,
  outputs: Record<string, unknown>,
  input: {
    validation: string;
    type: "CNAME" | "TXT";
    hideContent?: boolean;
    address: unknown;
  },
): ManagedDnsRecord[] {
  const domain = plan.dns.domain;
  if (domain === undefined) return [];
  const records: ManagedDnsRecord[] = validationPairs(outputs[input.validation]).map((pair) => ({
    type: input.type,
    name: pair.name,
    content: pair.value,
    purpose: "The cloud checked this record before it issued the certificate or bound the domain.",
    ...(input.hideContent === true ? { hideContent: true } : {}),
  }));
  if (typeof input.address === "string" && input.address !== "") {
    records.push(appRecord(domain, input.address, "Pointed the domain at the app."));
  }
  return records;
}

/** The plan that deletes OpsCrew's records of this deployment. */
export interface ManagedDnsDeletion {
  action: "delete-managed-dns-records";
  app: string;
  zoneId: string;
  /** Sorted by id. */
  records: { id: string; type: string; name: string }[];
  /** SHA-256 of the canonical JSON of the fields above. */
  planHash: string;
  /** The record each of `records` matched, by index: for the text only, not hashed. */
  found: ManagedDnsRecord[];
}

/** The Cloudflare calls the removal makes. */
export type ManagedDnsRemovalClient = Pick<
  CloudflareClient,
  "findZone" | "listDnsRecords" | "deleteRecord"
>;

/**
 * The deletion plan of the zone's records that match one of `records` by type, name and content
 * and carry OpsCrew's comment, read from Cloudflare now; `undefined` when there is none.
 */
export async function planManagedDnsDeletion(
  client: Pick<ManagedDnsRemovalClient, "listDnsRecords">,
  input: { app: string; zoneId: string; records: readonly ManagedDnsRecord[] },
): Promise<ManagedDnsDeletion | undefined> {
  const matched: { id: string; type: string; name: string; record: ManagedDnsRecord }[] = [];
  for (const record of input.records) {
    const name = normalizeHostName(record.name);
    const wanted = comparable(record.type, record.content);
    for (const there of await client.listDnsRecords(input.zoneId, { name, type: record.type })) {
      if (
        there.comment === OPSCREW_MANAGED_COMMENT &&
        there.type === record.type &&
        normalizeHostName(there.name) === name &&
        comparable(there.type, there.content) === wanted &&
        !matched.some((m) => m.id === there.id)
      ) {
        matched.push({ id: there.id, type: there.type, name: there.name, record });
      }
    }
  }
  if (matched.length === 0) return undefined;
  matched.sort((x, y) => x.id.localeCompare(y.id));
  const body = {
    action: "delete-managed-dns-records" as const,
    app: input.app,
    zoneId: input.zoneId,
    records: matched.map(({ id, type, name }) => ({ id, type, name })),
  };
  return {
    ...body,
    planHash: sha256Hex(canonicalJson(body)),
    found: matched.map((m) => m.record),
  };
}

/** A record in words: type, name and content (unless hidden). */
function recordText(record: ManagedDnsRecord): string {
  const shown = record.type === "CNAME" ? normalizeHostName(record.content) : record.content;
  const content = record.hideContent === true ? "" : ` → ${shown}`;
  return `${record.type} ${normalizeHostName(record.name)}${content}`;
}

/** Why records left behind matter: an address can be given to someone else; a host name dangles. */
function leftRisk(records: readonly ManagedDnsRecord[], domain: string, provider: string): string {
  return records.some((record) => record.type === "A" || record.type === "AAAA")
    ? `Until they go, ${domain} points at an address ${provider} no longer holds for you and may give to another customer, who could then serve their own site at ${domain}.`
    : `Until they go, they point at ${provider} host names that no longer exist, so ${domain} is left dangling.`;
}

/** The records to delete by hand, as one item each; the root record as the alternative it is. */
function byHandItems(
  domain: string,
  records: readonly ManagedDnsRecord[],
  rootRecord: ManagedDnsRecord | undefined,
): string[] {
  const items = records.map(recordText);
  if (rootRecord !== undefined) {
    items.push(
      `${recordText(rootRecord)}, instead of the record at ${domain} above if ${domain} is the root of its zone`,
    );
  }
  return items;
}

/** Where the records are deleted by hand in Cloudflare, and which ones. */
const DASHBOARD =
  "in the Cloudflare dashboard (DNS → Records), each only if its comment says Managed by OpsCrew";

/**
 * Tells the user which records to delete by hand, `where`, and why OpsCrew did not (`reason`):
 * the destroy is done, so a later run finds nothing to delete and can't remove them either.
 * Answers the same records in one line, for what the destroy leaves.
 */
function warnByHand(
  deps: Pick<PhaseDeps, "reporter" | "redactor">,
  input: {
    domain: string;
    provider: string;
    records: readonly ManagedDnsRecord[];
    rootRecord?: ManagedDnsRecord | undefined;
  },
  reason: string,
  where: string,
): string {
  const items = byHandItems(input.domain, input.records, input.rootRecord);
  const risk = leftRisk(
    [...input.records, ...(input.rootRecord === undefined ? [] : [input.rootRecord])],
    input.domain,
    input.provider,
  );
  deps.reporter.warn(
    deps.redactor.redact(
      [
        `${reason} Delete these records of ${input.domain} ${where}:`,
        ...items.map((item) => `  ${item}`),
        risk,
      ].join("\n"),
    ),
  );
  return deps.redactor.redact(
    `The DNS records of ${input.domain}, to delete ${where}: ${items.join("; ")}. ${risk}`,
  );
}

/** The hint of a deletion that didn't happen or stopped part-way: the records left, and why. */
function deleteByHandHint(
  domain: string,
  provider: string,
  records: readonly ManagedDnsRecord[],
): string {
  return `The ${provider} resources are already deleted, so \`opscrew destroy\` won't ask again: delete ${listText(records.map(recordText))} ${DASHBOARD}. ${leftRisk(records, domain, provider)}`;
}

/**
 * What {@link removeManagedDns} did: the deletion it applied, or the records the user deletes by
 * hand (`left`, one line) when OpsCrew could not reach them.
 */
export interface ManagedDnsRemoval {
  deletion?: ManagedDnsDeletion;
  left?: string;
}

/**
 * After a managed destroy's infrastructure apply succeeded: deletes the `records` OpsCrew wrote
 * for `plan`'s domain ({@link writtenRecords}, from the outputs read before the destroy). A
 * `rootRecord` takes the place of the domain's record when the domain is the root of its zone (a
 * Container App's A record). The plan ({@link planManagedDnsDeletion}) is approved as
 * `cloudflare-apply` with `allowDestroy` and the app's name typed, read again, then each record
 * goes through `deleteRecord` and the audit log. With the domain's DNS elsewhere, no
 * `CLOUDFLARE_API_TOKEN` or no zone for the domain, the records are listed for the user to delete
 * by hand and answered as `left`. Answers the plan it applied as `deletion`.
 * @throws PlanRefusedError when the approval is refused; `PLAN_HASH_MISMATCH` when the records
 * changed since the plan was shown; the Cloudflare error, worded, when a call fails. Each lists
 * the records left to delete by hand.
 */
export async function removeManagedDns(
  deps: Pick<
    PhaseDeps,
    "approvals" | "audit" | "reporter" | "redactor" | "env" | "fetch" | "version"
  >,
  input: {
    plan: Pick<DeployPlan, "app" | "dns">;
    provider: string;
    records: readonly ManagedDnsRecord[];
    rootRecord?: ManagedDnsRecord;
  },
): Promise<ManagedDnsRemoval> {
  const { plan, provider, records, rootRecord } = input;
  const domain = plan.dns.domain;
  if (domain === undefined || (records.length === 0 && rootRecord === undefined)) return {};
  const app = plan.app.name;
  const left = { domain, provider, records, rootRecord };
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
  const client: ManagedDnsRemovalClient | undefined = cloudflareConnector(deps).client;
  if (client === undefined) {
    return {
      left: warnByHand(
        deps,
        left,
        `CLOUDFLARE_API_TOKEN is not set, so OpsCrew could not delete the DNS records it wrote for ${app}.`,
        DASHBOARD,
      ),
    };
  }
  // What is still to delete when a Cloudflare call fails: every record until the plan says which.
  let pending: ManagedDnsRecord[] = [...records, ...(rootRecord === undefined ? [] : [rootRecord])];
  try {
    const zone = await client.findZone(domain);
    if (zone === undefined) {
      return {
        left: warnByHand(
          deps,
          left,
          `Cloudflare: no zone for ${domain} is visible to this token, so OpsCrew could not delete the DNS records it wrote for ${app}.`,
          DASHBOARD,
        ),
      };
    }
    const apex = normalizeHostName(domain) === normalizeHostName(zone.name);
    const wanted =
      apex && rootRecord !== undefined
        ? [
            ...records.filter((r) => normalizeHostName(r.name) !== normalizeHostName(domain)),
            rootRecord,
          ]
        : records;
    pending = [...wanted];
    const request = { app, zoneId: zone.id, records: wanted };
    const deletion = await planManagedDnsDeletion(client, request);
    if (deletion === undefined) {
      deps.reporter.info(`No DNS record OpsCrew wrote for ${app} is left in Cloudflare.`);
      return {};
    }
    pending = [...deletion.found];
    const listed = deletion.found.map(recordText);
    const approval = await deps.approvals.request({
      kind: "cloudflare-apply",
      title: `Delete the Cloudflare DNS records of ${app} (${listed.length})`,
      details: [
        `OpsCrew wrote these records for ${app} in ${zone.name}, and they point at the ${provider} resources just deleted:`,
        ...listed.map((line) => `  ${line}`),
        leftRisk(deletion.found, domain, provider),
        "Only these records go; every other record in the zone stays as it is.",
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
        hint: deleteByHandHint(domain, provider, pending),
      });
    }
    await deps.approvals.assertApprovedCloudflarePlan(deletion.planHash, { allowDestroy: true });
    const again = await planManagedDnsDeletion(client, request);
    if (again?.planHash !== deletion.planHash) {
      throw new OpsCrewError(
        "PLAN_HASH_MISMATCH",
        `The DNS records of ${app} at Cloudflare changed since their deletion was shown, so OpsCrew deleted none of them. Nothing in Cloudflare was changed.`,
        { hint: deleteByHandHint(domain, provider, pending) },
      );
    }
    for (const [index, record] of deletion.records.entries()) {
      await client.deleteRecord(deletion.zoneId, record.id);
      pending = pending.filter((item) => item !== deletion.found[index]);
      await deps.audit.append({
        kind: "provider-call",
        actor: "opscrew",
        action: "cloudflare dns record deleted",
        phase: "provision",
        target: deletion.planHash,
        decision: "approved",
        detail: `zone ${deletion.zoneId}: ${record.type} ${record.id}`,
      });
    }
    deps.reporter.success(`Deleted the Cloudflare DNS records of ${app}: ${listText(listed)}.`);
    return { deletion };
  } catch (error) {
    if (error instanceof PlanRefusedError) throw error;
    if (error instanceof OpsCrewError && error.code === "PLAN_HASH_MISMATCH") throw error;
    throw new OpsCrewError(
      "PROVIDER_ERROR",
      deps.redactor.redact(
        `Cloudflare: OpsCrew could not delete the DNS records of ${app} (${errorMessage(error)}).`,
      ),
      { hint: deps.redactor.redact(deleteByHandHint(domain, provider, pending)), cause: error },
    );
  }
}
