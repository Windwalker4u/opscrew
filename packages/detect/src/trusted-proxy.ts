import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { ProjectFacts } from "@opscrew/plan-schema";

/**
 * Private and loopback CIDR ranges used by OpsCrew's shared edge reverse proxy (`Caddy`, `nginx`,
 * `OpenLiteSpeed`) and `kamal-proxy` on Docker bridge networks. Never use wildcard `"*"`.
 * Note: uses `127.0.0.0/8` (not `127.0.0.1/8`) because Python's `ipaddress.ip_network` rejects
 * host bits set in CIDR strings.
 */
export const SAFE_TRUSTED_PROXY_CIDRS = [
  "127.0.0.0/8",
  "::1/128",
  "10.0.0.0/8",
  "172.16.0.0/12",
  "192.168.0.0/16",
  "fc00::/7",
] as const;

export const EXPRESS_SAFE_TRUST_PROXY = '["loopback", "uniquelocal"]';
export const UVICORN_SAFE_FORWARDED_ALLOW_IPS = SAFE_TRUSTED_PROXY_CIDRS.join(",");

export type TrustedProxyFramework = "express" | "laravel" | "django" | "uvicorn";
export type TrustedProxyState = "missing" | "safe" | "unsafe-wildcard";

export interface TrustedProxyFinding {
  framework: TrustedProxyFramework;
  /** Repo-relative POSIX path to inspect or adapt. */
  path: string;
  state: TrustedProxyState;
  /** Short plain-English detail of the detected state. */
  detail: string;
}

export interface DetectTrustedProxyOptions {
  /** Pre-selected main Django settings file from `collectCodeChangeSignals`, if already found. */
  djangoSettingsPath?: string;
}

export const MAX_SOURCE_FILES = 5_000;
export const TEST_FILE = /(?:^|\/)(?:__tests__|tests?|e2e|cypress)\/|\.(?:test|spec)\.[^/]+$/;
export const DJANGO_SETTINGS = /(?:^|\/)settings(?:\/[^/]+)?\.py$/;
const JS_SOURCE = /\.(?:[cm]?[jt]sx?)$/;
const PY_SOURCE = /\.py$/;
const UVICORN_CLI = /\buvicorn\b|UvicornWorker\b/i;
const PYTHON_DIRECT_START =
  /^\s*(?:cd\s+\S+\s*&&\s*)?(?:python3?|uv\s+run\s+python3?|poetry\s+run\s+python3?)\s+/i;

export function isRootDir(dir: string): boolean {
  return dir === "." || dir === "" || dir === "./";
}

export function isInDir(dir: string, file: string): boolean {
  return isRootDir(dir) || file.startsWith(`${dir}/`);
}

export function pathDepth(file: string): number {
  return file.split("/").length;
}

/** True when `filePath`'s basename is `Dockerfile` or starts with `Dockerfile.`. */
export function isDockerfilePath(filePath: string): boolean {
  const base = filePath.split("/").at(-1) ?? filePath;
  return base === "Dockerfile" || base.startsWith("Dockerfile.");
}

/** True when a comma-separated uvicorn `forwarded_allow_ips` value contains a wildcard `*` entry. */
function hasUvicornWildcard(value: string): boolean {
  return value.split(",").some(
    (part) =>
      part
        .trim()
        .replace(/^["']|["']$/g, "")
        .trim() === "*",
  );
}

function hasFramework(facts: ProjectFacts, name: string): boolean {
  return facts.frameworks.some((f) => f.name.toLowerCase() === name);
}

/** Inspects an Express source file for `trust proxy` configuration across every call. */
export function inspectExpressTrustedProxy(
  content: string,
): { state: TrustedProxyState; detail: string } | undefined {
  if (!/\bexpress\(\s*\)/.test(content)) return undefined;

  // Explicit unsafe wildcard form: app.enable("trust proxy")
  if (/\.enable\(\s*["'`]trust proxy["'`]\s*\)/.test(content)) {
    return {
      state: "unsafe-wildcard",
      detail: 'calls enable("trust proxy"), which trusts any upstream proxy (equivalent to "*")',
    };
  }

  const calls = [...content.matchAll(/\.set\(\s*["'`]trust proxy["'`]\s*,\s*([^)\n]+)/g)];
  if (calls.length === 0) {
    return {
      state: "missing",
      detail: 'creates an Express app without setting "trust proxy"',
    };
  }

  let safeValue: string | undefined;
  for (const call of calls) {
    const rawValue = (call[1] ?? "").trim();
    if (/^true\b/.test(rawValue) || /["'`]\s*\*\s*["'`]/.test(rawValue)) {
      return {
        state: "unsafe-wildcard",
        detail: `sets "trust proxy" to ${rawValue}, which trusts all proxies and allows X-Forwarded-For spoofing`,
      };
    }
    if (!/^false\b/.test(rawValue)) {
      safeValue = rawValue;
    }
  }

  if (safeValue === undefined) {
    return {
      state: "missing",
      detail: 'sets "trust proxy" to false',
    };
  }
  return {
    state: "safe",
    detail: `already configures "trust proxy" (${safeValue})`,
  };
}

/** Inspects a Laravel `bootstrap/app.php` or `app/Http/Middleware/TrustProxies.php` file. */
export function inspectLaravelTrustedProxy(
  filePath: string,
  content: string,
): { state: TrustedProxyState; detail: string } | undefined {
  if (filePath.endsWith("bootstrap/app.php")) {
    const calls = [...content.matchAll(/->trustProxies\(([^)]*)\)/gs)];
    if (calls.length === 0) {
      if (!/->withMiddleware\s*\(/.test(content)) return undefined;
      return {
        state: "missing",
        detail: "bootstrap/app.php does not call $middleware->trustProxies(at: ...)",
      };
    }
    let hasSafe = false;
    for (const call of calls) {
      const args = call[1] ?? "";
      if (/['"]\*['"]/.test(args)) {
        return {
          state: "unsafe-wildcard",
          detail: "bootstrap/app.php trusts wildcard '*' proxies in trustProxies()",
        };
      }
      if (!/\bat\s*:\s*null\b/i.test(args) && !/\bat\s*:\s*\[\s*\]/.test(args)) {
        hasSafe = true;
      }
    }
    if (!hasSafe) {
      return {
        state: "missing",
        detail: "bootstrap/app.php sets trustProxies(at: null/[])",
      };
    }
    return {
      state: "safe",
      detail: "bootstrap/app.php already configures non-wildcard trustProxies()",
    };
  }

  if (filePath.endsWith("app/Http/Middleware/TrustProxies.php")) {
    const prop = /protected\s+\$proxies(?:\s*=\s*([^;]+))?\s*;/s.exec(content);
    if (!prop) {
      return {
        state: "missing",
        detail: "TrustProxies.php does not set $proxies",
      };
    }
    const val = prop[1]?.trim();
    if (!val || /^null$/i.test(val) || /^\[\s*\]$/.test(val)) {
      return {
        state: "missing",
        detail: "TrustProxies.php leaves $proxies unset or empty",
      };
    }
    if (/['"]\*['"]/.test(val)) {
      return {
        state: "unsafe-wildcard",
        detail: "TrustProxies.php sets $proxies to wildcard '*'",
      };
    }
    return {
      state: "safe",
      detail: "TrustProxies.php already configures non-wildcard $proxies",
    };
  }

  return undefined;
}

/** Inspects a Django settings module for `SECURE_PROXY_SSL_HEADER`. */
export function inspectDjangoTrustedProxy(content: string): {
  state: TrustedProxyState;
  detail: string;
} {
  const match = /^\s*SECURE_PROXY_SSL_HEADER\s*=\s*(.+)$/m.exec(content);
  if (!match?.[1]) {
    return {
      state: "missing",
      detail: "Django settings do not define SECURE_PROXY_SSL_HEADER",
    };
  }
  const value = match[1].trim();
  if (/^None\b/.test(value)) {
    return {
      state: "missing",
      detail: "Django settings set SECURE_PROXY_SSL_HEADER = None",
    };
  }
  return {
    state: "safe",
    detail: `Django settings already configure SECURE_PROXY_SSL_HEADER = ${value}`,
  };
}

/** Inspects a Python file (`uvicorn.run(...)`) or Dockerfile (`uvicorn` / `UvicornWorker`) for uvicorn proxy trust. */
export function inspectUvicornTrustedProxy(
  filePath: string,
  content: string,
): { state: TrustedProxyState; detail: string } | undefined {
  if (isDockerfilePath(filePath)) {
    const cmdLine = /^\s*(?:CMD|ENTRYPOINT)\s+.*(?:\buvicorn\b|UvicornWorker\b).*$/im.exec(
      content,
    )?.[0];
    if (!cmdLine) return undefined;

    const envMatches = [
      ...content.matchAll(
        /^\s*ENV\s+FORWARDED_ALLOW_IPS(?:\s*=\s*|\s+)(?:"([^"]+)"|'([^']+)'|(\S+))/gim,
      ),
    ];
    const flagMatches = [
      ...cmdLine.matchAll(
        /--forwarded-allow-ips(?:=|\s+|"\s*,\s*)(?:"([^"]+)"|'([^']+)'|([^\s,\]]+))/g,
      ),
    ];
    const values = [
      ...envMatches.map((m) => m[1] ?? m[2] ?? m[3] ?? ""),
      ...flagMatches.map((m) => m[1] ?? m[2] ?? m[3] ?? ""),
    ].filter((v) => v !== "");
    const disabled = /--no-proxy-headers\b/.test(cmdLine);

    if (values.some((v) => hasUvicornWildcard(v))) {
      return {
        state: "unsafe-wildcard",
        detail: `${filePath} runs uvicorn with wildcard "*" forwarded_allow_ips`,
      };
    }
    if (disabled) {
      return {
        state: "missing",
        detail: `${filePath} disables uvicorn proxy headers with --no-proxy-headers`,
      };
    }
    if (values.length > 0) {
      return {
        state: "safe",
        detail: `${filePath} already restricts uvicorn forwarded_allow_ips`,
      };
    }
    return {
      state: "missing",
      detail: `${filePath} runs uvicorn without FORWARDED_ALLOW_IPS for Docker proxy ranges`,
    };
  }

  if (PY_SOURCE.test(filePath)) {
    const call = /\buvicorn\.run\s*\(([\s\S]*?)\)/.exec(content);
    if (!call?.[1]) return undefined;
    const args = call[1];
    const strArg = /forwarded_allow_ips\s*=\s*(["'])([^"']*)\1/.exec(args);
    const listArg = /forwarded_allow_ips\s*=\s*\[([^\]]*)\]/.exec(args);
    if (
      (strArg?.[2] !== undefined && hasUvicornWildcard(strArg[2])) ||
      (listArg?.[1] !== undefined && hasUvicornWildcard(listArg[1]))
    ) {
      return {
        state: "unsafe-wildcard",
        detail: `${filePath} calls uvicorn.run() with wildcard "*" in forwarded_allow_ips`,
      };
    }
    if (/proxy_headers\s*=\s*False\b/.test(args)) {
      return {
        state: "missing",
        detail: `${filePath} calls uvicorn.run() with proxy_headers=False`,
      };
    }
    if (/forwarded_allow_ips\s*=\s*/.test(args)) {
      return {
        state: "safe",
        detail: `${filePath} already sets non-wildcard forwarded_allow_ips in uvicorn.run()`,
      };
    }
    return {
      state: "missing",
      detail: `${filePath} calls uvicorn.run() without forwarded_allow_ips`,
    };
  }

  return undefined;
}

/**
 * Inspects the repository for trusted-proxy configuration across Express, Laravel, Django, and
 * uvicorn (FastAPI). Returns at most one finding per detected framework so `design` and `adapt`
 * can either skip safe configs, add private/Docker proxy trust, or replace unsafe wildcard `"*"`.
 */
export async function detectTrustedProxy(
  root: string,
  facts: ProjectFacts,
  files: readonly string[],
  options: DetectTrustedProxyOptions = {},
): Promise<TrustedProxyFinding[]> {
  if (facts.appKind === "static-spa") return [];

  const appDir = facts.appDir.replace(/^(?:\.\/)+/, "").replace(/\/+$/, "") || ".";
  const appFiles = files
    .filter((f) => isInDir(appDir, f) && !TEST_FILE.test(f))
    .sort((a, b) => pathDepth(a) - pathDepth(b) || (a < b ? -1 : 1));
  const read = (file: string) => readFile(join(root, ...file.split("/")), "utf8").catch(() => "");
  const findings: TrustedProxyFinding[] = [];

  // 1. Express (capped at MAX_SOURCE_FILES)
  if (hasFramework(facts, "express")) {
    const jsFiles = appFiles
      .filter((f) => JS_SOURCE.test(f) && !/\.d\.ts$/.test(f))
      .slice(0, MAX_SOURCE_FILES);
    for (const file of jsFiles) {
      const result = inspectExpressTrustedProxy(await read(file));
      if (result) {
        findings.push({ framework: "express", path: file, ...result });
        break;
      }
    }
  }

  // 2. Laravel: check Laravel 11+ bootstrap/app.php first; fall back to Laravel 10 TrustProxies.php
  // when bootstrap/app.php uses the classic `$app = new Application(...)` layout.
  if (hasFramework(facts, "laravel")) {
    const bootstrapApp = appFiles.find((f) => f.endsWith("bootstrap/app.php"));
    const legacyMiddleware = appFiles.find((f) =>
      f.endsWith("app/Http/Middleware/TrustProxies.php"),
    );
    let laravelFinding: TrustedProxyFinding | undefined;
    if (bootstrapApp) {
      const result = inspectLaravelTrustedProxy(bootstrapApp, await read(bootstrapApp));
      if (result) laravelFinding = { framework: "laravel", path: bootstrapApp, ...result };
    }
    if (!laravelFinding && legacyMiddleware) {
      const result = inspectLaravelTrustedProxy(legacyMiddleware, await read(legacyMiddleware));
      if (result) laravelFinding = { framework: "laravel", path: legacyMiddleware, ...result };
    }
    if (laravelFinding) findings.push(laravelFinding);
  }

  // 3. Django (uses `signals.djangoSettings.path` supplied by `collectCodeChangeSignals`)
  if (hasFramework(facts, "django") && options.djangoSettingsPath !== undefined) {
    const settingsFiles = appFiles.filter((f) => DJANGO_SETTINGS.test(f));
    const main = options.djangoSettingsPath;
    let safeFound = false;
    for (const file of settingsFiles) {
      if (inspectDjangoTrustedProxy(await read(file)).state === "safe") {
        safeFound = true;
        break;
      }
    }
    if (safeFound) {
      findings.push({
        framework: "django",
        path: main,
        state: "safe",
        detail: "Django settings already configure SECURE_PROXY_SSL_HEADER",
      });
    } else {
      const result = inspectDjangoTrustedProxy(await read(main));
      findings.push({ framework: "django", path: main, ...result });
    }
  }

  // 4. uvicorn / FastAPI
  // - When a user Dockerfile starts uvicorn (or gunicorn with UvicornWorker), inspect the Dockerfile.
  // - When no user Dockerfile exists and OpsCrew's generated FastAPI/uvicorn Dockerfile runs the
  //   CLI (which already sets `ENV FORWARDED_ALLOW_IPS=...`), do not edit dead `uvicorn.run(...)`
  //   under `if __name__ == "__main__":`.
  // - Only inspect `.py` `uvicorn.run(...)` when the app actually starts via Python directly (not
  //   a uvicorn/gunicorn CLI start command and not OpsCrew's generated FastAPI uvicorn CLI).
  const startCmd = facts.build.startCommand;
  const usesUvicorn =
    hasFramework(facts, "fastapi") || (startCmd !== undefined && UVICORN_CLI.test(startCmd));
  if (usesUvicorn) {
    let found: TrustedProxyFinding | undefined;
    const dockerfile = facts.docker.dockerfile;
    const hasDockerfile = dockerfile !== undefined && files.includes(dockerfile);
    let dockerfileStartsUvicorn = false;
    if (hasDockerfile) {
      const dfResult = inspectUvicornTrustedProxy(dockerfile, await read(dockerfile));
      if (dfResult) {
        dockerfileStartsUvicorn = true;
        found = { framework: "uvicorn", path: dockerfile, ...dfResult };
      }
    }
    const startsViaCli =
      dockerfileStartsUvicorn ||
      (startCmd !== undefined && UVICORN_CLI.test(startCmd)) ||
      (!hasDockerfile &&
        hasFramework(facts, "fastapi") &&
        (startCmd === undefined || !PYTHON_DIRECT_START.test(startCmd)));
    if (!found && !startsViaCli) {
      const pyFiles = appFiles.filter((f) => PY_SOURCE.test(f)).slice(0, MAX_SOURCE_FILES);
      for (const file of pyFiles) {
        const pyResult = inspectUvicornTrustedProxy(file, await read(file));
        if (pyResult) {
          found = { framework: "uvicorn", path: file, ...pyResult };
          break;
        }
      }
    }
    if (found) findings.push(found);
  }

  return findings;
}
