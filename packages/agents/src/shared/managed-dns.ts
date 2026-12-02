/**
 * The DNS records of an app on a managed cloud (AWS, Azure, Google Cloud; issue #86) in its
 * Cloudflare zone: the records the cloud checks before it issues the app's certificate or binds its
 * domain, and the record that points the domain at the app. They exist only once the
 * infrastructure is applied (they come from its outputs), so they are a Cloudflare plan of their
 * own after that apply: read from the zone, hashed, approved as `cloudflare-apply` by its hash
 * (`--approve <hash>` in a script; `--yes` never grants it), read again after the approval, and
 * written only when nothing changed in between. Every record is DNS only (`proxied: false`): the
 * cloud serves the app's certificate itself and checks the records directly.
 */
import { isIPv4, isIPv6 } from "node:net";
import {
  type CloudflareClient,
  OPSCREW_MANAGED_COMMENT,
  quoteTxt,
} from "@opscrew/connector-cloudflare";
import type { PhaseName, PlanSummary } from "@opscrew/contracts";
import { canonicalJson, listText, normalizeHostName, OpsCrewError, sha256Hex } from "@opscrew/core";
import type { DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { type AdapterPlanItem, describeAdapterPlan } from "./adapter-plan";
import { requestApproval } from "./approvals";

/** The Cloudflare calls the records plan makes. */
export type ManagedDnsClient = Pick<
  CloudflareClient,
  "listDnsRecords" | "createZoneRecords" | "updateRecord"
>;

/** The app's Cloudflare zone and the client that writes its records. */
export interface ManagedDnsZone {
  client: ManagedDnsClient;
  zoneId: string;
  zoneName: string;
}

/** One record the app needs in its zone. */
export interface ManagedDnsRecord {
  type: "A" | "AAAA" | "CNAME" | "TXT";
  /** Full host name. */
  name: string;
  content: string;
  /** Why the record is there, in words. */
  purpose: string;
  /** Leave the content out of the plan's text (a verification ID the cloud marks sensitive). */
  hideContent?: boolean;
}

/** One record of a {@link ManagedDnsPlan}: created, changed in place, or already there. */
export interface PlannedDnsRecord extends ManagedDnsRecord {
  change: "create" | "update" | "in-place";
  /** The record OpsCrew changes (`update`), with its content now. */
  existing?: { id: string; content: string };
}

/** The records plan: what the hash binds, including the current content of records it changes. */
export interface ManagedDnsPlan {
  action: "managed-dns-records";
  app: string;
  zoneId: string;
  /** Sorted by name, then type. */
  records: PlannedDnsRecord[];
  /** SHA-256 of the canonical JSON of the fields above. */
  planHash: string;
}

/** The record at `domain` that points it at the app's `address`: A, AAAA, or a CNAME to a host. */
export function appRecord(domain: string, address: string, purpose: string): ManagedDnsRecord {
  const trimmed = address.trim();
  if (isIPv4(trimmed)) return { type: "A", name: domain, content: trimmed, purpose };
  if (isIPv6(trimmed)) return { type: "AAAA", name: domain, content: trimmed, purpose };
  // A host name may come as a URL (Cloud Run's `https://<service>.run.app`).
  const host = trimmed.replace(/^[a-z]+:\/\//i, "").replace(/[/:].*$/, "");
  return { type: "CNAME", name: domain, content: host, purpose };
}

/** The name/value pairs a validation output lists (`[{ name, value }]`); none when it is absent. */
export function validationPairs(output: unknown): { name: string; value: string }[] {
  if (!Array.isArray(output)) return [];
  return output.flatMap((item: unknown) => {
    const { name, value } = (item ?? {}) as { name?: unknown; value?: unknown };
    return typeof name === "string" && typeof value === "string" && name !== "" && value !== ""
      ? [{ name, value }]
      : [];
  });
}

/** A record's content as compared: TXT without its quotes, host names normalized. */
function comparable(type: string, content: string): string {
  if (type === "TXT") return content.replace(/^"|"$/g, "").replace(/" "/g, "");
  if (type === "CNAME") return normalizeHostName(content);
  return content.trim();
}

/** The record types that cannot stand at a name next to a record of `type`. */
function clashes(type: ManagedDnsRecord["type"], other: string): boolean {
  if (type === "CNAME" || other === "CNAME") return true;
  if (type === "TXT") return other === "TXT";
  return other === type;
}

/**
 * The records plan against what the zone holds now. A record already there with the same content
 * is in place; one OpsCrew wrote (its comment) with other content is changed in place; anything
 * else in the way stops before anything changes, naming the records by type and name.
 */
export async function planManagedDns(
  client: Pick<ManagedDnsClient, "listDnsRecords">,
  input: { app: string; zoneId: string; records: readonly ManagedDnsRecord[]; command: string },
): Promise<ManagedDnsPlan> {
  const blocking: string[] = [];
  const records: PlannedDnsRecord[] = [];
  const wanted = input.records
    .map((record) => ({
      ...record,
      name: normalizeHostName(record.name),
      content: record.type === "CNAME" ? normalizeHostName(record.content) : record.content,
    }))
    .sort((x, y) => x.name.localeCompare(y.name) || x.type.localeCompare(y.type));
  for (const record of wanted) {
    const there = (await client.listDnsRecords(input.zoneId, { name: record.name })).filter(
      (other) => clashes(record.type, other.type),
    );
    const [only] = there;
    if (only === undefined) {
      records.push({ ...record, change: "create" });
    } else if (there.length === 1 && only.type === record.type) {
      if (comparable(only.type, only.content) === comparable(record.type, record.content)) {
        records.push({ ...record, change: "in-place" });
      } else if (only.comment === OPSCREW_MANAGED_COMMENT) {
        records.push({
          ...record,
          change: "update",
          existing: { id: only.id, content: only.content },
        });
      } else {
        blocking.push(`${only.type} ${only.name}`);
      }
    } else {
      blocking.push(...there.map((other) => `${other.type} ${other.name}`));
    }
  }
  if (blocking.length > 0) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `Cloudflare already has DNS records that OpsCrew did not create where ${input.app} needs its own: ${listText(blocking)}. Nothing in Cloudflare was changed.`,
      {
        hint: `Delete these records in the Cloudflare dashboard (DNS → Records) if they belong to a host you no longer use, or pick another hostname with \`opscrew dns --domain <hostname>\`, then run \`${input.command}\` again.`,
      },
    );
  }
  const body = {
    action: "managed-dns-records" as const,
    app: input.app,
    zoneId: input.zoneId,
    records,
  };
  return { ...body, planHash: sha256Hex(canonicalJson(body)) };
}

/** The records plan in words, ending with its hash. Hidden contents are left out. */
export function describeManagedDns(plan: ManagedDnsPlan, zoneName: string): string {
  const items: AdapterPlanItem[] = plan.records.map((record) => {
    const content = record.hideContent === true ? "" : ` → ${record.content}`;
    const title = `${record.type} ${record.name}${content} (DNS only)`;
    if (record.change === "in-place") return { title, state: "in-place" };
    const verb = record.change === "create" ? "Create" : "Change OpsCrew's record";
    return { title: `${verb}: ${title}`, state: "change", reason: record.purpose };
  });
  return describeAdapterPlan({
    heading: `Cloudflare DNS records for ${plan.app} in ${zoneName}`,
    items,
    findings: [],
    note: "Every record is DNS only (not proxied): the cloud serves the app's certificate itself and checks these records directly. OpsCrew changes only records it created and leaves every other record in the zone as it is.",
    hashLabel: "Cloudflare records plan hash",
    hash: plan.planHash,
  });
}

/** What {@link applyManagedDns} did: the plan (absent with no records) and whether it wrote. */
export interface ManagedDnsOutcome {
  plan?: ManagedDnsPlan;
  /** The plan has changes: the hash a script approves (`--approve`). */
  pendingHash?: string;
  applied: boolean;
}

/**
 * The records plan shown, approved by its hash (`cloudflare-apply`), read again and written. With
 * `planOnly` it is only shown. Nothing is asked when every record is already in place.
 * @throws PlanRefusedError when the approval is refused; `PLAN_HASH_MISMATCH` when the zone changed
 * since the plan was shown. Nothing is written in either case.
 */
export async function applyManagedDns(
  deps: Pick<PhaseDeps, "approvals" | "audit" | "reporter">,
  zone: ManagedDnsZone,
  input: {
    app: string;
    records: readonly ManagedDnsRecord[];
    planOnly: boolean;
    command: string;
    phase: PhaseName;
  },
): Promise<ManagedDnsOutcome> {
  if (input.records.length === 0) return { applied: false };
  const { client, zoneId } = zone;
  const request = { app: input.app, zoneId, records: input.records, command: input.command };
  const plan = await planManagedDns(client, request);
  const changes = plan.records.filter((record) => record.change !== "in-place");
  if (changes.length === 0) {
    deps.reporter.success(
      `The Cloudflare DNS records of ${input.app} are already in place; nothing in Cloudflare changes.`,
    );
    return { plan, applied: false };
  }
  const details = describeManagedDns(plan, zone.zoneName);
  deps.reporter.info(details);
  if (input.planOnly) {
    deps.reporter.info(
      `The Cloudflare records plan (hash ${plan.planHash}) is not applied; nothing in Cloudflare was changed.`,
    );
    return { plan, pendingHash: plan.planHash, applied: false };
  }
  await requestApproval(deps, {
    kind: "cloudflare-apply",
    title: `Write the Cloudflare DNS records of ${input.app} (${changes.length} to change)`,
    details,
    hash: plan.planHash,
    refused: {
      plan: "Cloudflare records plan",
      unchanged: "Nothing in Cloudflare was changed.",
      again: input.command,
    },
  });
  await deps.approvals.assertApprovedCloudflarePlan(plan.planHash);
  const again = await planManagedDns(client, request);
  if (again.planHash !== plan.planHash) {
    throw new OpsCrewError(
      "PLAN_HASH_MISMATCH",
      `The DNS records at Cloudflare changed since the records plan of ${input.app} was shown, so OpsCrew wrote none of them. Nothing in Cloudflare was changed.`,
      { hint: `Run \`${input.command}\` again to see what is there now.` },
    );
  }
  const fields = (record: PlannedDnsRecord) => ({
    content: record.type === "TXT" ? quoteTxt(record.content) : record.content,
    proxied: false,
    comment: OPSCREW_MANAGED_COMMENT,
  });
  const creates = changes.filter((record) => record.change === "create");
  if (creates.length > 0) {
    await client.createZoneRecords(
      zoneId,
      creates.map((record) => ({
        type: record.type,
        name: record.name,
        ttl: 1,
        ...fields(record),
      })),
    );
  }
  for (const record of changes) {
    if (record.existing !== undefined) {
      await client.updateRecord(zoneId, record.existing.id, fields(record));
    }
  }
  const written = changes.map((record) => `${record.type} ${record.name}`);
  await deps.audit.append({
    kind: "provider-call",
    actor: "opscrew",
    action: "cloudflare dns records written",
    phase: input.phase,
    target: plan.planHash,
    decision: "approved",
    detail: `zone ${zoneId}: ${written.join(", ")}`,
  });
  deps.reporter.success(`Wrote the Cloudflare DNS records of ${input.app}: ${listText(written)}.`);
  return { plan, applied: true };
}

const PROVISION = "opscrew provision";

/**
 * True when a managed cloud's infrastructure plan has nothing to apply (no change, no state
 * rename): a run then asks nothing and applies nothing, and goes on to the domain's records.
 */
export function planChangesNothing(summary: Pick<PlanSummary, "changes" | "moves">): boolean {
  return summary.changes.length === 0 && (summary.moves?.length ?? 0) === 0;
}

/**
 * Stops before anything changes when the plan's domain is on Cloudflare and no zone came with the
 * run: without it OpsCrew could write none of the domain's records, and the deployment would look
 * finished while the domain never reaches the app.
 */
export function requireManagedZone(
  plan: Pick<DeployPlan, "dns">,
  zone: ManagedDnsZone | undefined,
  provider: string,
): void {
  const { domain, provider: dns } = plan.dns;
  if (dns !== "cloudflare" || domain === undefined || zone !== undefined) return;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `${domain} is on Cloudflare, but OpsCrew has no access to its Cloudflare zone, so it could not write the records that ${provider} needs for the domain. Nothing was changed.`,
    {
      hint: `Set CLOUDFLARE_API_TOKEN to a token that can edit DNS in the zone of ${domain}, then run \`${PROVISION}\` again.`,
    },
  );
}

/**
 * The domain's records after the infrastructure apply: the cloud's `validation` records and the
 * record pointing the domain at the app's `address`, written through the records plan
 * ({@link applyManagedDns}) in the app's Cloudflare `zone`, or, with the DNS elsewhere, listed for
 * the user to create. Without an address the user is told why (`noAddress`). Nothing without a
 * domain.
 */
export async function syncManagedDns(
  deps: Pick<PhaseDeps, "approvals" | "audit" | "reporter" | "redactor">,
  input: {
    plan: Pick<DeployPlan, "app" | "dns">;
    provider: string;
    zone: ManagedDnsZone | undefined;
    validation: readonly ManagedDnsRecord[];
    address: string | undefined;
    noAddress: string;
    planOnly: boolean;
  },
): Promise<ManagedDnsOutcome & { records: ManagedDnsRecord[] }> {
  const domain = input.plan.dns.domain;
  if (domain === undefined) return { applied: false, records: [] };
  const records = [...input.validation];
  if (input.address !== undefined && input.address !== "") {
    records.push(
      appRecord(domain, input.address, `Points ${domain} at the app on ${input.provider}.`),
    );
  } else if (!input.planOnly) {
    deps.reporter.warn(input.noAddress);
  }
  if (input.zone !== undefined) {
    const outcome = await applyManagedDns(deps, input.zone, {
      app: input.plan.app.name,
      records,
      planOnly: input.planOnly,
      command: PROVISION,
      phase: "provision",
    });
    return { ...outcome, records };
  }
  if (records.length > 0 && !input.planOnly) {
    const lines = records.map((r) => `  ${r.type} ${normalizeHostName(r.name)} → ${r.content}`);
    deps.reporter.warn(
      deps.redactor.redact(
        [
          `${domain}'s DNS is not on Cloudflare, so create these records at your DNS provider yourself, each DNS only (not proxied):`,
          ...lines,
        ].join("\n"),
      ),
    );
  }
  return { applied: false, records };
}
