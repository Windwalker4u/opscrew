import type { FetchLike } from "@opscrew/contracts";
import { OpsCrewError, realSleep, zodIssues } from "@opscrew/core";
import { z } from "zod";

function retryBackoffMs(attempt: number): number {
  return 500 * 2 ** attempt;
}

const DEFAULT_BASE_URL = "https://api.vultr.com/v2";
const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_ATTEMPTS = 4;
const MAX_PAGES = 50;
const POLL_INTERVAL_MS = 3_000;

/** Environment variable holding the Vultr API key. */
export const VULTR_API_KEY_ENV = "VULTR_API_KEY";

/** Where users create and manage their Vultr API key and IP Access Control allowlist. */
export const VULTR_TOKEN_URL = "https://my.vultr.com/settings/#settingsapi";

/** Plain-English hint shown when `VULTR_API_KEY` is missing or rejected. */
export const VULTR_CREDENTIALS_HINT = `Create an API key at ${VULTR_TOKEN_URL}, allow your machine's IP under Access Control (or Allow All IPv4/IPv6 for CI/roaming), and set ${VULTR_API_KEY_ENV} to it.`;

const MetaSchema = z
  .looseObject({
    links: z
      .looseObject({
        next: z.string().optional(),
      })
      .optional(),
  })
  .optional();

export const VultrAccountSchema = z.looseObject({
  name: z.string().optional(),
  email: z.string().optional(),
  balance: z.number().optional(),
  pending_charges: z.number().optional(),
  acls: z.array(z.string()).default([]),
});
export type VultrAccount = z.infer<typeof VultrAccountSchema>;

export const VultrPlanSchema = z.looseObject({
  id: z.string(),
  vcpu_count: z.number().int().positive(),
  ram: z.number().positive(),
  disk: z.number().nonnegative(),
  monthly_cost: z.number().nonnegative(),
  hourly_cost: z.number().nonnegative().optional(),
  type: z.string().optional(),
  locations: z.array(z.string()).default([]),
});
export type VultrPlan = z.infer<typeof VultrPlanSchema>;

export const VultrInstanceSchema = z.looseObject({
  id: z.string(),
  label: z.string().default(""),
  hostname: z.string().optional(),
  region: z.string().optional(),
  plan: z.string().optional(),
  main_ip: z.string().optional(),
  v6_main_ip: z.string().optional(),
  status: z.string().default("unknown"),
  power_status: z.string().optional(),
  server_status: z.string().optional(),
  firewall_group_id: z.string().optional(),
  tags: z.array(z.string()).default([]),
});
export type VultrInstance = z.infer<typeof VultrInstanceSchema>;

export const VultrSnapshotSchema = z.looseObject({
  id: z.string(),
  date_created: z.string().default(""),
  description: z.string().default(""),
  size: z.number().nonnegative().optional(),
  compressed_size: z.number().nonnegative().optional(),
  status: z.string().default("pending"),
});
export type VultrSnapshot = z.infer<typeof VultrSnapshotSchema>;

export const VultrFirewallGroupSchema = z.looseObject({
  id: z.string(),
  description: z.string().default(""),
  instance_count: z.number().int().nonnegative().optional(),
  rule_count: z.number().int().nonnegative().optional(),
  max_rule_count: z.number().int().positive().optional(),
});
export type VultrFirewallGroup = z.infer<typeof VultrFirewallGroupSchema>;

export const VultrFirewallRuleSchema = z.looseObject({
  id: z.number().int(),
  ip_type: z.enum(["v4", "v6"]),
  action: z.string().default("accept"),
  protocol: z.string(),
  port: z.string().default(""),
  subnet: z.string().default(""),
  subnet_size: z.number().int().nonnegative().default(0),
  source: z.string().default(""),
  notes: z.string().default(""),
});
export type VultrFirewallRule = z.infer<typeof VultrFirewallRuleSchema>;

export interface VultrFirewallRuleInput {
  ip_type: "v4" | "v6";
  protocol: "tcp" | "udp" | "icmp";
  subnet: string;
  subnet_size: number;
  port?: string;
  source?: string;
  notes?: string;
}

const AccountResponseSchema = z.looseObject({ account: VultrAccountSchema });
const PlansResponseSchema = z.looseObject({ plans: z.array(VultrPlanSchema), meta: MetaSchema });
const InstancesResponseSchema = z.looseObject({
  instances: z.array(VultrInstanceSchema),
  meta: MetaSchema,
});
const InstanceResponseSchema = z.looseObject({ instance: VultrInstanceSchema });
const SnapshotsResponseSchema = z.looseObject({
  snapshots: z.array(VultrSnapshotSchema),
  meta: MetaSchema,
});
const SnapshotResponseSchema = z.looseObject({ snapshot: VultrSnapshotSchema });
const FirewallGroupsResponseSchema = z.looseObject({
  firewall_groups: z.array(VultrFirewallGroupSchema),
  meta: MetaSchema,
});
const FirewallGroupResponseSchema = z.looseObject({ firewall_group: VultrFirewallGroupSchema });
const FirewallRulesResponseSchema = z.looseObject({
  firewall_rules: z.array(VultrFirewallRuleSchema),
  meta: MetaSchema,
});
const FirewallRuleResponseSchema = z.looseObject({ firewall_rule: VultrFirewallRuleSchema });

const ErrorBodySchema = z.looseObject({
  error: z.string().optional(),
  status: z.number().optional(),
});

export interface VultrClientOptions {
  apiKey: string;
  fetch?: FetchLike;
  baseUrl?: string;
  version?: string;
  timeoutMs?: number;
  maxPages?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

/**
 * Typed HTTP client for Vultr API v2 (`https://api.vultr.com/v2`):
 * Bearer authentication, Zod response validation, cursor pagination, and bounded retry/backoff
 * for safe reads (`GET`/`HEAD`). Never retries mutating requests after network errors or 5xx
 * where the server-side outcome is unknown, and never logs or prints the API key.
 */
export class VultrClient {
  private readonly apiKey: string;
  private readonly fetch: FetchLike;
  private readonly baseUrl: string;
  private readonly userAgent: string;
  private readonly timeoutMs: number;
  private readonly maxPages: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;

  constructor(options: VultrClientOptions) {
    this.apiKey = options.apiKey;
    this.fetch = options.fetch ?? globalThis.fetch;
    this.baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
    this.userAgent = `opscrew/${options.version ?? "0.0.0"}`;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxPages = options.maxPages ?? MAX_PAGES;
    this.sleep = options.sleep ?? realSleep;
    this.now = options.now ?? (() => Date.now());
  }

  async getAccount(): Promise<VultrAccount> {
    const res = await this.request("GET", "/account", AccountResponseSchema);
    return res.account;
  }

  async listPlans(): Promise<VultrPlan[]> {
    return this.paginate("/plans?per_page=500", PlansResponseSchema, (res) => res.plans);
  }

  async listInstances(tag?: string): Promise<VultrInstance[]> {
    const query =
      tag === undefined
        ? "/instances?per_page=500"
        : `/instances?tag=${encodeURIComponent(tag)}&per_page=500`;
    return this.paginate(query, InstancesResponseSchema, (res) => res.instances);
  }

  async getInstance(id: string): Promise<VultrInstance> {
    const res = await this.request(
      "GET",
      `/instances/${encodeURIComponent(id)}`,
      InstanceResponseSchema,
    );
    return res.instance;
  }

  async updateInstance(id: string, body: { firewall_group_id?: string }): Promise<VultrInstance> {
    const res = await this.request(
      "PATCH",
      `/instances/${encodeURIComponent(id)}`,
      InstanceResponseSchema,
      body,
    );
    return res.instance;
  }

  async haltInstance(id: string): Promise<void> {
    await this.requestVoid("POST", `/instances/${encodeURIComponent(id)}/halt`);
  }

  async startInstance(id: string): Promise<void> {
    await this.requestVoid("POST", `/instances/${encodeURIComponent(id)}/start`);
  }

  async rebootInstance(id: string): Promise<void> {
    await this.requestVoid("POST", `/instances/${encodeURIComponent(id)}/reboot`);
  }

  async restoreInstance(id: string, snapshotId: string): Promise<void> {
    await this.requestVoid("POST", `/instances/${encodeURIComponent(id)}/restore`, {
      snapshot_id: snapshotId,
    });
  }

  async reinstallInstance(id: string, hostname?: string): Promise<VultrInstance> {
    const res = await this.request(
      "POST",
      `/instances/${encodeURIComponent(id)}/reinstall`,
      InstanceResponseSchema,
      hostname === undefined ? {} : { hostname },
    );
    return res.instance;
  }

  async listSnapshots(): Promise<VultrSnapshot[]> {
    return this.paginate(
      "/snapshots?per_page=500",
      SnapshotsResponseSchema,
      (res) => res.snapshots,
    );
  }

  async getSnapshot(id: string): Promise<VultrSnapshot> {
    const res = await this.request(
      "GET",
      `/snapshots/${encodeURIComponent(id)}`,
      SnapshotResponseSchema,
    );
    return res.snapshot;
  }

  async createSnapshot(instanceId: string, description: string): Promise<VultrSnapshot> {
    const res = await this.request("POST", "/snapshots", SnapshotResponseSchema, {
      instance_id: instanceId,
      description,
    });
    return res.snapshot;
  }

  async deleteSnapshot(id: string): Promise<void> {
    await this.requestVoid("DELETE", `/snapshots/${encodeURIComponent(id)}`);
  }

  async waitForSnapshot(id: string, timeoutMs: number): Promise<VultrSnapshot> {
    const deadline = this.now() + timeoutMs;
    while (true) {
      const snap = await this.getSnapshot(id);
      if (snap.status === "complete") return snap;
      if (this.now() >= deadline) {
        throw new OpsCrewError(
          "PROVIDER_ERROR",
          `Vultr snapshot ${id} did not finish within ${Math.round(timeoutMs / 1000)} seconds (status: ${snap.status}).`,
          { hint: "Check its progress in the Vultr control panel under Snapshots." },
        );
      }
      await this.sleep(POLL_INTERVAL_MS);
    }
  }

  async waitForInstance(
    id: string,
    predicate: (instance: VultrInstance) => boolean,
    label: string,
    timeoutMs: number,
  ): Promise<VultrInstance> {
    const deadline = this.now() + timeoutMs;
    while (true) {
      const instance = await this.getInstance(id);
      if (predicate(instance)) return instance;
      if (this.now() >= deadline) {
        throw new OpsCrewError(
          "PROVIDER_ERROR",
          `Vultr instance ${id} did not ${label} within ${Math.round(timeoutMs / 1000)} seconds (status: ${instance.status}, power: ${instance.power_status ?? "unknown"}).`,
          { hint: "Check the instance in the Vultr control panel, then try again." },
        );
      }
      await this.sleep(POLL_INTERVAL_MS);
    }
  }

  async listFirewallGroups(): Promise<VultrFirewallGroup[]> {
    return this.paginate(
      "/firewalls?per_page=500",
      FirewallGroupsResponseSchema,
      (res) => res.firewall_groups,
    );
  }

  async createFirewallGroup(description: string): Promise<VultrFirewallGroup> {
    const res = await this.request("POST", "/firewalls", FirewallGroupResponseSchema, {
      description,
    });
    return res.firewall_group;
  }

  async deleteFirewallGroup(groupId: string): Promise<void> {
    await this.requestVoid("DELETE", `/firewalls/${encodeURIComponent(groupId)}`);
  }

  async listFirewallRules(groupId: string): Promise<VultrFirewallRule[]> {
    return this.paginate(
      `/firewalls/${encodeURIComponent(groupId)}/rules?per_page=500`,
      FirewallRulesResponseSchema,
      (res) => res.firewall_rules,
    );
  }

  async createFirewallRule(
    groupId: string,
    rule: VultrFirewallRuleInput,
  ): Promise<VultrFirewallRule> {
    const res = await this.request(
      "POST",
      `/firewalls/${encodeURIComponent(groupId)}/rules`,
      FirewallRuleResponseSchema,
      rule,
    );
    return res.firewall_rule;
  }

  async deleteFirewallRule(groupId: string, ruleId: number): Promise<void> {
    await this.requestVoid(
      "DELETE",
      `/firewalls/${encodeURIComponent(groupId)}/rules/${encodeURIComponent(String(ruleId))}`,
    );
  }

  private async paginate<
    T,
    R extends { meta?: { links?: { next?: string } | undefined } | undefined },
  >(initialPath: string, schema: z.ZodType<R>, extract: (res: R) => T[]): Promise<T[]> {
    const out: T[] = [];
    const seenCursors = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < this.maxPages; page++) {
      const path =
        cursor === undefined
          ? initialPath
          : `${initialPath}${initialPath.includes("?") ? "&" : "?"}cursor=${encodeURIComponent(cursor)}`;
      const res = await this.request("GET", path, schema);
      out.push(...extract(res));
      const next = res.meta?.links?.next;
      if (!next) return out;
      if (seenCursors.has(next)) {
        throw new OpsCrewError(
          "PROVIDER_ERROR",
          `Vultr pagination returned a repeated cursor ("${next}") for GET ${initialPath}; refusing to return an incomplete inventory.`,
          { hint: "Try again or inspect your Vultr account in the control panel." },
        );
      }
      seenCursors.add(next);
      cursor = next;
    }
    throw new OpsCrewError(
      "PROVIDER_ERROR",
      `Vultr pagination reached the limit of ${this.maxPages} pages for GET ${initialPath} with more records remaining; refusing to return an incomplete inventory.`,
      { hint: "Check your Vultr account inventory or narrow the query." },
    );
  }

  private async request<T>(
    method: string,
    path: string,
    schema: z.ZodType<T>,
    body?: unknown,
  ): Promise<T> {
    const raw = await this.send(method, path, body);
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(raw);
    } catch {
      throw new OpsCrewError(
        "PROVIDER_ERROR",
        `Vultr returned invalid JSON for ${method} ${path}.`,
        { hint: "Check Vultr status or try again." },
      );
    }
    const result = schema.safeParse(parsedJson);
    if (!result.success) {
      throw new OpsCrewError(
        "PROVIDER_ERROR",
        `Vultr returned an unexpected response for ${method} ${path}: ${zodIssues(result.error)}.`,
      );
    }
    return result.data;
  }

  private async requestVoid(method: string, path: string, body?: unknown): Promise<void> {
    await this.send(method, path, body);
  }

  private async send(method: string, path: string, body?: unknown): Promise<string> {
    const url = `${this.baseUrl}${path}`;
    const safeToRetry = method === "GET" || method === "HEAD";
    const maxAttempts = safeToRetry ? MAX_ATTEMPTS : 1;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);
      let response: Awaited<ReturnType<FetchLike>>;
      try {
        response = await this.fetch(url, {
          method,
          headers: {
            Authorization: `Bearer ${this.apiKey}`,
            "User-Agent": this.userAgent,
            ...(body === undefined ? {} : { "Content-Type": "application/json" }),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          signal: controller.signal,
        });
      } catch (error) {
        clearTimeout(timer);
        if (safeToRetry && attempt + 1 < maxAttempts) {
          await this.sleep(retryBackoffMs(attempt));
          continue;
        }
        if (!safeToRetry) {
          throw new OpsCrewError(
            "PROVIDER_ERROR",
            `Vultr ${method} ${path} failed before a response was received; the outcome on Vultr is unknown and the request was not retried.`,
            {
              hint: "Check existing resources in the Vultr control panel before retrying to avoid duplicate billable resources or repeated actions.",
              cause: error,
            },
          );
        }
        throw new OpsCrewError(
          "PROVIDER_ERROR",
          `Could not reach the Vultr API (${method} ${path}).`,
          { hint: "Check your internet connection and try again.", cause: error },
        );
      } finally {
        clearTimeout(timer);
      }

      const text = await response.text();
      if (response.ok) return text;

      const retryable =
        safeToRetry &&
        (response.status === 429 || response.status === 503 || response.status >= 500);
      if (retryable && attempt + 1 < maxAttempts) {
        await this.sleep(retryBackoffMs(attempt));
        continue;
      }

      if (!safeToRetry && response.status >= 500) {
        throw new OpsCrewError(
          "PROVIDER_ERROR",
          `Vultr returned HTTP ${response.status} for ${method} ${path}; the outcome on Vultr is unknown and the request was not retried.`,
          {
            hint: "Check existing resources in the Vultr control panel before retrying to avoid duplicate billable resources or repeated actions.",
          },
        );
      }

      throw mapVultrError(response.status, text, method, path);
    }
    throw new OpsCrewError("PROVIDER_ERROR", `Vultr API request failed (${method} ${path}).`);
  }
}

function mapVultrError(
  status: number,
  bodyText: string,
  method: string,
  path: string,
): OpsCrewError {
  let detail = "";
  try {
    const parsed = ErrorBodySchema.safeParse(JSON.parse(bodyText));
    if (parsed.success && parsed.data.error) detail = `: ${parsed.data.error}`;
  } catch {
    // Keep generic detail when response is non-JSON.
  }

  if (status === 401) {
    return new OpsCrewError(
      "CREDENTIALS_INVALID",
      `Vultr rejected ${VULTR_API_KEY_ENV} (HTTP 401${detail}).`,
      { hint: VULTR_CREDENTIALS_HINT },
    );
  }
  if (status === 403) {
    return new OpsCrewError(
      "CREDENTIALS_INVALID",
      `Vultr refused access (HTTP 403${detail}). Your API key may not allow this machine's IP address or lacks required permissions.`,
      { hint: VULTR_CREDENTIALS_HINT },
    );
  }
  if (status === 404) {
    return new OpsCrewError(
      "PROVIDER_ERROR",
      `Vultr could not find the resource for ${method} ${path} (HTTP 404${detail}).`,
    );
  }
  return new OpsCrewError(
    "PROVIDER_ERROR",
    `Vultr returned HTTP ${status} for ${method} ${path}${detail}.`,
  );
}
