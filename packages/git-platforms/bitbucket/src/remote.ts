import type { GitPlatformRemote } from "@opscrew/contracts";

/** Bitbucket Cloud canonical hostname. */
export const BITBUCKET_CLOUD_HOST = "bitbucket.org";

/** Bitbucket Packages native container registry hostname (Standard/Premium org-linked workspaces). */
export const BITBUCKET_PACKAGES_REGISTRY = "crg.apkg.io";

const SEGMENT_RE = /^[A-Za-z0-9._-]+$/;

function validSegment(value: string): boolean {
  return value.length > 0 && value !== "." && value !== ".." && SEGMENT_RE.test(value);
}

/**
 * Parses a Bitbucket Cloud git remote URL (HTTPS, `x-token-auth@bitbucket.org`, SCP-like SSH
 * `git@bitbucket.org:workspace/repo.git`, or `ssh://git@bitbucket.org/workspace/repo.git`).
 *
 * Returns `undefined` for non-Bitbucket Cloud hosts (Bitbucket Data Center has no native Pipelines
 * engine and is deferred beyond v1; see `specs/062-bitbucket/research.md` R6).
 */
export function parseBitbucketRemote(
  url: string,
  _env?: Record<string, string | undefined>,
): GitPlatformRemote | undefined {
  const trimmed = url.trim();
  if (!trimmed) return undefined;

  let host: string | undefined;
  let pathPart: string | undefined;

  const scpMatch = /^(?:[^@\s]+@)?([A-Za-z0-9.-]+):(.+)$/.exec(trimmed);
  if (scpMatch && !trimmed.includes("://")) {
    host = scpMatch[1]?.toLowerCase();
    pathPart = scpMatch[2];
  } else {
    try {
      const parsed = new URL(trimmed);
      if (
        parsed.protocol !== "https:" &&
        parsed.protocol !== "http:" &&
        parsed.protocol !== "ssh:"
      ) {
        return undefined;
      }
      host = parsed.hostname.toLowerCase();
      pathPart = parsed.pathname.replace(/^\/+/, "");
    } catch {
      return undefined;
    }
  }

  if (host !== BITBUCKET_CLOUD_HOST || !pathPart) return undefined;

  const cleaned = pathPart.replace(/\/+$/, "").replace(/\.git$/i, "");
  const segments = cleaned.split("/").filter((s) => s.length > 0);
  if (segments.length !== 2) return undefined;
  const [workspace, repo] = segments as [string, string];
  if (!validSegment(workspace) || !validSegment(repo)) return undefined;

  return {
    host: BITBUCKET_CLOUD_HOST,
    owner: workspace,
    repo,
    fullPath: `${workspace}/${repo}`,
  };
}

/**
 * Builds the lower-case container image name for Bitbucket Pipelines:
 * - When `registryHost` is supplied (external registry such as `ghcr.io`, `docker.io`,
 *   `<name>.azurecr.io`): `<registryHost>/<workspace>/<repo>[/<appKey>]`.
 * - When `registryHost` is omitted: Bitbucket Packages (`crg.apkg.io/<workspace>/<repo>[/<appKey>]`).
 */
export function bitbucketContainerImage(
  remote: Pick<GitPlatformRemote, "host" | "fullPath">,
  appKey?: string,
  registryHost?: string,
): string {
  const host = (registryHost?.trim() || BITBUCKET_PACKAGES_REGISTRY)
    .replace(/^https?:\/\//i, "")
    .replace(/\/+$/, "");
  const suffix = appKey ? `/${appKey}` : "";
  return `${host}/${remote.fullPath}${suffix}`.toLowerCase();
}
