/**
 * Anthropic Workload Identity Federation via Claude Code's native `ANTHROPIC_IDENTITY_TOKEN_FILE`
 * (Feature 053 / Issue #79).
 *
 * OpsCrew writes a fresh GitHub Actions OIDC JWT (audience `https://api.anthropic.com`) to a
 * `0600` file under `$RUNNER_TEMP` (never inside the project checkout), refreshes it every two
 * minutes while the phase runs so Claude Code can mint and renew its own short-lived Anthropic
 * access tokens past the 10-minute mark, and removes the file when the phase ends or fails.
 */
import { randomBytes } from "node:crypto";
import { chmod, mkdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FetchLike } from "@opscrew/contracts";
import {
  ANTHROPIC_OIDC_AUDIENCE,
  type AnthropicOidcConfig,
  fetchGitHubOidcToken,
  OpsCrewError,
  type SecretRegistrar,
} from "@opscrew/core";

/** Interval between background GitHub OIDC JWT refreshes (2 minutes). */
export const ANTHROPIC_TOKEN_REFRESH_INTERVAL_MS = 2 * 60 * 1000;

/** Basename prefix used for Anthropic identity token files (also denied by `isSecretPath`). */
export const ANTHROPIC_IDENTITY_TOKEN_FILE_PREFIX = "opscrew-anthropic-oidc-";

export interface AnthropicOidcTokenFileOptions {
  readonly env: Record<string, string | undefined>;
  readonly config: AnthropicOidcConfig;
  /** Project checkout root; the token file is never written inside this directory. */
  readonly projectRoot: string;
  readonly fetch?: FetchLike;
  readonly onSecret?: SecretRegistrar;
  /** Timeout (ms) per GitHub Actions OIDC token request. */
  readonly timeoutMs?: number;
  /** Refresh cadence in ms (defaults to {@link ANTHROPIC_TOKEN_REFRESH_INTERVAL_MS}). */
  readonly refreshIntervalMs?: number;
}

export interface AnthropicOidcTokenFileHandle {
  /** Absolute path to the `0600` identity token file passed via `ANTHROPIC_IDENTITY_TOKEN_FILE`. */
  readonly filePath: string;
  /** Stops background refreshes and deletes the token file (safe to call multiple times). */
  stop(): Promise<void>;
}

function normalizePathForCompare(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function isInsideOrEqual(parent: string, candidate: string): boolean {
  const rel = path.relative(normalizePathForCompare(parent), normalizePathForCompare(candidate));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

async function resolveRealOrAbsolute(dir: string): Promise<string> {
  const abs = path.resolve(dir);
  try {
    return await realpath(abs);
  } catch {
    return abs;
  }
}

async function pickTokenDirectory(
  env: Record<string, string | undefined>,
  projectRoot: string,
): Promise<string> {
  const rootReal = await resolveRealOrAbsolute(projectRoot);
  const candidates = [env.RUNNER_TEMP?.trim(), tmpdir()].filter(
    (entry): entry is string => entry !== undefined && entry !== "",
  );
  for (const candidate of candidates) {
    const dir = path.resolve(candidate);
    if (isInsideOrEqual(projectRoot, dir)) continue;
    await mkdir(dir, { recursive: true });
    const dirReal = await resolveRealOrAbsolute(dir);
    if (isInsideOrEqual(rootReal, dirReal)) continue;
    return dirReal;
  }
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    "Could not find a temporary directory outside the project checkout for ANTHROPIC_IDENTITY_TOKEN_FILE.",
    {
      hint: "Set RUNNER_TEMP to a directory outside your repository checkout.",
    },
  );
}

async function writeTokenAtomically(filePath: string, token: string, seq: number): Promise<void> {
  const tmpPath = `${filePath}.tmp.${process.pid}.${seq}`;
  try {
    await writeFile(tmpPath, token, { encoding: "utf8", mode: 0o600 });
    await chmod(tmpPath, 0o600).catch(() => {
      // Windows does not support POSIX chmod bits.
    });
    await rename(tmpPath, filePath);
    await chmod(filePath, 0o600).catch(() => {
      // Windows does not support POSIX chmod bits.
    });
  } catch (error) {
    await rm(tmpPath, { force: true }).catch(() => {});
    throw error;
  }
}

/**
 * Fetches an initial GitHub Actions OIDC JWT for `https://api.anthropic.com`, writes it with
 * `0600` permissions outside `projectRoot` (preferring `$RUNNER_TEMP`), and refreshes it every
 * two minutes until {@link AnthropicOidcTokenFileHandle.stop} is called.
 */
export async function startAnthropicOidcTokenFile(
  options: AnthropicOidcTokenFileOptions,
): Promise<AnthropicOidcTokenFileHandle> {
  const dir = await pickTokenDirectory(options.env, options.projectRoot);
  const audience = options.config.audience || ANTHROPIC_OIDC_AUDIENCE;
  const fetchOnce = () =>
    fetchGitHubOidcToken({
      env: options.env,
      audience,
      ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
      ...(options.onSecret === undefined ? {} : { onSecret: options.onSecret }),
      ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    });

  const initial = await fetchOnce();
  const filePath = path.join(
    dir,
    `${ANTHROPIC_IDENTITY_TOKEN_FILE_PREFIX}${randomBytes(12).toString("hex")}.jwt`,
  );
  let seq = 0;
  await writeTokenAtomically(filePath, initial.token, ++seq);

  let stopped = false;
  let inFlight: Promise<void> | undefined;
  const refresh = () => {
    if (stopped || inFlight !== undefined) return;
    inFlight = (async () => {
      try {
        const next = await fetchOnce();
        if (stopped) return;
        await writeTokenAtomically(filePath, next.token, ++seq);
        if (stopped) {
          await rm(filePath, { force: true }).catch(() => {});
        }
      } catch {
        // Keep the last valid token on transient refresh errors; next tick retries.
      } finally {
        inFlight = undefined;
      }
    })();
  };

  const intervalMs = options.refreshIntervalMs ?? ANTHROPIC_TOKEN_REFRESH_INTERVAL_MS;
  const timer = setInterval(refresh, intervalMs);
  timer.unref?.();

  return {
    filePath,
    async stop(): Promise<void> {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
      if (inFlight !== undefined) {
        await inFlight.catch(() => {});
      }
      await rm(filePath, { force: true }).catch(() => {});
    },
  };
}
