import type {
  FetchLike,
  GitPlatformChangeRequest,
  GitPlatformClient,
  GitPlatformEnvironmentCapability,
  GitPlatformPipelineRun,
  GitPlatformRemote,
  GitPlatformRepoInfo,
  GitPlatformRunnerInfo,
  GitPlatformRunnerToken,
  GitPlatformSecretOptions,
  ProviderRedactor,
} from "@opscrew/contracts";
import { OpsCrewError, Redactor } from "@opscrew/core";
import { z } from "zod";
import { BITBUCKET_CLOUD_HOST } from "./remote";

/** Minimum Bitbucket Cloud token scopes required by OpsCrew. */
export const BITBUCKET_TOKEN_SCOPES = [
  "repository:read and repository:write (clone, branch push, deploy keys)",
  "pullrequest:write (open and update pull requests)",
  "pipeline:write and pipeline:variable (trigger pipelines, manage deployment environments and secured variables)",
  "runner:write (only when registering a self-hosted Bitbucket Pipelines runner)",
] as const;

/** A Bitbucket Cloud repository deploy/access key. */
export interface BitbucketDeployKey {
  id: number;
  label: string;
  key: string;
}

export interface BitbucketClientOptions {
  /** Bitbucket Repository/Workspace Access Token (`ATCTT…`) or Atlassian User API Token. */
  token: string;
  /** Atlassian account email for HTTP Basic auth with a user API token (ignored for `ATCTT…` Bearer tokens). */
  email?: string;
  /** Optional remote used by `whoAmI()` to verify repository-scoped access tokens that cannot read `/2.0/user`. */
  remote?: GitPlatformRemote;
  fetch: FetchLike;
  redactor?: ProviderRedactor;
  version?: string;
}

const BITBUCKET_API_BASE = "https://api.bitbucket.org/2.0";

const UserSchema = z.looseObject({
  username: z.string().optional(),
  nickname: z.string().optional(),
  display_name: z.string().optional(),
});

const RepoSchema = z.looseObject({
  uuid: z.string().min(1),
  full_name: z.string().min(1),
  is_private: z.boolean().optional(),
  mainbranch: z
    .looseObject({ name: z.string().min(1) })
    .nullable()
    .optional(),
  links: z
    .looseObject({
      html: z.looseObject({ href: z.string().min(1) }).optional(),
    })
    .optional(),
});

const PullRequestSchema = z.looseObject({
  id: z.number(),
  title: z.string(),
  links: z
    .looseObject({
      html: z.looseObject({ href: z.string().min(1) }).optional(),
    })
    .optional(),
  source: z
    .looseObject({
      branch: z.looseObject({ name: z.string() }).optional(),
    })
    .optional(),
  destination: z
    .looseObject({
      branch: z.looseObject({ name: z.string() }).optional(),
    })
    .optional(),
});

const EnvironmentSchema = z.looseObject({
  uuid: z.string().min(1),
  name: z.string().min(1),
});

const VariableSchema = z.looseObject({
  uuid: z.string().min(1),
  key: z.string().min(1),
  secured: z.boolean().optional(),
});

const DeployKeySchema = z.looseObject({
  id: z.number(),
  label: z.string().optional(),
  key: z.string().min(1),
});

const PipelineSchema = z.looseObject({
  uuid: z.string().min(1),
  build_number: z.number(),
  created_on: z.string().optional(),
  state: z
    .looseObject({
      name: z.string().optional(),
      result: z.looseObject({ name: z.string().optional() }).nullable().optional(),
    })
    .optional(),
  target: z
    .looseObject({
      ref_name: z.string().optional(),
      commit: z.looseObject({ hash: z.string().optional() }).optional(),
    })
    .optional(),
});

const RunnerSchema = z.looseObject({
  uuid: z.string().min(1),
  name: z.string().min(1),
  labels: z.array(z.string()).optional(),
  state: z
    .looseObject({
      status: z.string().optional(),
    })
    .optional(),
  oauth_client: z
    .looseObject({
      id: z.string().optional(),
      secret: z.string().optional(),
    })
    .optional(),
});

function pagedSchema<T extends z.ZodTypeAny>(item: T) {
  return z.looseObject({
    values: z.array(item).default([]),
    next: z.string().optional(),
  });
}

function repoPath(remote: GitPlatformRemote): string {
  return `/repositories/${encodeURIComponent(remote.owner)}/${encodeURIComponent(remote.repo)}`;
}

function repoWebUrl(remote: GitPlatformRemote): string {
  return `https://${BITBUCKET_CLOUD_HOST}/${remote.fullPath}`;
}

function environmentTypeName(name: string): "Production" | "Staging" | "Test" {
  const lower = name.toLowerCase();
  if (lower.includes("prod")) return "Production";
  if (lower.includes("stag")) return "Staging";
  return "Test";
}

function mapPipelineStatus(
  stateName?: string,
  resultName?: string,
): GitPlatformPipelineRun["status"] {
  const state = (stateName ?? "").toUpperCase();
  const result = (resultName ?? "").toUpperCase();
  if (state === "PENDING" || state === "BUILDING") return "queued";
  if (state === "IN_PROGRESS") return "running";
  if (state === "COMPLETED") {
    if (result === "SUCCESSFUL") return "success";
    if (result === "FAILED" || result === "ERROR" || result === "EXPIRED") return "failed";
    if (result === "STOPPED") return "cancelled";
    return "unknown";
  }
  if (state === "PAUSED" || state === "HALTED") return "queued";
  return "unknown";
}

function toPipelineRun(
  remote: GitPlatformRemote,
  raw: z.infer<typeof PipelineSchema>,
): GitPlatformPipelineRun {
  return {
    id: raw.build_number,
    status: mapPipelineStatus(raw.state?.name, raw.state?.result?.name),
    url: `${repoWebUrl(remote)}/pipelines/results/${raw.build_number}`,
    ...(raw.target?.ref_name !== undefined ? { ref: raw.target.ref_name } : {}),
    ...(raw.target?.commit?.hash !== undefined ? { sha: raw.target.commit.hash } : {}),
    ...(raw.created_on !== undefined ? { createdAt: raw.created_on } : {}),
  };
}

/** Stable numeric hash for Bitbucket runner UUIDs where `GitPlatformRunnerInfo.id` is numeric. */
function runnerNumericId(uuid: string): number {
  let acc = 0;
  for (let i = 0; i < uuid.length; i++) {
    acc = (acc * 31 + uuid.charCodeAt(i)) >>> 0;
  }
  return acc || 1;
}

/**
 * Typed Bitbucket Cloud REST API 2.0 client implementing {@link GitPlatformClient} (Feature 062).
 *
 * Uses Bearer authentication for Bitbucket Repository/Workspace Access Tokens (`ATCTT…`, default),
 * and HTTP Basic authentication (`email:token`) when `email` is provided with an Atlassian user API
 * token. Legacy App Passwords are retired and never used.
 */
export class BitbucketClient implements GitPlatformClient {
  readonly #authHeader: string;
  readonly #remote: GitPlatformRemote | undefined;
  readonly #fetch: FetchLike;
  readonly #redactor: ProviderRedactor;
  readonly #userAgent: string;
  readonly #runnerUuids = new Map<number, string>();

  constructor(options: BitbucketClientOptions) {
    this.#fetch = options.fetch;
    this.#remote = options.remote;
    this.#redactor = options.redactor ?? new Redactor();
    this.#redactor.addLiteral(options.token, "bitbucket-token");
    this.#userAgent = `opscrew/${options.version ?? "0.1.0"}`;

    const isAccessToken = options.token.startsWith("ATCTT");
    const email = options.email?.trim();
    if (!isAccessToken && email) {
      const encoded = Buffer.from(`${email}:${options.token}`, "utf8").toString("base64");
      this.#redactor.addLiteral(encoded, "bitbucket-basic-auth");
      this.#authHeader = `Basic ${encoded}`;
    } else {
      this.#authHeader = `Bearer ${options.token}`;
    }
  }

  #assertCloudHost(remote: GitPlatformRemote): void {
    if (remote.host.toLowerCase() !== BITBUCKET_CLOUD_HOST) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `Bitbucket adapter only supports Bitbucket Cloud (${BITBUCKET_CLOUD_HOST}), not ${remote.host}.`,
        {
          hint: "Bitbucket Data Center does not include native Pipelines. Point origin to bitbucket.org or use a supported Git host.",
        },
      );
    }
  }

  async #request(
    method: string,
    pathOrUrl: string,
    what: string,
    options: { body?: unknown; ok?: readonly number[] } = {},
  ): Promise<{ status: number; json: unknown }> {
    const url = pathOrUrl.startsWith("https://") ? pathOrUrl : `${BITBUCKET_API_BASE}${pathOrUrl}`;
    const headers: Record<string, string> = {
      Authorization: this.#authHeader,
      Accept: "application/json",
      "User-Agent": this.#userAgent,
    };
    const init: RequestInit = { method, headers };
    if (options.body !== undefined) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(options.body);
    }
    let response: Response;
    try {
      response = await this.#fetch(url, init);
    } catch (error) {
      const detail = this.#redactor.redact(error instanceof Error ? error.message : String(error));
      throw new OpsCrewError(
        "PROVIDER_ERROR",
        `Could not reach Bitbucket Cloud to ${what}: ${detail}.`,
        { hint: "Check your network connection and try again." },
      );
    }
    const text = await response.text();
    let json: unknown;
    if (text.length > 0) {
      try {
        json = JSON.parse(text);
      } catch {
        json = text;
      }
    }
    if (response.ok || (options.ok?.includes(response.status) ?? false)) {
      return { status: response.status, json };
    }
    const rawDetail =
      typeof json === "object" && json !== null && "error" in json
        ? String(
            (json as { error?: { message?: unknown } }).error?.message ?? `HTTP ${response.status}`,
          )
        : `HTTP ${response.status}`;
    const detail = this.#redactor.redact(rawDetail);
    if (response.status === 401 || response.status === 403) {
      throw new OpsCrewError("CREDENTIALS_INVALID", `Bitbucket refused to ${what}: ${detail}.`, {
        hint: "Check BITBUCKET_TOKEN (use a Repository/Workspace Access Token with Bearer auth, or an Atlassian user API token with BITBUCKET_EMAIL) and its scopes.",
      });
    }
    throw new OpsCrewError("PROVIDER_ERROR", `Bitbucket could not ${what}: ${detail}.`);
  }

  #parse<T>(schema: z.ZodType<T>, json: unknown, what: string): T {
    const parsed = schema.safeParse(json);
    if (parsed.success) return parsed.data;
    throw new OpsCrewError(
      "PROVIDER_ERROR",
      `Bitbucket sent an unexpected response while trying to ${what}.`,
    );
  }

  async #listAll<T extends z.ZodTypeAny>(
    path: string,
    itemSchema: T,
    what: string,
    maxPages = 10,
  ): Promise<Array<z.infer<T>>> {
    const items: Array<z.infer<T>> = [];
    let nextUrl: string | undefined = path;
    for (let page = 0; page < maxPages && nextUrl !== undefined; page++) {
      const { status, json } = await this.#request("GET", nextUrl, what, { ok: [404] });
      if (status === 404) return items;
      const parsed = this.#parse(pagedSchema(itemSchema), json, what);
      items.push(...parsed.values);
      nextUrl = parsed.next;
    }
    return items;
  }

  async whoAmI(): Promise<string> {
    const { status, json } = await this.#request("GET", "/user", "check your Bitbucket token", {
      ok: [403],
    });
    if (status === 403 && this.#remote !== undefined) {
      // Repository/project access tokens cannot read /2.0/user; verify directly against the repo.
      const repo = await this.getRepo(this.#remote);
      return `repo-token:${repo.fullPath}`;
    }
    if (status === 403) {
      throw new OpsCrewError(
        "CREDENTIALS_INVALID",
        "Bitbucket refused to check your Bitbucket token: HTTP 403.",
        {
          hint: "Check BITBUCKET_TOKEN scopes (or run inside a repository with a Bitbucket origin so a repository access token can be verified against it).",
        },
      );
    }
    const user = this.#parse(UserSchema, json, "check your Bitbucket token");
    const identity = user.username || user.nickname || user.display_name;
    if (!identity) {
      throw new OpsCrewError(
        "PROVIDER_ERROR",
        "Bitbucket sent an unexpected user profile without a username.",
      );
    }
    return identity;
  }

  async getRepo(remote: GitPlatformRemote): Promise<GitPlatformRepoInfo> {
    this.#assertCloudHost(remote);
    const what = `read ${remote.fullPath}`;
    const { json } = await this.#request("GET", repoPath(remote), what);
    const repo = this.#parse(RepoSchema, json, what);
    const isPrivate = repo.is_private ?? true;
    return {
      id: repo.uuid,
      fullPath: repo.full_name,
      defaultBranch: repo.mainbranch?.name ?? "main",
      private: isPrivate,
      visibility: isPrivate ? "private" : "public",
      webUrl: repo.links?.html?.href ?? repoWebUrl(remote),
    };
  }

  async findOpenChangeRequest(
    remote: GitPlatformRemote,
    head: string,
    base?: string,
  ): Promise<GitPlatformChangeRequest | undefined> {
    this.#assertCloudHost(remote);
    const what = "look for an open pull request";
    const pulls = await this.#listAll(
      `${repoPath(remote)}/pullrequests?state=OPEN&pagelen=50`,
      PullRequestSchema,
      what,
      5,
    );
    const match = pulls.find(
      (pr) =>
        pr.source?.branch?.name === head &&
        (base === undefined || pr.destination?.branch?.name === base),
    );
    if (!match) return undefined;
    return {
      number: match.id,
      url: match.links?.html?.href ?? `${repoWebUrl(remote)}/pull-requests/${match.id}`,
      title: match.title,
      head: match.source?.branch?.name ?? head,
      base: match.destination?.branch?.name ?? base ?? "",
    };
  }

  async createChangeRequest(
    remote: GitPlatformRemote,
    input: { title: string; body: string; head: string; base: string },
  ): Promise<GitPlatformChangeRequest> {
    this.#assertCloudHost(remote);
    const what = "open a pull request";
    const { json } = await this.#request("POST", `${repoPath(remote)}/pullrequests`, what, {
      body: {
        title: input.title,
        description: input.body,
        source: { branch: { name: input.head } },
        destination: { branch: { name: input.base } },
      },
    });
    const pr = this.#parse(PullRequestSchema, json, what);
    return {
      number: pr.id,
      url: pr.links?.html?.href ?? `${repoWebUrl(remote)}/pull-requests/${pr.id}`,
      title: pr.title,
      head: pr.source?.branch?.name ?? input.head,
      base: pr.destination?.branch?.name ?? input.base,
    };
  }

  async updateChangeRequest(
    remote: GitPlatformRemote,
    number: number,
    input: { title: string; body: string },
  ): Promise<GitPlatformChangeRequest> {
    this.#assertCloudHost(remote);
    const what = `update pull request #${number}`;
    const { json } = await this.#request(
      "PUT",
      `${repoPath(remote)}/pullrequests/${number}`,
      what,
      {
        body: { title: input.title, description: input.body },
      },
    );
    const pr = this.#parse(PullRequestSchema, json, what);
    return {
      number: pr.id,
      url: pr.links?.html?.href ?? `${repoWebUrl(remote)}/pull-requests/${pr.id}`,
      title: pr.title,
      head: pr.source?.branch?.name ?? "",
      base: pr.destination?.branch?.name ?? "",
    };
  }

  async environmentCapability(
    remote: GitPlatformRemote,
  ): Promise<GitPlatformEnvironmentCapability> {
    this.#assertCloudHost(remote);
    return {
      available: true,
      protectedAvailable: false,
      reason:
        "Deployment environment branch and user restrictions require Bitbucket Cloud Premium; secured deployment environment variables work on all Bitbucket Cloud plans.",
    };
  }

  async #findEnvironment(
    remote: GitPlatformRemote,
    name: string,
  ): Promise<z.infer<typeof EnvironmentSchema> | undefined> {
    const envs = await this.#listAll(
      `${repoPath(remote)}/environments`,
      EnvironmentSchema,
      `list deployment environments`,
    );
    const target = name.toLowerCase();
    return envs.find((env) => env.name.toLowerCase() === target);
  }

  async ensureEnvironment(remote: GitPlatformRemote, name: string): Promise<void> {
    this.#assertCloudHost(remote);
    const existing = await this.#findEnvironment(remote, name);
    if (existing) return;
    await this.#request(
      "POST",
      `${repoPath(remote)}/environments`,
      `create deployment environment ${name}`,
      {
        body: {
          name,
          environment_type: { name: environmentTypeName(name) },
        },
      },
    );
  }

  async deleteEnvironment(remote: GitPlatformRemote, name: string): Promise<void> {
    this.#assertCloudHost(remote);
    const existing = await this.#findEnvironment(remote, name);
    if (!existing) return;
    await this.#request(
      "DELETE",
      `${repoPath(remote)}/environments/${encodeURIComponent(existing.uuid)}`,
      `delete deployment environment ${name}`,
      { ok: [404] },
    );
  }

  async #variablesBasePath(
    remote: GitPlatformRemote,
    environment?: string,
  ): Promise<string | undefined> {
    if (environment === undefined) {
      return `${repoPath(remote)}/pipelines_config/variables/`;
    }
    const env = await this.#findEnvironment(remote, environment);
    if (!env) return undefined;
    return `${repoPath(remote)}/deployments_config/environments/${encodeURIComponent(env.uuid)}/variables`;
  }

  async setSecret(
    remote: GitPlatformRemote,
    name: string,
    value: string,
    options?: GitPlatformSecretOptions,
  ): Promise<void> {
    this.#assertCloudHost(remote);
    this.#redactor.addLiteral(value, `secret:${name}`);
    if (options?.environment !== undefined) {
      await this.ensureEnvironment(remote, options.environment);
    }
    const base = await this.#variablesBasePath(remote, options?.environment);
    if (!base) {
      throw new OpsCrewError(
        "PROVIDER_ERROR",
        `Bitbucket deployment environment "${options?.environment}" was not found after creation.`,
      );
    }
    const existing = (await this.#listAll(base, VariableSchema, `list pipeline variables`)).find(
      (v) => v.key === name,
    );
    const payload = { key: name, value, secured: true };
    if (existing) {
      const normalizedBase = base.replace(/\/+$/, "");
      await this.#request(
        "PUT",
        `${normalizedBase}/${encodeURIComponent(existing.uuid)}`,
        `update secured variable ${name}`,
        { body: payload },
      );
    } else {
      await this.#request("POST", base, `create secured variable ${name}`, { body: payload });
    }
  }

  async secretExists(
    remote: GitPlatformRemote,
    name: string,
    options?: Pick<GitPlatformSecretOptions, "environment">,
  ): Promise<boolean> {
    this.#assertCloudHost(remote);
    const base = await this.#variablesBasePath(remote, options?.environment);
    if (!base) return false;
    const vars = await this.#listAll(base, VariableSchema, `check pipeline variable ${name}`);
    return vars.some((v) => v.key === name);
  }

  async deleteSecret(
    remote: GitPlatformRemote,
    name: string,
    options?: Pick<GitPlatformSecretOptions, "environment">,
  ): Promise<void> {
    this.#assertCloudHost(remote);
    const base = await this.#variablesBasePath(remote, options?.environment);
    if (!base) return;
    const existing = (
      await this.#listAll(base, VariableSchema, `find pipeline variable ${name}`)
    ).find((v) => v.key === name);
    if (!existing) return;
    const normalizedBase = base.replace(/\/+$/, "");
    await this.#request(
      "DELETE",
      `${normalizedBase}/${encodeURIComponent(existing.uuid)}`,
      `delete pipeline variable ${name}`,
      { ok: [404] },
    );
  }

  /** Lists Bitbucket repository access / deploy keys (`/deploy-keys`). */
  async listDeployKeys(remote: GitPlatformRemote): Promise<BitbucketDeployKey[]> {
    this.#assertCloudHost(remote);
    const keys = await this.#listAll(
      `${repoPath(remote)}/deploy-keys`,
      DeployKeySchema,
      "list deploy keys",
    );
    return keys.map((k) => ({ id: k.id, label: k.label ?? "", key: k.key }));
  }

  /** Adds a read-only SSH access / deploy key to the Bitbucket repository. */
  async addDeployKey(
    remote: GitPlatformRemote,
    publicKey: string,
    label: string,
  ): Promise<BitbucketDeployKey> {
    this.#assertCloudHost(remote);
    const what = `add deploy key "${label}"`;
    const { json } = await this.#request("POST", `${repoPath(remote)}/deploy-keys`, what, {
      body: { key: publicKey.trim(), label },
    });
    const created = this.#parse(DeployKeySchema, json, what);
    return { id: created.id, label: created.label ?? label, key: created.key };
  }

  /** Removes a Bitbucket repository deploy key by its numeric ID. */
  async deleteDeployKey(remote: GitPlatformRemote, id: number): Promise<void> {
    this.#assertCloudHost(remote);
    await this.#request(
      "DELETE",
      `${repoPath(remote)}/deploy-keys/${id}`,
      `delete deploy key ${id}`,
      {
        ok: [404],
      },
    );
  }

  async triggerPipeline(
    remote: GitPlatformRemote,
    input: { ref: string; workflowFile?: string; inputs?: Record<string, string> },
  ): Promise<GitPlatformPipelineRun | undefined> {
    this.#assertCloudHost(remote);
    const what = `start a pipeline on ${input.ref}`;
    const customPattern = input.inputs?.pipeline?.trim();
    const variables = Object.entries(input.inputs ?? {})
      .filter(([key]) => key !== "pipeline")
      .map(([key, value]) => ({ key, value, secured: false }));
    const body = {
      target: {
        type: "pipeline_ref_target",
        ref_type: "branch",
        ref_name: input.ref,
        ...(customPattern ? { selector: { type: "custom", pattern: customPattern } } : {}),
      },
      ...(variables.length > 0 ? { variables } : {}),
    };
    const { json } = await this.#request("POST", `${repoPath(remote)}/pipelines`, what, { body });
    return toPipelineRun(remote, this.#parse(PipelineSchema, json, what));
  }

  async listPipelineRuns(
    remote: GitPlatformRemote,
    options?: { ref?: string; workflowFile?: string; limit?: number },
  ): Promise<GitPlatformPipelineRun[]> {
    this.#assertCloudHost(remote);
    const limit = Math.min(Math.max(options?.limit ?? 5, 1), 100);
    const what = "list pipelines";
    const { json } = await this.#request(
      "GET",
      `${repoPath(remote)}/pipelines/?sort=-created_on&pagelen=${limit}`,
      what,
    );
    const parsed = this.#parse(pagedSchema(PipelineSchema), json, what);
    const runs = parsed.values.map((p) => toPipelineRun(remote, p));
    return options?.ref ? runs.filter((r) => r.ref === options.ref) : runs;
  }

  async getPipelineRun(remote: GitPlatformRemote, runId: number): Promise<GitPlatformPipelineRun> {
    this.#assertCloudHost(remote);
    const what = `read pipeline #${runId}`;
    const { json } = await this.#request("GET", `${repoPath(remote)}/pipelines/${runId}`, what);
    return toPipelineRun(remote, this.#parse(PipelineSchema, json, what));
  }

  async retryPipelineRun(remote: GitPlatformRemote, runId: number): Promise<void> {
    this.#assertCloudHost(remote);
    const existing = await this.getPipelineRun(remote, runId);
    if (!existing.ref) {
      throw new OpsCrewError(
        "PROVIDER_ERROR",
        `Bitbucket pipeline #${runId} has no branch reference to re-run.`,
      );
    }
    await this.triggerPipeline(remote, { ref: existing.ref });
  }

  async listRunners(remote: GitPlatformRemote): Promise<GitPlatformRunnerInfo[]> {
    this.#assertCloudHost(remote);
    const runners = await this.#listAll(
      `${repoPath(remote)}/pipelines-config/runners`,
      RunnerSchema,
      "list self-hosted runners",
    );
    return runners.map((r) => {
      const id = runnerNumericId(r.uuid);
      this.#runnerUuids.set(id, r.uuid);
      const status = (r.state?.status ?? "").toUpperCase();
      return {
        id,
        name: r.name,
        online: status === "ONLINE" || status === "IN_USE",
        busy: status === "IN_USE",
        labels: r.labels ?? [],
      };
    });
  }

  async createRunnerToken(
    remote: GitPlatformRemote,
    options?: { description?: string; labels?: readonly string[] },
  ): Promise<GitPlatformRunnerToken> {
    this.#assertCloudHost(remote);
    const what = "create a Bitbucket self-hosted runner";
    const labels = [...new Set(["self.hosted", "linux", ...(options?.labels ?? [])])];
    const { json } = await this.#request(
      "POST",
      `${repoPath(remote)}/pipelines-config/runners`,
      what,
      {
        body: {
          name: options?.description ?? `opscrew-${remote.repo}`,
          labels,
        },
      },
    );
    const created = this.#parse(RunnerSchema, json, what);
    const id = runnerNumericId(created.uuid);
    this.#runnerUuids.set(id, created.uuid);
    const clientSecret = created.oauth_client?.secret ?? "";
    const clientId = created.oauth_client?.id ?? "";
    if (!clientSecret) {
      throw new OpsCrewError(
        "PROVIDER_ERROR",
        "Bitbucket created the runner but did not return its OAuth client secret.",
      );
    }
    this.#redactor.addLiteral(clientSecret, "bitbucket-runner-secret");
    const token = clientId ? `${clientId}:${clientSecret}` : clientSecret;
    this.#redactor.addLiteral(token, "bitbucket-runner-token");
    return { token, runnerId: id };
  }

  async deleteRunner(remote: GitPlatformRemote, id: number): Promise<void> {
    this.#assertCloudHost(remote);
    let uuid = this.#runnerUuids.get(id);
    if (!uuid) {
      await this.listRunners(remote);
      uuid = this.#runnerUuids.get(id);
    }
    if (!uuid) return;
    await this.#request(
      "DELETE",
      `${repoPath(remote)}/pipelines-config/runners/${encodeURIComponent(uuid)}`,
      `delete runner ${uuid}`,
      { ok: [404] },
    );
    this.#runnerUuids.delete(id);
  }
}
