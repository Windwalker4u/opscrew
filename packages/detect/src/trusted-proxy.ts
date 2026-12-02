import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { ProjectFacts } from "@opscrew/plan-schema";

/**
 * Private and loopback CIDR ranges used by OpsCrew's shared edge reverse proxy (`Caddy`, `nginx`,
 * `OpenLiteSpeed`) and `kamal-proxy` on Docker bridge networks. Never use wildcard `"*"`.
 */
export const SAFE_TRUSTED_PROXY_CIDRS = [
  "127.0.0.1/8",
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

const JS_SOURCE = /\.(?:[cm]?[jt]sx?)$/;
const PY_SOURCE = /\.py$/;
const TEST_FILE = /(?:^|\/)(?:__tests__|tests?|e2e|cypress)\/|\.(?:test|spec)\.[^/]+$/;
const DJANGO_SETTINGS = /(?:^|\/)settings(?:\/[^/]+)?\.py$/;

function isRootDir(dir: string): boolean {
  return dir === "." || dir === "" || dir === "./";
}

function isInDir(dir: string, file: string): boolean {
  return isRootDir(dir) || file.startsWith(`${dir}/`);
}

function depth(file: string): number {
  return file.split("/").length;
}

function hasFramework(facts: ProjectFacts, name: string): boolean {
  return facts.frameworks.some((f) => f.name.toLowerCase() === name);
}

/** Inspects an Express source file for `trust proxy` configuration. */
export function inspectExpressTrustedProxy(
  content: string,
): { state: TrustedProxyState; detail: string } | undefined {
  if (!/\bexpress\(\s*\)/.test(content)) return undefined;

  // Explicit unsafe wildcard forms: app.enable("trust proxy"), app.set("trust proxy", true | "*")
  if (/\.enable\(\s*["'`]trust proxy["'`]\s*\)/.test(content)) {
    return {
      state: "unsafe-wildcard",
      detail: 'calls enable("trust proxy"), which trusts any upstream proxy (equivalent to "*")',
    };
  }

  const setMatch = /\.set\(\s*["'`]trust proxy["'`]\s*,\s*([^)\n]+)/.exec(content);
  if (!setMatch?.[1]) {
    return {
      state: "missing",
      detail: 'creates an Express app without setting "trust proxy"',
    };
  }

  const rawValue = setMatch[1].trim();
  if (/^false\b/.test(rawValue)) {
    return {
      state: "missing",
      detail: 'sets "trust proxy" to false',
    };
  }
  if (
    /^true\b/.test(rawValue) ||
    /^["'`]\s*\*\s*["'`]/.test(rawValue) ||
    /["'`]\s*\*\s*["'`]/.test(rawValue)
  ) {
    return {
      state: "unsafe-wildcard",
      detail: `sets "trust proxy" to ${rawValue}, which trusts all proxies and allows X-Forwarded-For spoofing`,
    };
  }
  return {
    state: "safe",
    detail: `already configures "trust proxy" (${rawValue})`,
  };
}

/** Inspects a Laravel `bootstrap/app.php` or `app/Http/Middleware/TrustProxies.php` file. */
export function inspectLaravelTrustedProxy(
  filePath: string,
  content: string,
): { state: TrustedProxyState; detail: string } | undefined {
  if (filePath.endsWith("bootstrap/app.php")) {
    const call = /->trustProxies\(([^)]*)\)/s.exec(content);
    if (!call) {
      if (!/->withMiddleware\s*\(/.test(content)) return undefined;
      return {
        state: "missing",
        detail: "bootstrap/app.php does not call $middleware->trustProxies(at: ...)",
      };
    }
    const args = call[1] ?? "";
    if (/['"]\*['"]/.test(args)) {
      return {
        state: "unsafe-wildcard",
        detail: "bootstrap/app.php trusts wildcard '*' proxies in trustProxies()",
      };
    }
    if (/\bat\s*:\s*null\b/i.test(args) || /\bat\s*:\s*\[\s*\]/.test(args)) {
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

/** Inspects a Python file (`uvicorn.run(...)`), Dockerfile (`uvicorn ...`), or env file for uvicorn proxy trust. */
export function inspectUvicornTrustedProxy(
  filePath: string,
  content: string,
): { state: TrustedProxyState; detail: string } | undefined {
  const base = filePath.split("/").at(-1) ?? filePath;

  if (base === "Dockerfile" || base.startsWith("Dockerfile.")) {
    const cmdLine = /^\s*(?:CMD|ENTRYPOINT)\s+.*uvicorn\b.*$/im.exec(content)?.[0];
    if (!cmdLine) return undefined;
    const envWildcard = /^\s*ENV\s+FORWARDED_ALLOW_IPS\s*(?:=|\s+)\s*["']?\*["']?/im.test(content);
    const envSafe =
      /^\s*ENV\s+FORWARDED_ALLOW_IPS\s*(?:=|\s+)\s*["']?([^"'\s*][^"'\s]*)["']?/im.test(content);
    const flagWildcard = /--forwarded-allow-ips(?:=|\s+|"\s*,\s*")["']?\*["']?/.test(cmdLine);
    const flagSafe = /--forwarded-allow-ips(?:=|\s+|"\s*,\s*")["']?([^"'\s*][^"'\s]*)["']?/.test(
      cmdLine,
    );
    const disabled = /--no-proxy-headers\b/.test(cmdLine);

    if (flagWildcard || envWildcard) {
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
    if (flagSafe || envSafe) {
      return {
        state: "safe",
        detail: `${filePath} already restricts uvicorn forwarded_allow_ips`,
      };
    }
    return {
      state: "missing",
      detail: `${filePath} runs uvicorn without --forwarded-allow-ips for Docker proxy ranges`,
    };
  }

  if (PY_SOURCE.test(filePath)) {
    const call = /\buvicorn\.run\s*\(([\s\S]*?)\)/.exec(content);
    if (!call?.[1]) return undefined;
    const args = call[1];
    if (/forwarded_allow_ips\s*=\s*["']\s*\*\s*["']/.test(args)) {
      return {
        state: "unsafe-wildcard",
        detail: `${filePath} calls uvicorn.run() with forwarded_allow_ips="*"`,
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
): Promise<TrustedProxyFinding[]> {
  if (facts.appKind === "static-spa") return [];

  const appDir = facts.appDir.replace(/^(?:\.\/)+/, "").replace(/\/+$/, "") || ".";
  const appFiles = files
    .filter((f) => isInDir(appDir, f) && !TEST_FILE.test(f))
    .sort((a, b) => depth(a) - depth(b) || (a < b ? -1 : 1));
  const read = (file: string) => readFile(join(root, ...file.split("/")), "utf8").catch(() => "");
  const findings: TrustedProxyFinding[] = [];

  // 1. Express
  if (hasFramework(facts, "express")) {
    const jsFiles = appFiles.filter((f) => JS_SOURCE.test(f) && !/\.d\.ts$/.test(f));
    for (const file of jsFiles) {
      const result = inspectExpressTrustedProxy(await read(file));
      if (result) {
        findings.push({ framework: "express", path: file, ...result });
        break;
      }
    }
  }

  // 2. Laravel
  if (hasFramework(facts, "laravel")) {
    const bootstrapApp = appFiles.find((f) => f.endsWith("bootstrap/app.php"));
    const legacyMiddleware = appFiles.find((f) =>
      f.endsWith("app/Http/Middleware/TrustProxies.php"),
    );
    const candidate = bootstrapApp ?? legacyMiddleware;
    if (candidate) {
      const result = inspectLaravelTrustedProxy(candidate, await read(candidate));
      if (result) {
        findings.push({ framework: "laravel", path: candidate, ...result });
      }
    }
  }

  // 3. Django
  if (hasFramework(facts, "django")) {
    const settingsFiles = appFiles.filter((f) => DJANGO_SETTINGS.test(f));
    if (settingsFiles.length > 0) {
      const main =
        settingsFiles.find((f) => f.endsWith("/settings.py") || f === "settings.py") ??
        (settingsFiles[0] as string);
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
  }

  // 4. uvicorn / FastAPI
  const usesUvicorn =
    hasFramework(facts, "fastapi") ||
    (facts.build.startCommand !== undefined && /\buvicorn\b/.test(facts.build.startCommand));
  if (usesUvicorn) {
    let found: TrustedProxyFinding | undefined;
    const dockerfile = facts.docker.dockerfile;
    if (dockerfile !== undefined && files.includes(dockerfile)) {
      const dfResult = inspectUvicornTrustedProxy(dockerfile, await read(dockerfile));
      if (dfResult) found = { framework: "uvicorn", path: dockerfile, ...dfResult };
    }
    if (!found) {
      const pyFiles = appFiles.filter((f) => PY_SOURCE.test(f));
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
